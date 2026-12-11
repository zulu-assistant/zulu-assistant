import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFacts, createFactsReader, businessSection, factsUrlOk, buildBrief, briefMessage, briefDigestLines, briefRingPending, FACTS_MAX_BYTES, FACTS_CACHE_MS } from '../src/brief.mjs';

// #963 PR 2b: business numbers from a local facts route (schema 2 only). Neutral fixtures: scorecards "ads" and "shop".
const URL_OK = 'http://localhost:3999/api/facts?days=1';
const measure = (o = {}) => ({ id: 'm', label: 'Return on spend, 28 days', value: 2.5, unit: 'x', window: '28d', endsOn: '2026-12-02',
  baseline: { value: 3 }, target: 3.5, direction: 'higher', status: 'off', ...o });
const FACTS = { schema: 2, fresh: true, scorecards: {
  shop: { measures: [measure({ label: 'Checkout completion, 7 days', value: 0.127, unit: 'ratio', status: 'ok', target: undefined })] },
  ads: { measures: [measure(), measure({ label: 'Cost per conversion', value: 133.456, unit: 'usd', status: 'watch', storeCheck: { label: 'spend ÷ sales', unit: 'ratio', value: 0.161 } }),
    measure({ label: 'Clicks', value: null, unit: 'count', status: 'ok' })] } } };
const answer = (body, status = 200) => async () => ({ ok: status < 400, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('only a local http address; schema 2 only; a route down, slow, not JSON or too big reads "not read"', async () => {
  assert.equal(factsUrlOk(URL_OK), true);
  assert.equal(factsUrlOk('http://127.0.0.1:3000/x'), true);
  for (const u of ['https://localhost:3000/x', 'http://example.com/x', 'http://user:pw@localhost/x', 'file:///etc/x', '']) assert.equal(factsUrlOk(u), false, u);
  assert.match((await readFacts({ url: 'http://example.com/x' }, { fetchImpl: answer(FACTS) })).why, /not a local http address/);
  assert.equal((await readFacts({ url: URL_OK }, { fetchImpl: answer(FACTS) })).ok, true);
  for (const s of [1, 4, '3', undefined]) assert.match((await readFacts({ url: URL_OK }, { fetchImpl: answer({ ...FACTS, schema: s }) })).why, /the brief reads 2 or 3/);
  assert.equal((await readFacts({ url: URL_OK }, { fetchImpl: answer({ ...FACTS, schema: 3 }) })).ok, true, '2c: schema 3 is read');
  assert.match((await readFacts({ url: URL_OK }, { fetchImpl: answer('nope') })).why, /not JSON/);
  assert.match((await readFacts({ url: URL_OK }, { fetchImpl: answer(FACTS, 503) })).why, /HTTP 503/);
  // a redirect is never followed: the read asks for it by hand and reads it as "not read"
  let asked = null;
  const redirecting = async (u, o) => { asked = o.redirect; return { ok: false, status: 302, type: 'basic', text: async () => '' }; };
  assert.match((await readFacts({ url: URL_OK }, { fetchImpl: redirecting })).why, /a redirect \(not followed\)/);
  assert.equal(asked, 'manual');
  assert.match((await readFacts({ url: URL_OK }, { fetchImpl: async () => ({ ok: false, status: 0, type: 'opaqueredirect', text: async () => '' }) })).why, /a redirect/);
  // and against a real local server that answers 302 to elsewhere
  const http = await import('node:http');
  const srv = http.createServer((q, s) => { s.writeHead(302, { location: 'http://example.com/facts' }); s.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { assert.match((await readFacts({ url: `http://127.0.0.1:${srv.address().port}/api/facts` })).why, /a redirect \(not followed\)/); }
  finally { srv.close(); }
  assert.match((await readFacts({ url: URL_OK }, { fetchImpl: answer('x'.repeat(FACTS_MAX_BYTES + 1)) })).why, /over 256 KB/);
  // a route that never answers (a timer keeps the loop alive: the abort timer itself does not)
  const slow = async (u, o) => new Promise((resolve, reject) => {
    const keep = setTimeout(() => {}, 5000);
    o.signal.addEventListener('abort', () => { clearTimeout(keep); reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })); });
  });
  assert.match((await readFacts({ url: URL_OK }, { fetchImpl: slow, limitMs: 50 })).why, /no answer in 0.05 s/);
  const down = async () => { throw new Error('connect ECONNREFUSED'); };
  const s = businessSection(await readFacts({ url: URL_OK }, { fetchImpl: down }));
  assert.deepEqual(s.lines, ['business numbers not read (route: connect ECONNREFUSED)'], 'one line under the heading, never an empty heading');
});

test('the section: every measure with a status; unknown units and missing values read unread; freshness said', () => {
  const s = businessSection({ ok: true, facts: FACTS });
  assert.deepEqual(s.counts, { read: true, off: 1, watch: 1, unread: 1, total: 4 });
  assert.match(s.lines.join('\n'), /✕ off · ads: Return on spend, 28 days 2\.50x \(window 28d, ends 2026-12-02, target 3\.50x, baseline 3\.00x\)/);
  assert.match(s.lines.join('\n'), /△ watch · ads: Cost per conversion \$133\.46 .* · store: 0\.161/);
  assert.match(s.lines.join('\n'), /\? unread · ads: Clicks unread/);
  assert.match(s.lines.join('\n'), /✓ ok · shop: Checkout completion, 7 days 0\.127/);
  const odd = businessSection({ ok: true, facts: { schema: 2, scorecards: { ads: { measures: [measure({ unit: 'percent' }), measure({ status: 'great' })] } } } });
  assert.deepEqual(odd.measures.map((m) => m.status), ['unread', 'unread']);
  const stale = businessSection({ ok: true, facts: { ...FACTS, fresh: false, freshness: { feeds: { a: { ageHours: 4.1 }, b: { ageHours: 30.6 } } } } });
  assert.equal(stale.lines[0], 'facts not fresh (oldest feed 31 h)');
  const secret = businessSection({ ok: true, facts: { schema: 2, scorecards: { ads: { measures: [measure({ label: 'key ghp_abcdefghijklmnopqrstuvwxyz0123456789' })] } } } });
  assert.match(secret.lines[0], /\(withheld\)/); assert.doesNotMatch(secret.lines[0], /ghp_/);
  assert.equal(businessSection(null), null);
});

test('the brief: the section after the numbers; the ring and message carry counts only; no facts source = no section', () => {
  const b = buildBrief({ tasks: [], since: Date.now() - 864e5, facts: { ok: true, facts: FACTS } });
  assert.deepEqual(b.sections.map((s) => s.id).slice(-2), ['numbers', 'business']);
  assert.match(briefMessage(b), / · business 1 off, 1 watch, 1 unread$/);
  assert.doesNotMatch(briefMessage(b), /Return|Cost|ads|shop/);
  assert.equal(buildBrief({ tasks: [], since: Date.now() - 864e5 }).sections.some((s) => s.id === 'business'), false);
  assert.match(briefMessage(buildBrief({ tasks: [], since: Date.now() - 864e5, facts: { ok: false, why: 'route: HTTP 500' } })), /business not read$/);
});

test('B5: the mail carries the off, watch and unread measures only with inDigest true; else the count line only', () => {
  const b = buildBrief({ tasks: [], since: Date.now() - 864e5, facts: { ok: true, facts: FACTS } });
  const full = briefDigestLines(b, { businessInDigest: true }).join('\n');
  assert.match(full, /business: 1 off, 1 watch, 1 unread of 4/);
  assert.match(full, /Return on spend/); assert.match(full, /Cost per conversion/); assert.match(full, /Clicks unread/);
  assert.doesNotMatch(full, /Checkout completion/, 'ok measures stay on the page');
  for (const opt of [{}, { businessInDigest: 'yes' }, { businessInDigest: false }]) {
    const short = briefDigestLines(b, opt).join('\n');
    assert.match(short, /business: 1 off, 1 watch, 1 unread of 4/);
    assert.doesNotMatch(short, /Return on spend|Cost per conversion|Clicks/);
  }
});

test('the reader keeps an answer 10 minutes for the page; the digest asks fresh', async () => {
  let n = 0; let t = 0;
  const r = createFactsReader({ url: URL_OK }, { fetchImpl: async () => { n += 1; return { ok: true, status: 200, text: async () => JSON.stringify(FACTS) }; }, now: () => t });
  await r.get(); await r.get(); assert.equal(n, 1);
  t += FACTS_CACHE_MS + 1; await r.get(); assert.equal(n, 2);
  await r.get({ fresh: true }); assert.equal(n, 3);
  assert.equal(await createFactsReader(null).get(), null);
});

test('2c (schema 3): an unread measure says why by its code in the mail, with the route\'s words on the page; unknown codes are not shown', () => {
  const facts = { schema: 3, scorecards: { mail: { measures: [
    measure({ label: 'Revenue per send', value: null, unit: 'usd', status: 'unread', reason: { code: 'no_calculation', text: 'no calculation exists for this measure yet' } }),
    measure({ label: 'Fresh brands', value: null, unit: 'count', status: 'unread', reason: { code: 'made_up', text: 'should not show' } }),
    measure({ label: 'Clicks', value: null, unit: 'count', status: 'unread', reason: { code: 'no_feed', text: 'key ghp_abcdefghijklmnopqrstuvwxyz0123456789' } }),
    measure({ label: 'Spend', value: 10, unit: 'usd', status: 'ok', reason: { code: 'no_value', text: 'ignored on a read measure' } }),
  ] } } };
  const s = businessSection({ ok: true, facts });
  assert.match(s.lines[0], /Revenue per send unread .*\(reason: no_calculation\): no calculation exists for this measure yet$/);
  assert.doesNotMatch(s.lines[1], /reason|should not show/, 'an unknown code is not shown');
  assert.match(s.lines[2], /\(reason: no_feed\): \(withheld\)$/, 'the route\'s words are secret-checked');
  assert.doesNotMatch(s.lines[3], /reason/, 'only an unread measure carries a reason');
  const b = buildBrief({ tasks: [], since: Date.now() - 864e5, facts: { ok: true, facts } });
  const mail = briefDigestLines(b, { businessInDigest: true }).join('\n');
  assert.match(mail, /Revenue per send unread .*\(reason: no_calculation\)$/m);
  assert.doesNotMatch(mail, /no calculation exists/, 'the mail carries the code, not the text');
  assert.deepEqual(s.measures.map((m) => m.reason ?? null), ['no_calculation', null, 'no_feed', null]);
});

test('MC\'s follow-up: the stale list waits for a pending brief ring at most 60 min past the slot', () => {
  const ring = path.join(mkdtempSync(path.join(os.tmpdir(), 'ring-')), 'r.json');
  writeFileSync(ring, JSON.stringify({ adopted: 1, doneDay: '2026-11-28', tryDay: '2026-11-29', tries: 1 }));
  assert.equal(briefRingPending(new Date(2026, 10, 29, 8, 59), ring), true);
  assert.equal(briefRingPending(new Date(2026, 10, 29, 9, 1), ring), false, 'past the 60 min cap the list goes on');
});
