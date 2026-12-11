import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #953: a scheduled job whose one run has been alive past its limit. Judged by the
// schedule (StartInterval / StartCalendarInterval / selfheal), never by RunAtLoad; KeepAlive jobs never. Adds only:
// a red or stale card never turns amber, an unread ps changes no colour, observe changes no card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  runAgeMode, scheduleKind, runLimitMs, parseEtime, parsePsAges, fmtAge, overLine, applyRunAges, nextEpisodes, ENDED_KEEP,
  DEFAULT_CALENDAR_MINUTES,
} from '../src/run-age.mjs';
import { plistRecord, getRunAges, psAnswer } from '../src/collect.mjs';

const JOB = { label: 'com.example.poller', name: 'Demo poller' };
const MIN = 60000;

test('mode: only on and observe count; anything else is off', () => {
  assert.equal(runAgeMode({ mode: 'on' }), 'on');
  assert.equal(runAgeMode({ mode: 'observe' }), 'observe');
  for (const v of [undefined, null, {}, { mode: 'yes' }, 'true', true]) assert.equal(runAgeMode(v), 'off');
});

test('judged by schedule, not RunAtLoad: interval + RunAtLoad is judged', () => {
  const p = plistRecord(JOB, { ProgramArguments: ['/bin/sh', 'x.sh'], StartInterval: 900, RunAtLoad: true });
  assert.equal(scheduleKind(p), 'interval');
  assert.equal(runLimitMs(JOB, p), 45 * MIN);
});

test('calendar + RunAtLoad and a selfheal wrapper are judged as calendar', () => {
  const cal = plistRecord(JOB, { StartCalendarInterval: { Hour: 3, Minute: 15 }, RunAtLoad: true });
  assert.equal(scheduleKind(cal), 'calendar');
  assert.equal(runLimitMs(JOB, cal), DEFAULT_CALENDAR_MINUTES * MIN);
  const sh = plistRecord(JOB, { ProgramArguments: ['/bin/bash', '/x/selfheal-runner.sh', 'mark', 'daily:03:15', 'cmd'], StartCalendarInterval: [{ Hour: 3 }] });
  assert.equal(scheduleKind(sh), 'calendar');
});

test('never judged: KeepAlive (true or a condition dict, even with an interval) and no schedule at all', () => {
  assert.equal(scheduleKind(plistRecord(JOB, { KeepAlive: true, RunAtLoad: true })), null);
  assert.equal(scheduleKind(plistRecord(JOB, { KeepAlive: { SuccessfulExit: false }, StartInterval: 60 })), null);
  assert.equal(scheduleKind(plistRecord(JOB, { RunAtLoad: true })), null);
  assert.equal(scheduleKind(plistRecord(JOB, {})), null);
  assert.equal(runLimitMs(JOB, plistRecord(JOB, { KeepAlive: true })), null);
  // KeepAlive false is no KeepAlive
  assert.equal(scheduleKind(plistRecord(JOB, { KeepAlive: false, StartInterval: 300 })), 'interval');
  // the old card logic still reads only KeepAlive true
  assert.equal(plistRecord(JOB, { KeepAlive: { SuccessfulExit: false } }).keepAlive, false);
});

test('limits: the interval floor, the stale factor, the per-job override, the settings', () => {
  const short = plistRecord(JOB, { StartInterval: 60 });
  assert.equal(runLimitMs(JOB, short), 30 * MIN);                                   // 3 × 1 min < 30 min floor
  assert.equal(runLimitMs(JOB, short, { cfg: { intervalFloorMinutes: 5 } }), 5 * MIN);
  assert.equal(runLimitMs(JOB, plistRecord(JOB, { StartInterval: 3600 }), { staleFactor: 2 }), 120 * MIN);
  assert.equal(runLimitMs({ ...JOB, maxRunMinutes: 90 }, short), 90 * MIN);
  const cal = plistRecord(JOB, { StartCalendarInterval: { Hour: 1 } });
  assert.equal(runLimitMs(JOB, cal, { cfg: { calendarMinutes: 200 } }), 200 * MIN);
  assert.equal(runLimitMs({ ...JOB, maxRunMinutes: 75 }, cal), 75 * MIN);
});

test('ps etime forms', () => {
  assert.equal(parseEtime('00:05'), 5000);
  assert.equal(parseEtime('12:34'), (12 * 60 + 34) * 1000);
  assert.equal(parseEtime('19:15:55'), ((19 * 60 + 15) * 60 + 55) * 1000);
  assert.equal(parseEtime('06-06:19:40'), (((6 * 24 + 6) * 60 + 19) * 60 + 40) * 1000);
  for (const bad of ['', 'x', '1:2:3:4', '-1:00', null]) assert.equal(parseEtime(bad), null);
  const m = parsePsAges('4242   19:15:55\n  123 00:09\njunk\n');
  assert.deepEqual([...m.keys()], [4242, 123]);
  assert.equal(fmtAge(19 * 60 * MIN + 16 * MIN), '19h 16m');
  assert.equal(fmtAge(45 * MIN), '45m');
  assert.equal(fmtAge(50 * 60 * MIN), '2d 2h');
});

function card(status = 'ok', detail = 'loaded') { return { label: JOB.label, name: JOB.name, status, detail }; }

test('on: ok and due become warn with the pid launchd gives; under the limit nothing changes', () => {
  const a = card('ok'); const b = card('due', '03:15 slot pending'); const c = card('ok', 'last activity 2m ago');
  const ages = new Map([[4242, 19 * 60 * MIN], [2, 19 * 60 * MIN], [3, 10 * MIN]]);
  const r = applyRunAges([
    { job: a, pid: 4242, limitMs: 45 * MIN }, { job: b, pid: 2, limitMs: 120 * MIN }, { job: c, pid: 3, limitMs: 45 * MIN },
  ], ages, { mode: 'on' });
  assert.equal(a.status, 'warn');
  assert.match(a.detail, /run alive 19h 0m \(limit 45m\) · pid 4242 · no new run starts while it lives/);
  assert.equal(b.status, 'warn');
  assert.deepEqual(c, card('ok', 'last activity 2m ago'));
  assert.equal(r.over.length, 2);
  assert.equal(r.read, true);
});

test('adds only: failed, stale, overdue and down keep their colour and gain the age', () => {
  for (const s of ['failed', 'stale', 'overdue', 'down']) {
    const j = card(s, 'was red');
    applyRunAges([{ job: j, pid: 9, limitMs: MIN }], new Map([[9, 60 * MIN]]), { mode: 'on' });
    assert.equal(j.status, s);
    assert.match(j.detail, /^was red · run alive 1h 0m/);
  }
});

test('an unread ps changes no colour (a note under on only); a pid that is gone changes nothing', () => {
  const j = card('ok');
  const r = applyRunAges([{ job: j, pid: 9, limitMs: MIN }], null, { mode: 'on' });
  assert.equal(j.status, 'ok');
  assert.equal(j.detail, 'loaded · run age not read');
  assert.equal(r.read, false);
  const k = card('ok');
  applyRunAges([{ job: k, pid: 9, limitMs: MIN }], null, { mode: 'observe' });
  assert.deepEqual(k, card('ok'));
  const g = card('ok');
  applyRunAges([{ job: g, pid: 9, limitMs: MIN }], new Map(), { mode: 'on' });
  assert.deepEqual(g, card('ok'));
});

test('observe leaves the card byte-identical and still reports the run', () => {
  const j = card('ok');
  const before = JSON.stringify(j);
  const r = applyRunAges([{ job: j, pid: 4242, limitMs: 45 * MIN }], new Map([[4242, 19 * 60 * MIN]]), { mode: 'observe' });
  assert.equal(JSON.stringify(j), before);
  assert.equal(r.over.length, 1);
  assert.equal(r.over[0].pid, 4242);
  assert.equal(overLine(r.over[0]), 'Demo poller: one run alive 19h 0m (limit 45m), pid 4242; launchd starts no new run while it lives');
});

test('episodes: one line per label + pid; Mission Control told once, only under on (an observe episode is told at the flip)', () => {
  const over = (mode, pid = 4242) => ({ mode, read: true, over: [{ label: JOB.label, name: JOB.name, pid, ageMs: 60 * MIN, limitMs: MIN }] });
  let s = { episodes: {} };
  let n = nextEpisodes(s, over('observe'), { now: 1 });
  assert.equal(n.begun.length, 1); assert.equal(n.tell.length, 0); s = n.state;
  n = nextEpisodes(s, over('observe'), { now: 2 });
  assert.equal(n.begun.length, 0); assert.equal(n.tell.length, 0); s = n.state;
  n = nextEpisodes(s, over('on'), { now: 3 });
  assert.equal(n.begun.length, 0); assert.equal(n.tell.length, 1); s = n.state;
  n = nextEpisodes(s, over('on'), { now: 4 });
  assert.equal(n.tell.length, 0); s = n.state;
  // an unread ps ends nothing
  n = nextEpisodes(s, { mode: 'on', read: false, over: [] });
  assert.deepEqual(n.state, s);
  // a new pid (a new run stuck again) is a new episode; the old one ends
  n = nextEpisodes(s, over('on', 777), { now: 5 });
  assert.equal(n.begun.length, 1); assert.equal(n.tell.length, 1);
  assert.deepEqual(Object.keys(n.state.episodes), [`${JOB.label}#777`]);
  // nothing over = every episode ended
  assert.deepEqual(nextEpisodes(n.state, { mode: 'on', read: true, over: [] }).state.episodes, {});
});

test('ended episodes (#1051): label, pid, start, end and the limit it passed; the last 50; an unread ps ends nothing', () => {
  const T = 1_000_000_000;
  const over = (pid, ageMs, mode = 'observe') => ({ mode, read: true, over: [{ label: JOB.label, name: JOB.name, pid, ageMs, limitMs: 45 * MIN }] });
  let n = nextEpisodes({ episodes: {} }, over(4242, 50 * MIN), { now: T });
  n = nextEpisodes(n.state, over(4242, 60 * MIN), { now: T + 10 * MIN });
  assert.deepEqual(n.state.ended, []);
  // an unread ps keeps the episode open and records no end
  n = nextEpisodes(n.state, { mode: 'observe', read: false, over: [] }, { now: T + 20 * MIN });
  assert.deepEqual(n.state.ended, []);
  assert.equal(Object.keys(n.state.episodes).length, 1);
  n = nextEpisodes(n.state, { mode: 'observe', read: true, over: [] }, { now: T + 30 * MIN });
  assert.deepEqual(n.state.episodes, {});
  assert.deepEqual(n.state.ended, [{
    label: JOB.label, pid: 4242, start: T - 50 * MIN, overAt: T, end: T + 30 * MIN, limitMs: 45 * MIN, lastAgeMs: 60 * MIN,
  }]);
  // a state file written before #1051 (episodes with only at/told) still ends cleanly
  const old = nextEpisodes({ episodes: { [`${JOB.label}#99`]: { at: 5, told: 6 } } }, { mode: 'on', read: true, over: [] }, { now: 7 });
  assert.deepEqual(old.state.ended, [{ label: JOB.label, pid: 99, start: null, overAt: 5, end: 7, limitMs: null, lastAgeMs: null }]);
  // only the newest ENDED_KEEP are kept
  let s = { episodes: {}, ended: [] };
  for (let i = 0; i < ENDED_KEEP + 5; i++) {
    s = nextEpisodes(s, over(1000 + i, 50 * MIN), { now: T + i * 2 }).state;
    s = nextEpisodes(s, { mode: 'observe', read: true, over: [] }, { now: T + i * 2 + 1 }).state;
  }
  assert.equal(s.ended.length, ENDED_KEEP);
  assert.equal(s.ended[0].pid, 1005);
  assert.equal(s.ended.at(-1).pid, 1000 + ENDED_KEEP + 4);
});

test('ps answer: no live pid (exit 1, no output) is an answer; a timeout or kill is unread', () => {
  assert.equal(psAnswer(null, '  1 00:01\n'), '  1 00:01\n');
  assert.equal(psAnswer({ code: 1 }, ''), '');
  assert.equal(psAnswer({ code: 1, killed: true, signal: 'SIGKILL' }, ''), null);
  assert.equal(psAnswer({ code: 2 }, ''), null);
  assert.equal(psAnswer({ code: 2 }, ' 5 00:02\n'), null);
  assert.equal(psAnswer({ code: 1 }, ' 5 00:02\n'), ' 5 00:02\n');   // one pid gone, the other answered
});

test('a killed or timed-out ps is unread even with partial output, and changes no colour', async () => {
  for (const err of [{ killed: true, signal: 'SIGKILL', code: null }, { signal: 'SIGTERM', code: null }, { killed: true, code: 1 }]) {
    assert.equal(psAnswer(err, ' 5 19:00:00\n'), null, JSON.stringify(err));
  }
  // through getRunAges with the real answer function: partial output from a killed ps = null = unread
  const killed = async () => psAnswer({ killed: true, signal: 'SIGKILL', code: null }, ' 5 19:00:00\n');
  const ages = await getRunAges([5, 6], killed);
  assert.equal(ages, null);
  const j = { label: JOB.label, name: JOB.name, status: 'ok', detail: 'loaded' };
  applyRunAges([{ job: j, pid: 6, limitMs: MIN }], ages, { mode: 'on' });
  assert.equal(j.status, 'ok');
  assert.equal(j.detail, 'loaded · run age not read');
});

test('getRunAges: one ps call for every pid, unread passes through, no pid = no call', async () => {
  const calls = [];
  const fake = (out) => async (args) => { calls.push(args); return out; };
  assert.deepEqual(await getRunAges([], fake('x')), new Map());
  assert.equal(calls.length, 0);
  const m = await getRunAges([5, 6, 5], fake(' 5 01:00\n 6 02:00:00\n'));
  assert.deepEqual(calls.at(-1), ['-o', 'pid=,etime=', '-p', '5,6']);
  assert.equal(m.get(6), 2 * 3600 * 1000);
  assert.equal(await getRunAges([5], fake(null)), null);
});

test('getRunAges reads a real process, and a pid that has ended reads as no age (not unread)', { skip: process.platform === 'win32' }, async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 1200));
    const m = await getRunAges([child.pid]);
    assert.ok(m instanceof Map);
    assert.ok(m.get(child.pid) >= 1000, `age ${m.get(child.pid)}`);
  } finally { child.kill('SIGKILL'); }
  await new Promise((r) => child.once('exit', r));
  const gone = await getRunAges([child.pid]);
  assert.ok(gone instanceof Map);
  assert.equal(gone.has(child.pid), false);
});
