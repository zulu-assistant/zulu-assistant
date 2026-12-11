import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// #857: the context autopilot for every engine. Codex as Claude (warn, compact, resume); Gemini messages only (its
// CLI compresses itself at half its limit); a compaction by the agent itself after the warn gets the resume; an agent
// with `continuity: false` saves by its own task comment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nextAction, inScope, continuityFile, commentIsSave, engineThresholds, messages, runAutopilot, DEFAULTS, ENGINE_DEFAULTS } from '../src/context-autopilot.mjs';
import { parseGeminiTail, gauge } from '../src/context.mjs';

const MIN = 60e3;
const T0 = Date.parse('2026-11-28T10:00:00Z');

test('engine thresholds: Gemini asks for the save at 40 and never compacts; Claude and Codex unchanged; settings override', () => {
  const g = engineThresholds(DEFAULTS, {}, 'gemini');
  assert.equal(g.warnPct, 40);
  assert.equal(g.compact, 'never');
  assert.deepEqual(engineThresholds(DEFAULTS, {}, 'claude'), DEFAULTS);
  assert.deepEqual(engineThresholds(DEFAULTS, {}, 'codex'), DEFAULTS);
  assert.equal(engineThresholds(DEFAULTS, { engines: { gemini: { warnPct: 35 } } }, 'gemini').warnPct, 35);
  assert.equal(engineThresholds(DEFAULTS, { engines: { codex: { compactPct: 75 } } }, 'codex').compactPct, 75);
  assert.equal(ENGINE_DEFAULTS.codex, undefined);
});

test('Gemini (compact never): warned at 40, then no command at any reading, not even past force', () => {
  const t = engineThresholds(DEFAULTS, {}, 'gemini');
  const w = nextAction(null, { pct: 42 }, { now: T0, t });
  assert.equal(w.action, 'warn');
  for (const pct of [46, 80, 95, 100]) {
    const r = nextAction(w.next, { pct }, { now: T0 + 30 * MIN, fresh: T0 + MIN, t });
    assert.equal(r.action, null, String(pct));
  }
});

test('a compaction by the agent itself after the warn sends the resume (Gemini and Claude), never a reset', () => {
  for (const vendor of ['gemini', 'claude']) {
    const t = engineThresholds(DEFAULTS, {}, vendor);
    const w = nextAction(null, { pct: vendor === 'gemini' ? 45 : 75 }, { now: T0, t });
    const r = nextAction(w.next, { pct: 0, estimated: true, compacted: true }, { now: T0 + 5 * MIN, t });
    assert.equal(r.action, 'resume', vendor);
    assert.equal(r.self, true);
    assert.equal(r.next.phase, 'ok');
  }
  // no warn before it: a compaction reading below warn changes nothing
  assert.equal(nextAction(null, { pct: 0, estimated: true, compacted: true }, { now: T0, t: DEFAULTS }).action, null);
});

test('the board-typed path is unchanged for Codex: warn, compact once saved, resume on the drop', () => {
  const t = engineThresholds(DEFAULTS, {}, 'codex');
  const w = nextAction(null, { pct: 72 }, { now: T0, t });
  assert.equal(w.action, 'warn');
  const c = nextAction(w.next, { pct: 81 }, { now: T0 + 2 * MIN, fresh: T0 + MIN, t });
  assert.equal(c.action, 'compact');
});

test('scope: Gemini is in; exclude and only still win; a --profile agent and an unknown engine stay out', () => {
  const on = { mode: 'on' };
  assert.equal(inScope({ name: 'g', workspaceId: 'W', vendor: 'gemini' }, on), true);
  assert.equal(inScope({ name: 'g', workspaceId: 'W', vendor: 'gemini' }, { ...on, exclude: ['g'] }), false);
  assert.equal(inScope({ name: 'g', workspaceId: 'W', vendor: 'gemini' }, { ...on, only: ['x'] }), false);
  assert.equal(inScope({ name: 'q', workspaceId: 'W', vendor: 'codex', profile: 'local' }, on), false);
  assert.equal(inScope({ name: 'o', workspaceId: 'W', vendor: 'other' }, on), false);
});

test('continuity false: the repo file is still named to update and re-read; the comment is the signal', () => {
  const a = { name: 'pair-a', kind: 'resident', repo: '/r/shared' };
  const file = path.join('/r/shared', '.claude/RESIDENT-STATE.md');
  assert.equal(continuityFile(a, { continuity: { 'pair-a': false } }), file);
  assert.equal(commentIsSave(a, { continuity: { 'pair-a': false } }), true);
  assert.equal(commentIsSave(a, {}), false);
  const m = messages({ agent: a, pct: 72, file, focus: 9, t: DEFAULTS, commentSave: true });
  assert.match(m.warn, /update \/r\/shared\/\.claude\/RESIDENT-STATE\.md/);
  assert.match(m.warn, /then post one line saying so on your task \(task\.sh comment 9 .*the comment is the signal/);
  assert.match(m.resume, /re-read \/r\/shared\/\.claude\/RESIDENT-STATE\.md \(RESUME HERE\)/);
  // an agent with no file at all is still told to post its state as a comment
  assert.match(messages({ agent: a, pct: 72, file: null, focus: 9, t: DEFAULTS }).warn, /post your state as a comment on your task/);
});

test('runAutopilot, continuity false: the shared file being newer does not count as this agent\'s save', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ctx engines-'));
  const pair = [{ name: 'pair-a', workspaceId: 'P1', vendor: 'codex', kind: 'resident', repo: '/r/shared' }];
  const cfg = { mode: 'on', continuity: { 'pair-a': false } };
  let h = harness({ cfg, gauges: { P1: { pct: 72 } } });
  await runAutopilot(pair, h.deps(dir, T0));
  h = harness({ cfg, gauges: { P1: { pct: 82 } }, mtime: T0 + MIN });
  await runAutopilot(pair, h.deps(dir, T0 + 2 * MIN));
  assert.deepEqual(h.log.compact, [], 'the file was touched, but no comment: no compact before the force level');
  h = harness({ cfg, gauges: { P1: { pct: 82 } }, comment: T0 + MIN });
  await runAutopilot(pair, h.deps(dir, T0 + 3 * MIN));
  assert.deepEqual(h.log.compact, ['pair-a']);
});

test('messages: Gemini is told its CLI compresses itself; a resume after its own compaction says so', () => {
  const t = engineThresholds(DEFAULTS, {}, 'gemini');
  const m = messages({ agent: { name: 'g' }, pct: 41, file: '/r/x/.claude/RESIDENT-STATE.md', focus: 3, t, self: true });
  assert.match(m.warn, /compresses its own history/);
  assert.doesNotMatch(m.warn, /\/compact/);
  assert.match(m.resume, /^your session was compacted/);
  assert.match(messages({ agent: { name: 'c' }, pct: 81, file: null, focus: 3, t: DEFAULTS }).resume, /^compacted by the board at 81%/);
});

// The session file shapes seen in the probe (Gemini CLI 0.71.1): a counted turn; then /compress = one $patch removing
// every earlier message and no token line; then the next turn.
const userLine = (id) => JSON.stringify({ id, type: 'user', content: 'x' });
const turn = (id, input, model = 'gemini-3.8-flash') => JSON.stringify({ id, type: 'gemini', model, timestamp: '2026-11-28T09:06:40Z', tokens: { input, output: 10, total: input + 10 } });
const patch = (...ids) => JSON.stringify({ $patch: { removeIds: ids } });

test('Gemini reader: a counted turn, then a compression reads as compacted (size 0), then the next turn counts', () => {
  const before = [userLine('u1'), turn('g1', 12031)].join('\n');
  assert.deepEqual(parseGeminiTail(before), { tokens: 12031, model: 'gemini-3.8-flash', at: Date.parse('2026-11-28T09:06:40Z') });
  const compressed = [before, patch('u1', 'g1'), JSON.stringify({ id: 'i1', type: 'info', content: '' })].join('\n');
  assert.deepEqual(parseGeminiTail(compressed), { tokens: 0, model: 'gemini-3.8-flash', at: null, estimated: true, compacted: true });
  const next = [compressed, userLine('u2'), turn('g2', 900)].join('\n');
  assert.equal(parseGeminiTail(next).tokens, 900);
  assert.equal(parseGeminiTail(next).compacted, undefined);
});

test('Gemini reader: a rewind that removes only the newest turn reads the turn before it, not a compaction', () => {
  const text = [userLine('u1'), turn('g1', 5000), userLine('u2'), turn('g2', 7000), patch('u2', 'g2')].join('\n');
  const r = parseGeminiTail(text);
  assert.equal(r.tokens, 5000);
  assert.equal(r.compacted, undefined);
  assert.equal(parseGeminiTail(''), null);
});

test('gauge carries compacted; a compacted reading is 0% and estimated', () => {
  const g = gauge({ tokens: 0, window: 1048576, source: 'gemini', estimated: true, compacted: true });
  assert.equal(g.pct, 0);
  assert.equal(g.estimated, true);
  assert.equal(g.compacted, true);
  assert.equal(gauge({ tokens: 10, window: 100, source: 'codex' }).compacted, undefined);
});

function harness({ cfg = { mode: 'on' }, gauges, mtime = 0, comment = 0 }) {
  const log = { tell: [], compact: [], event: [] };
  return {
    log,
    deps: (dir, now) => ({
      ctx: new Map(Object.entries(gauges)), cfg, t: DEFAULTS, now,
      stateFile: path.join(dir, 'context-state.json'),
      mtime: async () => mtime,
      focusFor: async () => 7,
      commentAt: async () => comment,
      compact: async (a) => { log.compact.push(a.name); return { delivered: true }; },
      tell: async (a, text) => { log.tell.push([a.name, text]); },
      tellMC: async () => {},
      comment: async () => {},
      event: (k, text) => { log.event.push(text); },
    }),
  };
}

test('runAutopilot, Gemini: the save asked at 40, nothing typed at 95, the resume after its own compression', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ctx engines-'));
  const gem = [{ name: 'gem', workspaceId: 'G1', vendor: 'gemini', kind: 'resident', repo: '/r/g' }];
  let h = harness({ gauges: { G1: { pct: 41 } } });
  await runAutopilot(gem, h.deps(dir, T0));
  assert.equal(h.log.tell.length, 1);
  assert.match(h.log.tell[0][1], /compresses its own history/);
  h = harness({ gauges: { G1: { pct: 95 } } });
  await runAutopilot(gem, h.deps(dir, T0 + 20 * MIN));
  assert.deepEqual(h.log.compact, []);
  assert.deepEqual(h.log.tell, []);
  h = harness({ gauges: { G1: { pct: 0, estimated: true, compacted: true } } });
  const r = await runAutopilot(gem, h.deps(dir, T0 + 25 * MIN));
  assert.deepEqual(r.changed.map((c) => c.action), ['resume']);
  assert.match(h.log.tell[0][1], /^your session was compacted/);
  assert.match(h.log.event.join('\n'), /compacted by itself/);
});

test('runAutopilot, Codex: the board types /compact (deps.compact) once the save is seen', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ctx engines-'));
  const cdx = [{ name: 'cdx', workspaceId: 'C1', vendor: 'codex', kind: 'resident', repo: '/r/c' }];
  let h = harness({ gauges: { C1: { pct: 72 } } });
  await runAutopilot(cdx, h.deps(dir, T0));
  h = harness({ gauges: { C1: { pct: 91 } } });
  await runAutopilot(cdx, h.deps(dir, T0 + 2 * MIN));
  assert.deepEqual(h.log.compact, ['cdx']);
});
