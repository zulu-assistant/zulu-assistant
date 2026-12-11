import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildBrief, briefMessage, briefDigestLines, briefMode, sinceOf, sinceCounts, fleetOf, taskName } from '../src/brief.mjs';
import { touchesPerLanding, TOUCH_DEFINITION, computeReading, readingText } from '../src/operating-reading.mjs';
import { decideRows } from '../src/decide-page.mjs';
import { createLedger } from '../src/tasks.mjs';
import { OWNER } from '../src/config.mjs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// #963 (slice B of #961), PR 1: the daily brief. Neutral fixtures; an outside-source task stays id-only everywhere.
const NOW = Date.parse('2026-01-08T08:00:00Z');
const H = 3600e3;
const at = (h) => new Date(NOW - h * H).toISOString();
const outside = (t) => t.source?.via === 'slack';
const SECRET_TITLE = 'Refund for a named customer at a named address';
const tasks = [
  { id: 1, title: 'Ship the widget', status: 'done', closed_at: at(5), links: { pr: 'https://example.com/pr/1' }, gates: [
    { id: 'g1', cls: 'merge', via: 'board', decision: 'approve', decided_by: 'owner', decided_at: at(6), executed_at: at(6), requested_at: at(7) }] },
  { id: 2, title: SECRET_TITLE, status: 'done', closed_at: at(4), links: { pr: 'https://example.com/pr/2' }, source: { via: 'slack' } },
  { id: 3, title: 'An investigation', status: 'done', closed_at: at(3), links: { pr: 'https://example.com/pr/3' }, verify_waived: { pr_landed: 'no PR landed' } },
  { id: 4, title: 'Old landing', status: 'done', closed_at: at(40), links: { pr: 'https://example.com/pr/4' } },
  { id: 5, title: 'Dropped', status: 'cancelled', closed_at: at(2) },
  { id: 6, title: 'Waiting on you', status: 'blocked', priority: 'high', blocked_on: ['owner'], history: [{ at: at(30), blocked_on: ['owner'] }, { at: at(10), blocked_on: [] }, { at: at(9), blocked_on: ['owner'] }] },
  { id: 7, title: SECRET_TITLE, status: 'needs_approval', source: { via: 'slack' } },
];
const snap = { counts: { ok: 60, total: 62, agents: 12 }, jobs: [{ name: 'Nightly import', status: 'failed', detail: 'exit 1' }, { name: 'Fine', status: 'ok' }, { name: 'Late one', status: 'overdue', detail: 'last 30h ago' }] };
const view = { groups: [{ task: 6, items: [{ id: 'b6', kind: 'block', since: at(9) }] }, { task: 7, items: [{ id: 'a7', kind: 'approval', since: at(130) }] }], staleHours: 120 };
const decide = decideRows(view, new Map(tasks.map((t) => [t.id, t])), { now: NOW, outside });
const reading = computeReading(tasks, { end: NOW, owner: 'owner' }).cur;
const brief = buildBrief({ tasks, snap, decide, reading, since: NOW - 24 * H, now: NOW, outside, owner: 'owner' });

test('the brief is a list of sections; an empty one is left out', () => {
  assert.deepEqual(brief.sections.map((s) => s.id), ['since', 'fleet', 'decisions', 'stale', 'numbers']);
  const quiet = buildBrief({ tasks: [], snap: null, decide: { rows: [] }, reading: null, since: NOW - 24 * H, now: NOW });
  assert.deepEqual(quiet.sections.map((s) => s.id), ['since', 'numbers'], 'no fleet read, no decisions, nothing stale: no heading');
  assert.ok(brief.sections.every((s) => s.title && Array.isArray(s.lines) && s.lines.length));
});

test('since the last brief: landed = done with a PR, not waived, inside the window; released held calls by class', () => {
  const c = sinceCounts(tasks, NOW - 24 * H, NOW);
  assert.deepEqual(c.landed.map((t) => t.id), [1, 2]);
  assert.equal(c.closed.length, 3); assert.equal(c.cancelled.length, 1);
  assert.equal(c.released, 1); assert.deepEqual(c.byClass, { merge: 1 });
  assert.match(brief.sections[0].lines[0], /^2 changes landed · 3 closed · 1 cancelled · 1 held call released \(merge 1\)$/);
});

test('an outside-source task is id-only on the page, in the digest and in the message', () => {
  const all = JSON.stringify(brief) + briefDigestLines(brief).join('\n') + briefMessage(brief);
  assert.ok(!all.includes(SECRET_TITLE), 'no outside title anywhere');
  assert.ok(brief.sections[0].lines.includes('landed: #2 · slack intake'));
  assert.ok(brief.sections.find((s) => s.id === 'decisions').lines.some((l) => l.startsWith('#7 · slack intake')));
  assert.equal(taskName(tasks[1], outside), '#2 · slack intake');
  assert.equal(taskName(tasks[0], outside), '#1 Ship the widget');
});

test('the fleet line, then only what is not ok', () => {
  const f = fleetOf(snap);
  assert.equal(f.line, '60/62 healthy · 12 agent sessions');
  assert.deepEqual(f.bad.map((b) => b.name), ['Nightly import', 'Late one']);
  assert.deepEqual(brief.sections[1].lines, ['60/62 healthy · 12 agent sessions', 'FAILED Nightly import — exit 1', 'OVERDUE Late one — last 30h ago']);
});

test('decisions in the decide page\'s order, and the stale count from its threshold', () => {
  const d = brief.sections.find((s) => s.id === 'decisions');
  assert.equal(d.count, 2); assert.match(d.lines[0], /^2 waiting · oldest 5\.4d$/);
  assert.equal(d.link, '/?decide=1');
  const s = brief.sections.find((x) => x.id === 'stale');
  assert.equal(s.count, 1); assert.match(s.lines[0], /^1 waiting longer than 5\.0d, oldest 5\.4d$/);
});

test('the message carries counts only: no title, no task text', () => {
  const m = briefMessage(brief);
  assert.equal(m, `brief: 2 landed, 1 held calls released · fleet 60/62 · 2 decisions (oldest 5.4d) · 1 stale · touches/landing ${brief.counts.perLanding} · wait median ${brief.sections.at(-1).lines[1].match(/median (\S+)/)[1].replace(',', '')} p90 ${brief.sections.at(-1).lines[1].match(/p90 (\S+)/)[1]}`);
  for (const t of tasks) assert.ok(!m.includes(t.title));
});

test('touches per landing: the fixed definition, stated in the weekly reading itself', () => {
  const w = { from: NOW - 7 * 24 * H, to: NOW };
  const tp = touchesPerLanding(tasks, w, { owner: 'owner' });
  // 1 owner decision on the board + 1 owner wait that ended (30h → 10h); landed: #1, #2, #4 (the waived #3 is not)
  assert.deepEqual(tp, { touches: 2, decisions: 1, waits: 1, landed: 3, perLanding: 0.67 });
  const text = readingText(computeReading(tasks, { end: NOW, owner: 'owner' }));
  assert.ok(text.includes(`Owner touches per landed change: 0.67 (2 touches = 1 decisions + 1 waits ended, / 3 landed; prev —) — ${TOUCH_DEFINITION}`));
  assert.ok(text.length <= 2000);
  assert.deepEqual(touchesPerLanding([], w), { touches: 0, decisions: 0, waits: 0, landed: 0, perLanding: null });
});

test('touches count every gate decision by the owner whatever the door, through the real ledger ops; never a program go', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'touches-'));
  const ledger = createLedger(path.join(dir, 'tasks'));
  const task = await ledger.create({ title: 'land it', requester: 'helper', owner: 'builder' });
  await ledger.update(task.id, { op: 'start', actor: 'builder' });
  const file = async () => (await ledger.update(task.id, { op: 'gate_request', actor: 'board', gate: { cls: 'merge', label: 'merge', command: 'gh pr merge 1', agent: 'builder' } }, { gateSystem: true })).task.gates.at(-1).id;
  const g1 = await file(); await ledger.update(task.id, { op: 'gate_decide', actor: OWNER.id, gate: g1, decision: 'approve' }, { decider: true });          // a click
  const g2 = await file(); await ledger.update(task.id, { op: 'gate_decide', actor: OWNER.id, gate: g2, decision: 'decline' }, { decider: true });          // a decline
  const g3 = await file();                                                                                                                                   // a pane answer, confirmed on the board
  await ledger.update(task.id, { op: 'gate_record', actor: 'mission-control', gate: g3, decision: 'approve', text: 'said yes in the pane' }, { mc: true, paneAnswers: 'confirm' });
  await ledger.update(task.id, { op: 'gate_decide', actor: OWNER.id, gate: g3, decision: 'approve' }, { decider: true });
  const g4 = await file();                                                                                                                                   // recorded directly (paneAnswers 'direct')
  await ledger.update(task.id, { op: 'gate_record', actor: 'mission-control', gate: g4, decision: 'approve', text: 'said yes in the pane' }, { mc: true, paneAnswers: 'direct' });
  const g5 = await file();                                                                                                                                   // a pane answer never confirmed: no decision
  await ledger.update(task.id, { op: 'gate_record', actor: 'mission-control', gate: g5, decision: 'approve', text: 'said yes' }, { mc: true, paneAnswers: 'confirm' });
  // a program go: its auto-approval decided nothing
  await ledger.update(task.id, { op: 'request_approval', actor: 'builder', policy_item: 'program: ship', kind: 'program' });
  await ledger.update(task.id, { op: 'decide', actor: OWNER.id, decision: 'approve' }, { decider: true });
  const go = (await ledger.get(task.id)).program_go.id;
  await ledger.update(task.id, { op: 'gate_request', actor: 'board', gate: { cls: 'merge', label: 'merge', command: 'gh pr merge 2', agent: 'builder', auto: { go, owner: OWNER.id } } }, { gateSystem: true });
  const gates = (await ledger.get(task.id)).gates;
  assert.deepEqual(gates.map((g) => g.via), ['board', 'board', 'board', 'pane', null, 'standing']);
  const tp = touchesPerLanding([await ledger.get(task.id)], { from: Date.now() - 3600e3, to: Date.now() + 1000 }, { owner: OWNER.id });
  assert.equal(tp.decisions, 4, 'click, decline, confirmed pane answer, direct pane record; not the unconfirmed one, not the program go');
  assert.match(TOUCH_DEFINITION, /lines the owner types in chat \(app landings, SQL pastes\) are not in the ledger and not counted/);
});

test('since: the last brief, at most 7 days back; no record = 24 hours; the switch', () => {
  assert.equal(sinceOf({}, NOW), NOW - 24 * H);
  assert.equal(sinceOf({ lastAt: at(20) }, NOW), NOW - 20 * H);
  assert.equal(sinceOf({ lastAt: at(400) }, NOW), NOW - 7 * 24 * H);
  assert.equal(sinceOf({ lastAt: 'garbage' }, NOW), NOW - 24 * H);
  assert.equal(briefMode(undefined), 'off'); assert.equal(briefMode({ mode: 'observe' }), 'observe'); assert.equal(briefMode({ mode: 'loud' }), 'off');
});

test('the digest section: every section, numbers without the definition line, the page link', () => {
  const lines = briefDigestLines(brief);
  assert.match(lines[1], /^BRIEF \(since 2026-01-07 08:00Z\) · http:\/\/localhost:3210\/\?brief=1$/);
  assert.ok(!lines.includes('  Fleet:'), 'the digest lists the fleet itself right after (MC\'s read of PR 1)');
  assert.ok(lines.includes('  Target numbers (last 7 days):') && lines.includes('  Since the last brief:'));
  assert.ok(!lines.some((l) => l.includes(TOUCH_DEFINITION)));
});

test('the page renders the sections escaped and sends nothing', () => {
  const require = createRequire(import.meta.url);
  const BoardBrief = require('../public/brief-page.js');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const r = BoardBrief.renderBrief({ since: brief.since, sections: [...brief.sections, { id: 'x', title: '<b>t</b>', lines: ['<script>1</script>'] }] }, { esc });
  assert.match(r.header, /^since 2026-01-07 08:00Z$/);
  assert.ok(r.html.includes('&lt;script&gt;') && !r.html.includes('<script>'));
  assert.ok(r.html.includes('data-brief="decisions"') && !r.html.includes('#7 · slack intake'), 'the decisions section shows its count line; the rows are the decide list below');
  assert.equal(BoardBrief.renderBrief(null, { esc }).html, '');
  const src = readFileSync(new URL('../public/brief-page.js', import.meta.url), 'utf8');
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|method:/.test(src), 'the renderer makes no request');
});
