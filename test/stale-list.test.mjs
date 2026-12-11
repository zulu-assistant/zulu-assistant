import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #906: every ask waiting on the owner shows its age, an ask 5 days old or more reads
// `stale`, the decide page's `&stale=1` list holds only those (oldest first, the strip's own rows), and once a week one
// notice says how many (counts and ages only). A block's wait starts when the task went into blocked, not at its last
// comment (e.g. a 12-day wait read as 10, because a comment moved its update time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { blockedSince, summarize } from '../src/tasks.mjs';
import { buildAttention, attentionItems, STALE_HOURS, staleHoursOf } from '../src/attention.mjs';
import { decideRows } from '../src/decide-page.mjs';
import { staleOf, staleText, stalePayload, staleDigestLines, maybeStaleList, staleWeeklyMode } from '../src/stale-list.mjs';

const require = createRequire(import.meta.url);
const { renderStrip } = require('../public/attention.js');
const { renderPage, staleRows } = require('../public/decide-page.js');

const H = 3600e3;
const NOW = Date.parse('2026-11-29T12:00:00Z');
const iso = (hoursAgo) => new Date(NOW - hoursAgo * H).toISOString();
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'stale-list-'));

function blockedTask(id, { blockedH, commentH, title = `task ${id}`, via } = {}) {
  return {
    id, title, owner: 'agent-a', requester: 'mc', status: 'blocked', priority: 'normal', blocked_on: ['owner'],
    created_at: iso(blockedH + 1), updated_at: iso(commentH ?? blockedH),
    history: [{ at: iso(blockedH), op: 'block', from: 'open', status: 'blocked', blocked_on: ['owner'] },
      ...(commentH != null ? [{ at: iso(commentH + 0.5), op: 'block', from: 'blocked', status: 'blocked', blocked_on: ['owner'] }] : [])],
    comments: [{ who: 'mc', text: 'question?' }],
    ...(via ? { source: { via } } : {}),
  };
}

test('blockedSince: the step INTO blocked, not a later re-block or comment; none without history', () => {
  assert.equal(blockedSince(blockedTask(1, { blockedH: 290, commentH: 10 })), iso(290));
  assert.equal(blockedSince({ status: 'blocked', history: [] }), null);
  assert.equal(blockedSince({ status: 'open', history: [{ at: iso(3), from: 'open', status: 'blocked' }] }), null);
  const brief = summarize([blockedTask(1, { blockedH: 290, commentH: 10 })], NOW).blocked[0];
  assert.equal(brief.blocked_since, iso(290));
});

test('the strip item and row carry the wait from blocked_since; the view carries the threshold', () => {
  const briefs = summarize([blockedTask(1, { blockedH: 290, commentH: 10 }), blockedTask(2, { blockedH: 4 })], NOW).blocked;
  const items = attentionItems(briefs, { isOwner: (x) => x === 'owner' });
  assert.equal(items.find((i) => i.task === 1).since, iso(290));
  const view = buildAttention(briefs, null, { now: NOW, isOwner: (x) => x === 'owner' });
  assert.equal(view.staleHours, STALE_HOURS);
  assert.equal(view.groups.find((g) => g.task === 1).waitH, 290);
  assert.equal(view.groups.find((g) => g.task === 2).waitH, 4);
  assert.equal(staleHoursOf({ staleHours: 72 }), 72);
  assert.equal(staleHoursOf({}), 120);
});

test('the strip row shows its age, and `stale` as a word with a glyph at the threshold', () => {
  const briefs = summarize([blockedTask(1, { blockedH: 290 }), blockedTask(2, { blockedH: 4 })], NOW).blocked;
  const view = buildAttention(briefs, null, { now: NOW, isOwner: (x) => x === 'owner' });
  const r = renderStrip(view, new Map(briefs.map((t) => [t.id, t])), { expanded: new Set(['1', '2']) });
  const row = (n) => r.fold.split('data-att-task=').find((s) => s.startsWith(`"${n}"`));
  assert.match(row(1), /class="att-age is-stale"[^>]*>12d · <span aria-hidden="true">⧗<\/span>stale<\/span>/);
  assert.match(row(2), /class="att-age"[^>]*>4h<\/span>/);
  assert.doesNotMatch(row(2), /stale/);
});

test('the stale list: only rows at or over the threshold, oldest first, the same rows; outside tasks id-only', () => {
  const tasks = [blockedTask(1, { blockedH: 130 }), blockedTask(2, { blockedH: 4 }), blockedTask(3, { blockedH: 300, via: 'slack', title: 'Secret customer name' })];
  const briefs = summarize(tasks, NOW).blocked;
  const view = buildAttention(briefs, null, { now: NOW, isOwner: (x) => x === 'owner' });
  const d = decideRows(view, new Map(tasks.map((t) => [t.id, t])), { now: NOW, outside: (t) => !!t.source });
  assert.equal(d.staleHours, 120);
  assert.equal(d.staleCount, 2);
  assert.deepEqual(staleRows(d).map((x) => x.task), [3, 1]);
  const page = renderPage(d, new Map(briefs.map((t) => [t.id, t])), { stale: true });
  assert.equal(page.count, 2);
  assert.match(page.header, /^2 waiting longer than 5d · 3 waiting in all/);
  assert.doesNotMatch(page.html, /Secret customer name/);
  assert.match(page.html, /#3 · slack intake/);
  assert.doesNotMatch(page.html, /unblock|drop/i, 'no new decision path on the list');
  const all = renderPage(d, new Map(), {});
  assert.equal(all.count, 3, 'the page without &stale=1 is unchanged');
  assert.match(renderPage({ ...d, rows: [] }, new Map(), { stale: true }).html, /nothing has waited longer than 5d/);
});

test('the weekly text: counts and ages only; the push at default priority links the list', () => {
  const s = { count: 2, oldestH: 300, staleHours: 120, total: 3, snoozed: 1 };
  assert.equal(staleText(s), '2 asks have waited on you over 5d (oldest 13d; 3 waiting in all, 1 snoozed)');
  const p = stalePayload(s, { boardUrl: 'http://board.test:3210' });
  assert.equal(p.headers.Priority, 'default');
  assert.equal(p.headers.Click, 'http://board.test:3210/?decide=1&stale=1');
  assert.deepEqual(staleDigestLines({}), []);
  assert.match(staleDigestLines({ last: s, lastRun: NOW })[1], /^STALE ASKS \(the week's list, 2026-11-29\): 2 asks/);
});

const view2 = { count: 3, snoozedCount: 0, staleHours: 120, rows: [{ hours: 300 }, { hours: 130 }, { hours: 4 }] };
const on = { mode: 'on', staleWeekly: 'on' };
const relayOn = { mode: 'on', url: 'https://push.test', topic: 'board', boardUrl: 'http://board.test', quiet: { from: '22:00', to: '07:00' } };

test('weekly: Sunday 08:00 local, once, one desk notice and one ring; nothing inside quiet hours; off by default', async () => {
  assert.equal(staleWeeklyMode({ mode: 'on' }), 'off');
  assert.equal(staleWeeklyMode({ mode: 'off', staleWeekly: 'on' }), 'off');
  const file = path.join(tmp(), 'state.json');
  const told = []; const rang = [];
  const run = (now) => maybeStaleList({ cfg: on, view: view2, relay: relayOn, secrets: { RELAY_TOKEN: 'x' }, now, file,
    notify: async (...a) => { told.push(a); }, post: async (p) => { rang.push(p); return { ok: true }; } });
  // the first run (no record) adopts the week and tells nobody; the next slot is the first notice
  assert.equal(await run(new Date(2026, 10, 29, 6, 0)), null, 'first run: adopted');
  assert.equal(told.length + rang.length, 0);
  assert.equal(await run(new Date(2026, 10, 29, 7, 30)), null, 'last week\'s slot is not caught up after quiet hours');
  assert.equal(told.length, 0);
  const r = await run(new Date(2026, 10, 29, 8, 5));
  assert.equal(r.count, 2);
  assert.equal(told.length, 1);
  assert.equal(rang.length, 1);
  assert.doesNotMatch(JSON.stringify([told, rang]), /task \d|agent-a/, 'counts and ages only');
  assert.equal(await run(new Date(2026, 10, 29, 20, 0)), null, 'once a week');
  assert.equal(await run(new Date(2026, 11, 5, 23, 0)), null, 'Saturday night: not due, and quiet');
  assert.ok(await run(new Date(2026, 11, 6, 8, 1)), 'the next Sunday');
  assert.equal(told.length, 2);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.last.count, 2);
});

// a record from an earlier week, so a run at the slot is due (not a first run)
const seeded = (file) => writeFileSync(file, JSON.stringify({ lastRun: new Date(2026, 10, 21, 9, 0).getTime(), lastAttempt: new Date(2026, 10, 21, 9, 0).getTime() }));

test('weekly: an empty list tells nobody; a relay not on rings nothing', async () => {
  const file = path.join(tmp(), 'state.json');
  seeded(file);
  const told = []; const rang = [];
  const opts = { cfg: on, now: new Date(2026, 10, 29, 9, 0), notify: async (...a) => { told.push(a); }, post: async (p) => { rang.push(p); return { ok: true }; } };
  await maybeStaleList({ ...opts, file, view: { ...view2, rows: [{ hours: 3 }] }, relay: relayOn, secrets: { RELAY_TOKEN: 'x' } });
  assert.equal(told.length + rang.length, 0);
  const f2 = path.join(tmp(), 's.json');
  seeded(f2);
  await maybeStaleList({ ...opts, file: f2, view: view2, relay: { ...relayOn, mode: 'observe' } });
  assert.equal(told.length, 1);
  assert.equal(rang.length, 0);
});

test('a first run adopts the week whenever it starts: before the slot (notice at the slot) or after it (next week)', async () => {
  const told = [];
  const base = { cfg: on, view: view2, notify: async (...a) => { told.push(a); } };
  // Saturday afternoon start: tomorrow 08:00 is the first notice
  const f1 = path.join(tmp(), 'a.json');
  assert.equal(await maybeStaleList({ ...base, file: f1, now: new Date(2026, 10, 28, 15, 0) }), null);
  assert.ok(JSON.parse(readFileSync(f1, 'utf8')).adopted);
  assert.equal(JSON.parse(readFileSync(f1, 'utf8')).last, undefined, 'no digest line before a real reading');
  assert.ok(await maybeStaleList({ ...base, file: f1, now: new Date(2026, 10, 29, 8, 1) }));
  assert.equal(told.length, 1);
  // Sunday 09:00 start (after the slot): nothing today, the next Sunday notifies
  const f2 = path.join(tmp(), 'b.json');
  await maybeStaleList({ ...base, file: f2, now: new Date(2026, 10, 29, 9, 0) });
  assert.equal(await maybeStaleList({ ...base, file: f2, now: new Date(2026, 10, 29, 12, 0) }), null);
  assert.equal(told.length, 1);
  assert.ok(await maybeStaleList({ ...base, file: f2, now: new Date(2026, 11, 6, 8, 1) }));
  assert.equal(told.length, 2);
});
