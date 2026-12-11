import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #989 (pick 2 of 12-06): a Codex pane's approval mode and reviewer on the tile, and a
// parked Codex (or Gemini) pane told once per episode. Neutral fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexModeOf, modeWarning, modeText, isParked, parkedPass, parkedText, endText, PARKED_MS, parkedMode, paneTargets, noticePlan } from '../src/parked-panes.mjs';
import { parseCodexWithMode } from '../src/context.mjs';
import { applyPatch } from '../src/tasks.mjs';
import { NEVER_SUPERSEDED } from '../src/mesh.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tc = (p, at = '2026-12-06T12:43:11.970Z') => JSON.stringify({ timestamp: at, type: 'turn_context', payload: p });
const tokens = JSON.stringify({ timestamp: '2026-12-06T12:44:00Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 1000 }, model_context_window: 100000 } } });

test('the mode: the newest turn_context of the rollout tail; amber only on a reviewer that is not the owner or full access', () => {
  const old = tc({ approval_policy: 'on-request', approvals_reviewer: 'auto', sandbox_policy: { type: 'workspace-write', network_access: false } }, '2026-12-06T12:33:37Z');
  const now = tc({ approval_policy: 'never', approvals_reviewer: 'user', sandbox_policy: { type: 'workspace-write', network_access: true } });
  const m = codexModeOf(['partial line {', old, tokens, now].join('\n'));
  assert.deepEqual(m, { approval: 'never', reviewer: 'user', sandbox: 'workspace-write', network: true, at: Date.parse('2026-12-06T12:43:11.970Z') });
  assert.equal(modeWarning(m), null);
  assert.equal(modeText(m), 'approval never · reviewer user · workspace-write+net');
  assert.match(modeWarning({ ...m, reviewer: 'auto' }), /reviewer auto \(not the owner\)/);
  assert.match(modeWarning({ ...m, sandbox: 'danger-full-access' }), /sandbox danger-full-access/);
  assert.equal(modeWarning({ approval: null, reviewer: null, sandbox: null }), null, 'unread is never amber');
  assert.equal(codexModeOf(tokens), null);
  // the gauge's one parse carries it, with the page's words and the amber reason
  const g = parseCodexWithMode([tokens, tc({ approval_policy: 'on-request', approvals_reviewer: 'auto', sandbox_policy: { type: 'workspace-write' } })].join('\n'));
  assert.equal(g.tokens, 1000);
  assert.match(g.mode.warn, /reviewer auto/);
  assert.equal(g.mode.text, 'approval on-request · reviewer auto · workspace-write');
});

test('parked: Codex at a dialog or an unreadable screen, Gemini at a dialog only; never busy, draft, ready or shell', () => {
  for (const s of ['dialog', 'unknown']) assert.equal(isParked(s, 'codex'), true, s);
  for (const s of ['ready', 'busy', 'draft', 'shell', 'unreadable']) assert.equal(isParked(s, 'codex'), false, s);
  assert.equal(isParked('dialog', 'gemini'), true);
  assert.equal(isParked('unknown', 'gemini'), false);
  assert.equal(isParked('dialog', 'claude'), false);
  assert.equal(PARKED_MS, 10 * 60e3);
  assert.equal(parkedMode(undefined), 'off'); assert.equal(parkedMode({ mode: 'observe' }), 'observe'); assert.equal(parkedMode({ mode: 'yes' }), 'off');
});

test('one notice per episode after 10 min of reads; it ends when the pane answers again; an unreadable read changes nothing', () => {
  const T = Date.parse('2026-12-06T10:00:00Z');
  const pane = (state, task = 7) => [{ agent: 'ledger-codex', vendor: 'codex', state, task }];
  let r = parkedPass(pane('dialog'), {}, { now: T });
  assert.deepEqual(r.notices, []); assert.equal(r.state.episodes['ledger-codex'].since, T);
  r = parkedPass(pane('dialog'), r.state, { now: T + 9 * 60e3 });
  assert.deepEqual(r.notices, [], 'not yet');
  r = parkedPass(pane('unknown'), r.state, { now: T + 10 * 60e3 });
  assert.deepEqual(r.notices.map((n) => [n.agent, n.minutes, n.task, n.state]), [['ledger-codex', 10, 7, 'unknown']]);
  r = parkedPass(pane('dialog'), r.state, { now: T + 30 * 60e3 });
  assert.deepEqual(r.notices, [], 'once per episode');
  r = parkedPass(pane('unreadable'), r.state, { now: T + 31 * 60e3 });
  assert.ok(r.state.episodes['ledger-codex'], 'a failed read neither ends nor starts one');
  r = parkedPass(pane('ready'), r.state, { now: T + 40 * 60e3 });
  assert.deepEqual(r.ends.map((e) => [e.agent, e.minutes]), [['ledger-codex', 40]]);
  assert.deepEqual(r.state.episodes, {});
  // a short park that clears before 10 min: no notice and no end line
  let q = parkedPass(pane('dialog'), {}, { now: T });
  q = parkedPass(pane('busy'), q.state, { now: T + 5 * 60e3 });
  assert.deepEqual([q.notices, q.ends], [[], []]);
  // no live task: the notice still comes (MC message + ticker only, the server files no block)
  const n = parkedPass(pane('dialog', null), parkedPass(pane('dialog', null), {}, { now: T }).state, { now: T + PARKED_MS }).notices[0];
  assert.equal(n.task, null);
  assert.equal(parkedText(n), 'the ledger-codex pane has shown a Codex prompt waiting for an answer for 10 min; open it (OPEN WORKSPACE) and answer it there');
  assert.match(endText({ agent: 'x', minutes: 12, episode: { since: T } }), /answers again after 12 min \(parked since 10:00Z\)/);
});

test('MC\'s read of 8e09b66: every non-closed Codex and Gemini pane is read, a live task or not; no task = ticker + MC message only', () => {
  const dir = [
    { name: 'ledger-codex', vendor: 'codex', workspaceId: 'W1', status: 'active' },
    { name: 'site-gemini', vendor: 'gemini', workspaceId: 'W2', status: 'active' },          // no live task (MC's case)
    { name: 'idle-codex', vendor: 'codex', workspaceId: 'W3', status: 'active' },            // no live task either
    { name: 'gone-codex', vendor: 'codex', workspaceId: 'W4', status: 'closed' },
    { name: 'builder', vendor: 'claude', workspaceId: 'W5', status: 'active' },
    { name: 'headless-codex', vendor: 'codex', status: 'active' },
  ];
  assert.deepEqual(paneTargets(dir).map((a) => a.name), ['ledger-codex', 'site-gemini', 'idle-codex']);
  // that shape end to end in the pure pass: a Gemini prompt for 10 min, no task → a notice with task null
  const T = Date.parse('2026-12-06T10:00:00Z');
  const p = [{ agent: 'site-gemini', vendor: 'gemini', state: 'dialog', task: null }];
  const n = parkedPass(p, parkedPass(p, {}, { now: T }).state, { now: T + PARKED_MS }).notices[0];
  assert.equal(n.task, null);
  assert.deepEqual(noticePlan(n, 'on'), { ticker: true, message: true, block: false }, 'no live task: no block');
  assert.deepEqual(noticePlan({ ...n, task: 7 }, 'on'), { ticker: true, message: true, block: true });
  assert.deepEqual(noticePlan({ ...n, task: 7 }, 'observe'), { ticker: true, message: false, block: false }, 'observe: the ticker line only');
  // the server takes its list from paneTargets and its steps from noticePlan
  const server = readFileSync(path.join(HERE, '..', 'server.mjs'), 'utf8');
  assert.match(server, /const agents = paneTargets\(dirCache\)/);
  assert.match(server, /const plan = noticePlan\(n, mode\)/);
  assert.doesNotMatch(server, /a\.vendor === vendor && live\.some/, 'no live-task filter on the reads');
});

test('MC\'s yes to the follow-up: a mode past the tail is found by one bounded look back, then kept while the file only grows', async () => {
  const { writeFile, appendFile, mkdtemp } = await import('node:fs/promises');
  const os = await import('node:os');
  const { lookBackMode, codexModeFor, forgetModes, LOOKBACK_STEP, LOOKBACK_MAX } = await import('../src/context.mjs');
  assert.equal(LOOKBACK_STEP, 1024 * 1024); assert.equal(LOOKBACK_MAX, 16 * 1024 * 1024);
  forgetModes();
  const dir = await mkdtemp(path.join(os.default.tmpdir(), 'codex mode '));
  const f = path.join(dir, 'rollout.jsonl');
  const filler = (n) => `${JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'x'.repeat(1000) } })}\n`.repeat(n);
  // the newest turn_context sits about 1.4 MB from the end: past the 256 KB tail and past one look-back step
  await writeFile(f, `${tc({ approval_policy: 'never', approvals_reviewer: 'user', sandbox_policy: { type: 'workspace-write', network_access: true } })}\n${filler(1400)}`);
  const found = await lookBackMode(f, { skip: 256 * 1024 });
  assert.deepEqual([found.approval, found.reviewer, found.sandbox, found.network], ['never', 'user', 'workspace-write', true]);
  let calls = 0;
  const look = async (...a) => { calls++; return lookBackMode(...a); };
  const m1 = await codexModeFor(f, null, { tailBytes: 256 * 1024, look });
  assert.equal(m1.text, 'approval never · reviewer user · workspace-write+net'); assert.equal(m1.warn, null);
  await appendFile(f, filler(20));
  const m2 = await codexModeFor(f, null, { tailBytes: 256 * 1024, look });
  assert.equal(m2.text, m1.text); assert.equal(calls, 1, 'the file only grew: kept, no second look back');
  // a newer mode in the tail wins and is the one kept from then on
  const fresh = { approval: 'on-request', reviewer: 'auto', sandbox: 'workspace-write', network: false, at: null, warn: 'reviewer auto (not the owner)', text: 'x' };
  assert.equal(await codexModeFor(f, fresh, { tailBytes: 256 * 1024, look }), fresh);
  assert.equal(await codexModeFor(f, null, { tailBytes: 256 * 1024, look }), fresh);
  assert.equal(calls, 1);
  // a file that shrank (rotated) is read again
  await writeFile(f, filler(10));
  assert.equal(await codexModeFor(f, null, { tailBytes: 256 * 1024, look }), null);
  assert.equal(calls, 2);
  // bounded: a turn_context further back than the limit is not read, and the miss is kept (no read per poll)
  const g = path.join(dir, 'long.jsonl');
  await writeFile(g, `${tc({ approval_policy: 'never', approvals_reviewer: 'user', sandbox_policy: { type: 'workspace-write' } })}\n${filler(3000)}`);
  assert.equal(await lookBackMode(g, { skip: 0, max: 2 * 1024 * 1024 }), null);
  assert.notEqual(await lookBackMode(g, { skip: 0, max: 4 * 1024 * 1024 }), null);
  const before = calls;
  const shortLook = (file, o) => look(file, { ...o, max: 1024 * 1024 });
  await codexModeFor(g, null, { tailBytes: 256 * 1024, look: shortLook });
  await appendFile(g, filler(5));
  await codexModeFor(g, null, { tailBytes: 256 * 1024, look: shortLook });
  assert.equal(calls - before, 1, 'a miss is kept too');
  forgetModes();
});

test('the board may block and unblock only from its own process (ctx.parkedBoard), and only those two ops', () => {
  const t = { id: 5, status: 'in_progress', owner: 'ledger-codex', comments: [], blocked_on: [], gates: [], links: {}, checklist: {}, history: [], created_at: '2026-12-06T09:00:00Z', updated_at: '2026-12-06T09:00:00Z' };
  assert.throws(() => applyPatch(t, { op: 'block', actor: 'board', blocked_on: ['owner'], text: 'x' }, {}), /only the owner/);
  const b = applyPatch(t, { op: 'block', actor: 'board', blocked_on: ['owner'], text: 'parked' }, { parkedBoard: true });
  assert.equal(b.task.status, 'blocked');
  const u = applyPatch(b.task, { op: 'unblock', actor: 'board', text: 'cleared' }, { parkedBoard: true });
  assert.equal(u.task.status, 'in_progress');
  assert.throws(() => applyPatch(t, { op: 'cancel', actor: 'board', text: 'x' }, { parkedBoard: true }), /only the (requester, )?owner/);
  assert.throws(() => applyPatch(t, { op: 'block', actor: 'someone-else', blocked_on: ['owner'], text: 'x' }, { parkedBoard: true }), /only the owner/);
  assert.ok(NEVER_SUPERSEDED.has('parked'));
  // the PATCH route builds its ctx from fixed keys: it never passes parkedBoard
  const server = readFileSync(path.join(HERE, '..', 'server.mjs'), 'utf8');
  assert.equal((server.match(/parkedBoard: true/g) || []).length, 2, 'only the parked-pane stage sets it (block and unblock)');
});
