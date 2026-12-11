import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { applyPatch, recommendationView, askAt, REC_MAX, summarize } from '../src/tasks.mjs';
import { maybeMorningRing, briefRingPayload, briefMessage, buildBrief, briefRangToday, briefRingPending } from '../src/brief.mjs';
import { maybeStaleList } from '../src/stale-list.mjs';
import { OWNER } from '../src/config.mjs';

// #963 PR 2a: recommendations beside the owner's row (review items 1-2 and B1-B4) and the
// morning ring. Neutral fixtures: agents "builder" and "helper", Mission Control as "mission-control".
const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const BoardDecide = require('../public/decide.js');
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'recommend-'));
const T0 = Date.parse('2026-12-05T10:00:00Z');

function task(extra = {}) {
  return { id: 7, title: 'ship the widget', requester: 'helper', owner: 'builder', status: 'in_progress', priority: 'normal', blocked_on: [], gates: [],
    comments: [{ who: 'helper', at: '2026-12-05T09:00:00.000Z', text: 'please' }], checklist: {}, links: {}, history: [],
    created_at: '2026-12-05T09:00:00.000Z', updated_at: '2026-12-05T09:30:00.000Z', ...extra };
}
const rec = (t, actor, text = 'land it after the migration', ctx = {}) => applyPatch(t, { op: 'recommend', actor, text }, { now: T0, ...ctx });

test('the field is the board\'s choice from the caller: owner agent → agent, Mission Control → mc; nobody else', () => {
  const a = rec(task(), 'builder');
  assert.deepEqual({ ...a.task.recommendation.agent }, { by: 'builder', at: new Date(T0).toISOString(), text: 'land it after the migration' });
  const m = rec(a.task, 'mission-control', 'read the head first');
  assert.equal(m.task.recommendation.mc.text, 'read the head first');
  assert.equal(m.task.recommendation.agent.text, 'land it after the migration', 'each its own field');
  assert.deepEqual(m.task.recommendation.log.map((l) => `${l.by}:${l.field}`), ['builder:agent', 'mission-control:mc']);
  assert.throws(() => rec(task(), 'helper'), /only the task's owner agent \(builder\) or mission-control recommends/);
  assert.throws(() => rec(task(), 'board'), /only the task's owner agent/);
  assert.throws(() => rec(task(), OWNER.id, 'x', { decider: true }), /the owner decides on the board/);
  assert.throws(() => rec(task(), OWNER.id, 'x', { intake: true }), /the chat intake can only "answer"/);
  // the next one replaces the field
  assert.equal(rec(a.task, 'builder', 'second thought').task.recommendation.agent.text, 'second thought');
});

test('one line of plain text, 300 characters, no secrets', () => {
  assert.throws(() => rec(task(), 'builder', 'x'.repeat(REC_MAX + 1)), /too long/);
  assert.equal(rec(task(), 'builder', 'x'.repeat(REC_MAX)).task.recommendation.agent.text.length, REC_MAX);
  assert.throws(() => rec(task(), 'builder', 'line one\nline two'), /one line/);
  assert.throws(() => rec(task(), 'builder', '   '), /needs text/);
  assert.throws(() => rec(task(), 'builder', 'use ghp_abcdefghijklmnopqrstuvwxyz0123456789'), /secret/);
});

test('B3 and B4: it touches nothing but its own field: no status, block, gate, approval, history, wake or updated_at', () => {
  const gate = { id: 'g1', cls: 'merge', label: 'merge', status: 'pending', requested_at: '2026-12-05T09:40:00.000Z', command: 'gh pr merge 1', agent: 'builder' };
  const before = task({ status: 'needs_approval', blocked_on: [OWNER.id], gate_wait: true, gates: [gate],
    approval: { policy_item: 'x', requested_at: '2026-12-05T09:10:00.000Z', decision: null } });
  for (const who of ['builder', 'mission-control']) {
    const r = rec(before, who);
    const { recommendation, ...rest } = r.task;
    assert.deepEqual(rest, before, `${who}: every other field as it was (updated_at, history, status, blocked_on, gates, approval, comments)`);
    assert.ok(recommendation);
    assert.deepEqual(r.wake, []); assert.equal(r.wakeKind, null);
    assert.equal(r.notifyMC.length, 0);
  }
  // the brief's ordering fields read the same before and after
  const s0 = summarize([before], T0); const s1 = summarize([rec(before, 'builder').task], T0);
  const pick = (s) => s.needsApproval?.map((b) => [b.id, b.updated_at, b.ageH, b.blocked_since ?? null]);
  assert.deepEqual(pick(s1), pick(s0));
});

test('dropped when the task closes; kept across other status changes', () => {
  const t = rec(task(), 'builder').task;
  assert.equal(applyPatch(t, { op: 'cancel', actor: 'helper', text: 'not needed' }, { now: T0 }).task.recommendation, undefined);
  const blocked = applyPatch(t, { op: 'block', actor: 'builder', blocked_on: OWNER.id, text: 'which colour?' }, { now: T0 + 1000 });
  assert.ok(blocked.task.recommendation.agent);
});

test('"written before this ask": a recommendation older than the newest gate, approval ask or block on the owner', () => {
  const t = rec(task(), 'builder').task;               // at T0
  assert.equal(recommendationView(t).lines[0].before, false, 'nothing asked: not before anything');
  const blocked = applyPatch(t, { op: 'block', actor: 'builder', blocked_on: OWNER.id, text: 'which colour?' }, { now: T0 + 60e3 }).task;
  assert.equal(askAt(blocked), new Date(T0 + 60e3).toISOString());
  assert.equal(recommendationView(blocked).lines[0].before, true);
  const gated = { ...t, status: 'needs_approval', gates: [{ id: 'g1', status: 'pending', requested_at: new Date(T0 + 5000).toISOString() }] };
  assert.equal(recommendationView(gated).lines[0].before, true);
  const after = rec({ ...gated }, 'builder', 'newer', { now: T0 + 9000 }).task;
  assert.equal(recommendationView(after).lines[0].before, false);
});

test('B1: an unproven name is kept on record and shown on no row; an outside-source task shows no text', () => {
  for (const who of ['builder', 'mission-control']) {
    const r = rec(task(), who, 'trust me', { recommendUnverified: { why: 'the calling process is another session' } });
    const field = who === 'builder' ? 'agent' : 'mc';
    assert.equal(r.task.recommendation[field].unverified, 'the calling process is another session');
    assert.ok(r.task.recommendation.log.at(-1).unverified);
    const v = recommendationView(r.task);
    assert.deepEqual(v, { lines: [], hidden: ['unverified'] }, `${who}: nothing shown`);
    const html = BoardDecide.recommendationHtml(v, (s) => s);
    assert.doesNotMatch(html, /trust me/);
    assert.match(html, /a recommendation with an unverified name is on record \(not shown\)/);
    assert.doesNotMatch(html, /advice/, 'no advice line when nothing is shown');
  }
  const outside = rec(task({ source: { via: 'slack', key: 'slack:1' } }), 'builder', 'her words: blue').task;
  const v = recommendationView(outside);
  assert.deepEqual(v, { lines: [], hidden: ['outside'] });
  assert.doesNotMatch(JSON.stringify(summarize([outside], T0)), /her words/, 'not in the board payload either');
});

test('the row: whose words first, the time, the quote, the advice line once; escaped; never a button', () => {
  const t = rec(rec(task(), 'builder', 'merge <b>now</b>').task, 'mission-control', 'read first').task;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const html = BoardDecide.recommendationHtml(recommendationView(t), esc);
  assert.match(html, /<span class="rec-who">builder recommends · 10:00Z:<\/span> <q>merge &lt;b&gt;now&lt;\/b&gt;<\/q>/);
  assert.match(html, /Mission Control recommends · 10:00Z:/);
  assert.equal((html.match(/recommendations are advice; the decision is yours/g) || []).length, 1);
  assert.doesNotMatch(html, /<button|<a /);
  assert.equal(BoardDecide.recommendationHtml(null, esc), '');
  assert.equal(BoardDecide.REC_TEXT.advice, 'recommendations are advice; the decision is yours');
});

test('the page draws it in the one task row (board, Dock, decide and brief pages share it)', async () => {
  const app = await readFile(path.join(HERE, '..', 'public', 'app.js'), 'utf8');
  const row = app.slice(app.indexOf('function taskRow('), app.indexOf('function goRow('));
  assert.match(row, /BoardDecide\.recommendationHtml\(t\.rec, esc\)/);
  assert.ok(row.indexOf('recommendationHtml') < row.indexOf('${btns}'), 'above the buttons, apart from them');
});

test('R1: a block row on the decide page (drawn as the question) carries the same recommendation lines under it', async () => {
  const BoardDecidePage = require('../public/decide-page.js');
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const t = applyPatch(rec(task(), 'builder', 'answer blue, it matches the catalog').task, { op: 'block', actor: 'builder', blocked_on: OWNER.id, text: 'which colour?' }, { now: T0 + 60e3 }).task;
  const brief = summarize([t], T0 + 120e3).blocked.find((b) => b.id === t.id);
  assert.ok(brief.rec, 'the brief carries rec for a blocked task');
  const view = { rows: [{ id: `block:${t.id}`, kind: 'block', task: t.id, cost: 1, hours: 1, owner: 'builder', title: t.title, priority: 'normal', question: 'which colour?' }], count: 1, snoozedCount: 0 };
  const r = BoardDecidePage.renderPage(view, new Map([[t.id, brief]]), { esc, recommendationHtml: (x, e) => BoardDecide.recommendationHtml(x, e) });
  assert.match(r.html, /which colour\?/);
  assert.match(r.html, /builder recommends · 10:00Z · written before this ask:<\/span> <q>answer blue, it matches the catalog<\/q>/);
  assert.match(r.html, /recommendations are advice; the decision is yours/);
  assert.ok(r.html.indexOf('which colour?') < r.html.indexOf('builder recommends'), 'under the question');
  const app = await readFile(path.join(HERE, '..', 'public', 'app.js'), 'utf8');
  assert.match(app, /recommendationHtml: \(rec, e\) => BoardDecide\.recommendationHtml\(rec, e\)/, 'the page passes the one renderer');
});

test('R2: on Sunday the stale list waits while today\'s brief ring is still to come (a failed first try never rings twice)', async () => {
  const ring = path.join(tmp(), 'ring.json');
  writeFileSync(ring, JSON.stringify({ adopted: 1, doneDay: '2026-11-28', tryDay: '2026-11-29', tries: 1, lastTry: new Date(2026, 10, 29, 8, 1).getTime() }));
  const sunday = new Date(2026, 10, 29, 8, 5);
  assert.equal(briefRingPending(sunday, ring), true);
  assert.equal(briefRingPending(new Date(2026, 10, 29, 7, 30), ring), false, 'before the slot nothing is pending');
  const file = path.join(tmp(), 's.json');
  writeFileSync(file, JSON.stringify({ lastRun: new Date(2026, 10, 21, 9, 0).getTime(), lastAttempt: new Date(2026, 10, 21, 9, 0).getTime() }));
  const view = { count: 3, snoozedCount: 0, staleHours: 120, rows: [{ hours: 300 }, { hours: 130 }, { hours: 4 }] };
  const told = []; const rang = [];
  const args = { cfg: { mode: 'on', staleWeekly: 'on' }, view, relay: relayOn, secrets: { RELAY_TOKEN: 'x' }, file,
    notify: async (...a) => { told.push(a); }, post: async (p) => { rang.push(p); return { ok: true }; },
    briefPending: () => briefRingPending(sunday, ring), briefRang: () => briefRangToday(sunday, ring) };
  assert.equal(await maybeStaleList({ ...args, now: sunday }), null, 'waits');
  assert.equal(told.length + rang.length, 0);
  // the brief rings on its retry; then the stale list tells the desk and leaves the phone alone
  writeFileSync(ring, JSON.stringify({ adopted: 1, doneDay: '2026-11-29', rangDay: '2026-11-29' }));
  await maybeStaleList({ ...args, now: new Date(2026, 10, 29, 8, 15) });
  assert.equal(told.length, 1); assert.equal(rang.length, 0);
});

// ── the morning ring ──
const relayOn = { mode: 'on', url: 'https://push.test', topic: 'board', boardUrl: 'http://board.test', quiet: { from: '22:00', to: '07:00' } };
const brief = () => buildBrief({ tasks: [task({ title: 'SECRET TITLE XYZ', status: 'blocked', blocked_on: [OWNER.id] })], since: T0 - 864e5, now: T0, owner: OWNER.id });

test('the ring body is counts only: no task title or text', () => {
  const b = brief();
  const p = briefRingPayload(b, relayOn);
  assert.doesNotMatch(p.body, /SECRET|ship the widget|please/);
  assert.equal(p.body, briefMessage(b));
  assert.equal(p.headers.Priority, 'default'); assert.equal(p.headers.Click, 'http://board.test/?brief=1');
});

test('the ring: first run adopts; on + relay on rings once a day after 08:00; observe says "would ring"; quiet waits; failures retry 3 times', async () => {
  const file = path.join(tmp(), 'ring.json');
  const rang = []; const lines = [];
  const run = (now, o = {}) => maybeMorningRing({ cfg: { mode: 'on' }, relay: relayOn, secrets: { RELAY_TOKEN: 'x' }, now, file, build: async () => brief(),
    post: async (p) => { rang.push(p); return o.fail ? { ok: false, error: 'HTTP 500' } : { ok: true }; }, record: async (k, s) => { lines.push(s); }, ...o.args });
  assert.equal(await run(new Date(2026, 11, 5, 9, 0)), null, 'first run: adopted');
  assert.equal(rang.length, 0);
  assert.equal(await run(new Date(2026, 11, 6, 7, 59)), null, 'before the slot');
  assert.ok((await run(new Date(2026, 11, 6, 8, 1))).rang);
  assert.equal(await run(new Date(2026, 11, 6, 9, 0)), null, 'once a day');
  assert.equal(rang.length, 1);
  assert.equal(briefRangToday(new Date(2026, 11, 6, 12, 0), file), true);
  // failures: three tries, ten minutes apart, then no more that day
  assert.ok((await run(new Date(2026, 11, 7, 8, 1), { fail: true })).failed);
  assert.equal(await run(new Date(2026, 11, 7, 8, 5), { fail: true }), null, 'not before 10 min');
  assert.ok((await run(new Date(2026, 11, 7, 8, 12), { fail: true })).failed);
  assert.ok((await run(new Date(2026, 11, 7, 8, 23), { fail: true })).failed);
  assert.equal(await run(new Date(2026, 11, 7, 9, 0), { fail: true }), null, 'no more today');
  assert.ok(lines.some((l) => /3 tries, no more today/.test(l)));
  // quiet hours wait
  const q = path.join(tmp(), 'q.json'); writeFileSync(q, JSON.stringify({ adopted: 1, doneDay: '2026-12-01' }));
  assert.equal(await maybeMorningRing({ cfg: { mode: 'on' }, relay: { ...relayOn, quiet: { from: '07:00', to: '09:00' } }, now: new Date(2026, 11, 8, 8, 1), file: q, build: async () => brief(), post: async () => { throw new Error('no'); } }), null);
  // observe: no post, one "would ring" line a day
  const o = path.join(tmp(), 'o.json'); writeFileSync(o, JSON.stringify({ adopted: 1, doneDay: '2026-12-01' }));
  const before = rang.length;
  const w = await maybeMorningRing({ cfg: { mode: 'observe' }, relay: relayOn, now: new Date(2026, 11, 8, 8, 1), file: o, build: async () => brief(), post: async (p) => { rang.push(p); return { ok: true }; }, record: async (k, s) => { lines.push(s); } });
  assert.ok(w.would); assert.equal(rang.length, before);
  assert.ok(lines.some((l) => /^brief: would ring: brief:/.test(l)));
  assert.equal(await maybeMorningRing({ cfg: { mode: 'observe' }, relay: relayOn, now: new Date(2026, 11, 8, 9, 1), file: o, build: async () => brief() }), null, 'once a day');
  // on, relay not on: a would-ring line that says so
  const n = path.join(tmp(), 'n.json'); writeFileSync(n, JSON.stringify({ adopted: 1, doneDay: '2026-12-01' }));
  await maybeMorningRing({ cfg: { mode: 'on' }, relay: null, now: new Date(2026, 11, 8, 8, 1), file: n, build: async () => brief(), record: async (k, s) => { lines.push(s); } });
  assert.ok(lines.some((l) => /would ring \(the relay is off\)/.test(l)));
  assert.equal(await maybeMorningRing({ cfg: { mode: 'off' }, relay: relayOn, now: new Date(2026, 11, 8, 8, 1), file: path.join(tmp(), 'x.json'), build: async () => brief() }), null);
});

test('Sunday: the stale list does not ring the phone on a day the brief rang (its desk notice stays)', async () => {
  const file = path.join(tmp(), 's.json');
  writeFileSync(file, JSON.stringify({ lastRun: new Date(2026, 10, 21, 9, 0).getTime(), lastAttempt: new Date(2026, 10, 21, 9, 0).getTime() }));
  const told = []; const rang = [];
  const view = { count: 3, snoozedCount: 0, staleHours: 120, rows: [{ hours: 300 }, { hours: 130 }, { hours: 4 }] };
  const lines = [];
  await maybeStaleList({ cfg: { mode: 'on', staleWeekly: 'on' }, view, relay: relayOn, secrets: { RELAY_TOKEN: 'x' }, now: new Date(2026, 10, 29, 8, 30), file,
    notify: async (...a) => { told.push(a); }, post: async (p) => { rang.push(p); return { ok: true }; }, record: async (k, s) => { lines.push(s); }, briefRang: () => true });
  assert.equal(told.length, 1); assert.equal(rang.length, 0);
  assert.ok(lines.some((l) => /phone: in the morning brief/.test(l)));
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).last);
});
