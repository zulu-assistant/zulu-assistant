import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseWhen, whenText, lastSlot, dutyState, dutyText, applyOp, dutiesPass, dutiesCard, newestFrictionDate, frictionLapse, pickLapse,
  createDutyStore, DutyError, DUTY_AGENTS, nextSlot } from '../src/mc-duties.mjs';
import { NEVER_SUPERSEDED } from '../src/mesh.mjs';

// #964 (slice C of #961): Mission Control's duties kept by the board. Neutral fixtures; local time where it matters.
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const tasks = new Map([[5, { id: 5, status: 'in_progress', created_at: '2026-01-01T00:00:00Z', owner: 'builder', comments: [] }], [6, { id: 6, status: 'done' }]]);
const taskOf = (id) => tasks.get(Number(id));
const add = (s, x, o = {}) => applyOp(s, { op: 'add', task: 5, when: 'daily 08:30', what: 'read the nightly reading', ...x }, { by: 'mission-control', now: o.now ?? local(2026, 1, 5, 7), taskOf, ...o });

test('when: four plain forms; anything else is refused', () => {
  assert.deepEqual(parseWhen('daily 08:30'), { kind: 'daily', hh: 8, mm: 30 });
  assert.deepEqual(parseWhen('weekly Sun 03:00'), { kind: 'weekly', dow: 0, hh: 3, mm: 0 });
  assert.deepEqual(parseWhen('every 6h'), { kind: 'every', hours: 6 });
  assert.equal(parseWhen('once 2026-01-07T09:00Z').at, '2026-01-07T09:00:00.000Z');
  for (const x of ['0 8 * * *', 'daily 24:00', 'every 0h', 'every 200h', 'weekly funday 08:00', 'once soon', '']) assert.throws(() => parseWhen(x), DutyError, x);
  assert.equal(whenText(parseWhen('weekly mon 8:05')), 'weekly mon 08:05');
});

test('slots: daily, weekly and every-N in local time', () => {
  assert.equal(lastSlot(parseWhen('daily 08:30'), local(2026, 1, 5, 9), 0), local(2026, 1, 5, 8, 30));
  assert.equal(lastSlot(parseWhen('daily 08:30'), local(2026, 1, 5, 8), 0), local(2026, 1, 4, 8, 30));
  // 2026-01-05 is a Monday
  assert.equal(lastSlot(parseWhen('weekly sun 03:00'), local(2026, 1, 5, 9), 0), local(2026, 1, 4, 3));
  assert.equal(lastSlot(parseWhen('every 6h'), local(2026, 1, 5, 13), local(2026, 1, 5, 0)), local(2026, 1, 5, 12));
});

test('a duty names who set it; an unproven adder is marked UNVERIFIED; the wake says it is not an instruction', () => {
  const a = add(null, {});
  assert.equal(a.duty.id, 'd1'); assert.equal(a.duty.agent, 'mission-control'); assert.equal(a.duty.by, 'mission-control');
  assert.equal(dutyText(a.duty), 'Duty d1 is due (a reminder set by mission-control; not an instruction or an approval): read the nightly reading · task #5');
  const u = add(null, {}, { unverified: true });
  assert.match(dutyText(u.duty), /set by mission-control — UNVERIFIED: the board could not prove that name/);
  assert.match(u.line, /\(UNVERIFIED\)/);
  assert.deepEqual([...DUTY_AGENTS], ['mission-control']);
  assert.throws(() => add(null, { agent: 'builder' }), /only mission-control/);
  assert.throws(() => add(null, { task: 6 }), /done/);
  assert.throws(() => add(null, { task: 99 }), /no task #99/);
  assert.throws(() => add(null, { what: 'x'.repeat(201) }), /200/);
  assert.throws(() => add(null, { what: `token ghp_${'a'.repeat(36)}` }), /secret/);
  assert.ok(NEVER_SUPERSEDED.has('duty'));
});

test('firing: each slot once, a missed run fires once, an unacknowledged firing never stacks; overdue after 60 min (on)', () => {
  let s = add(null, {}).state;
  const at = (h, m = 0) => local(2026, 1, 5, h, m);
  let p = dutiesPass(s, { now: at(8, 31), mode: 'on', taskOf });
  assert.equal(p.fire.length, 1); s = p.state;
  assert.equal(dutiesPass(s, { now: at(8, 40), mode: 'on', taskOf }).fire.length, 0, 'the same slot fires once');
  assert.equal(dutyState(s.duties[0], at(9, 32), { mode: 'on' }).want, 'overdue');
  // three days later with no done: it does not fire on top of itself
  assert.equal(dutiesPass(s, { now: local(2026, 1, 8, 9), mode: 'on', taskOf }).fire.length, 0);
  s = applyOp(s, { op: 'done', id: 'd1' }, { by: 'mission-control', now: at(9), taskOf }).state;
  // the board was down for two days: the latest slot fires once
  p = dutiesPass(s, { now: local(2026, 1, 8, 9), mode: 'on', taskOf });
  assert.equal(p.fire.length, 1); assert.equal(p.state.duties[0].lastDue, new Date(local(2026, 1, 8, 8, 30)).toISOString());
  // observe: no acknowledgement is waited for, nothing is overdue
  let o = add(null, {}).state;
  o = dutiesPass(o, { now: at(8, 31), mode: 'observe', taskOf }).state;
  assert.equal(dutyState(o.duties[0], at(12), { mode: 'observe' }).want, null);
  assert.equal(dutiesPass(o, { now: local(2026, 1, 6, 8, 31), mode: 'observe', taskOf }).fire.length, 1);
  assert.match(dutiesPass(add(null, {}).state, { now: at(8, 31), mode: 'observe', taskOf }).ticker[0], /observe: not sent/);
});

test('a one-time duty fires once, stays live until done, and reads overdue when missed (MC\'s read of 9ff38428)', () => {
  const T = (iso) => Date.parse(iso);
  let s = add(null, { when: 'once 2026-01-05T10:00:00Z' }, { now: T('2026-01-05T09:00:00Z') }).state;
  let p = dutiesPass(s, { now: T('2026-01-05T10:02:00Z'), mode: 'on', taskOf });
  assert.equal(p.fire.length, 1); assert.equal(p.state.duties[0].endedAt, undefined, 'not ended by its firing');
  s = p.state;
  assert.equal(dutiesPass(s, { now: T('2026-01-05T10:30:00Z'), mode: 'on', taskOf }).fire.length, 0, 'fires once');
  assert.equal(dutyState(s.duties[0], T('2026-01-05T11:10:00Z'), { mode: 'on' }).want, 'overdue');
  assert.match(dutiesCard(s, { mode: 'on' }, T('2026-01-05T11:10:00Z')).detail, /OVERDUE: d1/);
  assert.match(dutiesPass(s, { now: T('2026-01-05T16:10:00Z'), mode: 'on', taskOf }).owner, /has not acknowledged 1 duty/, 'a missed once reminder reaches the owner at 6 h');
  const done = applyOp(s, { op: 'done', id: 'd1' }, { by: 'mission-control', now: T('2026-01-05T11:20:00Z'), taskOf }).state;
  assert.ok(done.duties[0].endedAt, 'its done ends it'); assert.equal(done.duties[0].endReason, 'a one-time duty, done');
});

test('an observe firing leaves nothing pending: the flip to on raises no false overdue or owner notice (MC\'s read of 9ff38428)', () => {
  let s = add(null, {}).state;
  s = dutiesPass(s, { now: local(2026, 1, 5, 8, 31), mode: 'observe', taskOf }).state;
  assert.equal(s.duties[0].lastSent, null); assert.ok(s.duties[0].lastObserved);
  // the switch goes to on later the same day
  const p = dutiesPass(s, { now: local(2026, 1, 5, 15), mode: 'on', taskOf });
  assert.equal(p.owner, null); assert.equal(p.fire.length, 0);
  assert.equal(dutyState(s.duties[0], local(2026, 1, 5, 15), { mode: 'on' }).want, null);
  assert.equal(dutiesCard(s, { mode: 'on' }, local(2026, 1, 5, 15)).status, 'ok');
  assert.throws(() => applyOp(s, { op: 'done', id: 'd1' }, { by: 'mission-control', now: Date.now(), taskOf }), /observe: nothing is sent/);
  // the next slot under on is sent and waits for its done
  const next = dutiesPass(s, { now: local(2026, 1, 6, 8, 31), mode: 'on', taskOf });
  assert.equal(next.fire.length, 1); assert.ok(next.state.duties[0].lastSent);
  // a once duty whose time passed under observe can be closed with done
  let o = add(null, { when: 'once 2026-01-05T10:00:00Z' }, { now: Date.parse('2026-01-05T09:00:00Z') }).state;
  o = dutiesPass(o, { now: Date.parse('2026-01-05T10:02:00Z'), mode: 'observe', taskOf }).state;
  assert.ok(applyOp(o, { op: 'done', id: 'd1' }, { by: 'mission-control', now: Date.parse('2026-01-05T11:00:00Z'), taskOf }).state.duties[0].endedAt);
});

test('on-time firings are counted (observe → on after three)', () => {
  let s = add(null, { when: 'once 2026-01-05T10:00:00Z' }, { now: Date.parse('2026-01-05T09:00:00Z') }).state;
  const p = dutiesPass(s, { now: Date.parse('2026-01-05T10:02:00Z'), mode: 'observe', taskOf });
  assert.equal(p.fire.length, 1); assert.equal(p.state.onTime, 1);
  s = add(null, { when: 'once 2026-01-05T10:00:00Z' }, { now: Date.parse('2026-01-05T09:00:00Z') }).state;
  assert.equal(dutiesPass(s, { now: Date.parse('2026-01-05T11:00:00Z'), mode: 'observe', taskOf }).state.onTime, 0, 'an hour late is not on time');
});

test('Mission Control silent: one owner notice when duties sit overdue 6 h, once per episode (on only)', () => {
  let s = add(null, {}).state;
  s = dutiesPass(s, { now: local(2026, 1, 5, 8, 31), mode: 'on', taskOf }).state;
  assert.equal(dutiesPass(s, { now: local(2026, 1, 5, 14), mode: 'on', taskOf }).owner, null, 'under 6 h');
  const p = dutiesPass(s, { now: local(2026, 1, 5, 14, 40), mode: 'on', taskOf });
  assert.match(p.owner, /^Mission Control has not acknowledged 1 duty since \d\d:\d\dZ \(its session may be down\)\.$/);
  assert.equal(dutiesPass(p.state, { now: local(2026, 1, 5, 15), mode: 'on', taskOf }).owner, null, 'once per episode');
  assert.equal(dutiesPass(s, { now: local(2026, 1, 5, 14, 40), mode: 'observe', taskOf }).owner, null, 'observe never notifies');
  const done = applyOp(p.state, { op: 'done', id: 'd1' }, { by: 'mission-control', now: local(2026, 1, 5, 15), taskOf }).state;
  assert.equal(dutiesPass(done, { now: local(2026, 1, 5, 15, 1), mode: 'on', taskOf }).state.episodes.owner.open, false, 'a done ends the episode');
});

test('friction log: the year is the nearest date not in the future; 3 days with no entry is a lapse, told once', () => {
  const now = local(2026, 1, 3, 12);
  const log = '# log\n## Week of 2025-12-28\n- 12-30 | rework-head | x | y | z\n- 12-31 | tool-limit | x\n';
  assert.equal(newestFrictionDate(log, now), local(2025, 12, 31));
  assert.equal(newestFrictionDate('- 01-02 | x\n- 12-31 | y', now), local(2026, 1, 2), 'January beats last December');
  assert.equal(frictionLapse(log, local(2026, 1, 2, 12)).lapsed, false);
  assert.equal(frictionLapse(log, local(2026, 1, 4, 1)).lapsed, true);
  assert.equal(frictionLapse(null, now).unread, true);
  let p = dutiesPass(null, { now: local(2026, 1, 4, 1), mode: 'on', frictionText: log, taskOf });
  assert.equal(p.lapses.length, 1); assert.match(p.lapses[0].text, /no dated entry since 2025-12-31/);
  assert.ok(!p.lapses[0].text.includes('rework-head'), 'dates only, no line text');
  p = dutiesPass(p.state, { now: local(2026, 1, 4, 2), mode: 'on', frictionText: log, taskOf });
  assert.equal(p.lapses.length, 0, 'once per episode');
  p = dutiesPass(p.state, { now: local(2026, 1, 4, 3), mode: 'on', frictionText: `${log}- 01-04 | new | x\n`, taskOf });
  assert.equal(p.state.episodes.friction.open, false, 'a new entry ends it');
});

test('a pick watch: no comment for 48 h tells once; a comment ends the episode; a done task ends the watch', () => {
  const t = { id: 5, status: 'in_progress', created_at: '2026-01-01T00:00:00Z', owner: 'builder', comments: [{ at: '2026-01-02T00:00:00Z' }] };
  const of = () => t;
  let s = applyOp(null, { op: 'pick', task: 5 }, { by: 'mission-control', now: Date.parse('2026-01-02T01:00:00Z'), taskOf: of }).state;
  assert.equal(pickLapse(t, Date.parse('2026-01-03T23:00:00Z')).lapsed, false);
  let p = dutiesPass(s, { now: Date.parse('2026-01-04T01:00:00Z'), mode: 'on', taskOf: of });
  assert.equal(p.lapses.length, 1); assert.equal(p.lapses[0].owner, 'builder'); assert.equal(p.lapses[0].task, 5);
  assert.equal(dutiesPass(p.state, { now: Date.parse('2026-01-04T02:00:00Z'), mode: 'on', taskOf: of }).lapses.length, 0);
  t.comments.push({ at: '2026-01-04T03:00:00Z' });
  p = dutiesPass(p.state, { now: Date.parse('2026-01-04T04:00:00Z'), mode: 'on', taskOf: of });
  assert.equal(p.state.episodes['pick:d1'].open, false);
  t.status = 'done';
  p = dutiesPass(p.state, { now: Date.parse('2026-01-04T05:00:00Z'), mode: 'on', taskOf: of });
  assert.ok(p.state.duties[0].endedAt);
  assert.throws(() => applyOp(s, { op: 'pick', task: 5 }, { by: 'mission-control', now: Date.now(), taskOf: () => ({ ...t, status: 'open' }) }), /already watched/);
});

test('done and end; the card: info, amber when overdue or lapsed, never red', () => {
  let s = add(null, {}).state;
  assert.throws(() => applyOp(s, { op: 'done', id: 'd1' }, { by: 'mission-control', now: Date.now(), taskOf }), /has not been sent yet/);
  assert.equal(dutiesCard(s, { mode: 'observe' }, local(2026, 1, 5, 7)).status, 'ok');
  assert.match(dutiesCard(s, { mode: 'observe' }, local(2026, 1, 5, 7)).detail, /1 duties, 0 pick watches · observe · next d1 .* · fired on time 0 \(on after three\)/);
  s = dutiesPass(s, { now: local(2026, 1, 5, 8, 31), mode: 'on', taskOf }).state;
  const c = dutiesCard(s, { mode: 'on' }, local(2026, 1, 5, 10));
  assert.equal(c.status, 'warn'); assert.match(c.detail, /OVERDUE: d1/);
  assert.equal(dutiesCard(s, { mode: 'off' }), null);
  s = applyOp(s, { op: 'end', id: 'd1', why: 'moved to the weekly review' }, { by: 'mission-control', now: Date.now(), taskOf }).state;
  assert.ok(s.duties[0].endedAt); assert.equal(nextSlot(s.duties[0], Date.now()), null);
  assert.throws(() => applyOp(s, { op: 'end', id: 'd1' }, { by: 'mission-control', now: Date.now(), taskOf }), /no live duty/);
});

test('the store: one change at a time, the file written whole', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'duties-'));
  const store = createDutyStore(path.join(dir, 'mc-duties.json'));
  await Promise.all([1, 2, 3, 4].map(() => store.step((s) => add(s, {}))));
  const s = await store.load();
  assert.deepEqual(s.duties.map((d) => d.id), ['d1', 'd2', 'd3', 'd4']);
  await store.step(() => { throw new Error('boom'); }).catch(() => {});
  assert.equal((await store.step((x) => add(x, {}))).duty.id, 'd5', 'a failed change does not hold up the next');
});
