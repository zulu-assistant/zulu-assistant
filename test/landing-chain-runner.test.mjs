import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, chmod, readFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLandingChain, chainMode, profileFor, readDirty, GIT_BARE, PROFILE, BUSY_WAIT_MS, pointerProblem, slugOfUrl, STATUS_ARGS, receiptBacking, runStartCheck, agedOnChains } from '../src/landing-chain.mjs';
import { readdir, stat } from 'node:fs/promises';
import { createLedger } from '../src/tasks.mjs';
import { createReceiptChain } from '../src/receipt-chain.mjs';
import { NEVER_SUPERSEDED } from '../src/mesh.mjs';
import { OWNER } from '../src/config.mjs';

// #962 PR 2: the chain RUNS for rows filed under `on`. Real git in a scratch repository (a folder name with a space),
// gh faked, the board's own pieces (exit, server close, start check, integrity) injected. Nothing restarts a board:
// `exit` is a recorder. Neutral fixtures: acme/board, com.example.board.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LABEL = 'com.example.board';
const GENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GENV }).trim();

/** origin (bare), the live checkout at the base, and a merge commit pushed to origin by another clone. */
async function repos() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'landing run '));
  const origin = path.join(root, 'origin.git'); const live = path.join(root, 'live board'); const other = path.join(root, 'other');
  g(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  g(root, ['clone', '-q', origin, live]);
  await mkdir(path.join(live, 'src'), { recursive: true }); await mkdir(path.join(live, 'overlay', 'config'), { recursive: true });
  await writeFile(path.join(live, 'src', 'a.mjs'), 'export const a = 1;\n');
  await writeFile(path.join(live, 'overlay', 'config', 'mesh.json'), '{}\n');
  await writeFile(path.join(live, 'overlay', 'config', 'jobs.mjs'), 'export const SETTINGS = {};\n');
  await writeFile(path.join(live, '.gitignore'), 'node_modules/\n');
  g(live, ['add', '.']); g(live, ['commit', '-qm', 'base']); g(live, ['push', '-q', 'origin', 'main']);
  g(root, ['clone', '-q', origin, other]);
  const land = async (file, text) => { await writeFile(path.join(other, file), text); g(other, ['add', '.']); g(other, ['commit', '-qm', `land ${file}`]); g(other, ['push', '-q', 'origin', 'main']); return g(other, ['rev-parse', 'HEAD']); };
  const sha = await land('src/a.mjs', 'export const a = 2;\n');
  return { root, origin, live, other, sha, land, base: g(live, ['rev-parse', 'HEAD']) };
}

const realGit = (args, cwd) => new Promise((resolve) => execFile('git', args, { cwd, encoding: 'utf8', env: GENV }, (err, out) =>
  resolve(err ? { out: String(out || ''), code: typeof err.code === 'number' ? err.code : 1, killed: false } : { out, code: 0, killed: false })));

async function world(over = {}) {
  const r = await repos();
  const ledger = createLedger(path.join(r.root, 'tasks'));
  const receiptsFile = path.join(r.root, 'guardrails', 'receipts.jsonl');
  const rc = createReceiptChain({ file: receiptsFile }); await rc.load([]);
  ledger.subscribe((t, w) => rc.record(t, w));
  const w = { prs: {}, runs: [{ databaseId: 91, status: 'completed', conclusion: 'success' }], jobs: [{ name: 'test', conclusion: 'success' }, { name: 'gate', conclusion: 'success' }],
    calls: [], events: [], tells: [], exits: [], closed: 0, reopened: 0, busy: [], integrity: 'current', start: { ok: true, detail: 'start check ok' }, keepAlive: true,
    mode: 'on', ...over };
  const filed = async ({ mode = 'on', number = 7, sha = r.sha, agent = 'builder' } = {}) => {
    const task = await ledger.create({ title: 'land it', requester: 'helper', owner: agent });
    await ledger.update(task.id, { op: 'start', actor: agent });
    const head = 'a'.repeat(39) + String(number % 10);
    w.prs[number] = { state: 'MERGED', mergeCommit: { oid: sha }, baseRefName: 'main', headRefOid: head };
    const ref = { kind: 'pr', repo: 'acme/board', number, head };
    const u = await ledger.update(task.id, { op: 'gate_request', actor: 'board', gate: { cls: 'merge', label: 'merge', command: `gh pr merge ${number} --squash`, agent, ref, followUps: { profile: PROFILE, mode } } }, { gateSystem: true });
    const gid = u.task.gates.at(-1).id;
    await ledger.update(task.id, { op: 'gate_decide', actor: OWNER.id, gate: gid, decision: 'approve' }, { decider: true });
    await ledger.update(task.id, { op: 'gate_event', actor: 'board', gate: gid, event: 'executed' }, { gateSystem: true });
    return { task: task.id, gid, gate: async () => (await ledger.get(task.id)).gates.find((x) => x.id === gid) };
  };
  const run = async (cmd, args, opts) => {
    w.calls.push({ cmd, args });
    if (cmd === 'gh') {
      if (args[0] === 'pr') return { out: JSON.stringify(w.prs[Number(args[2])] || {}), code: 0 };
      if (args[1] === 'list') return { out: JSON.stringify(w.runs), code: 0 };
      if (args[1] === 'view') return { out: JSON.stringify({ jobs: w.jobs }), code: 0 };
      return { out: '', code: 1 };
    }
    const a = args.filter((x) => !GIT_BARE.includes(x));
    if (a[0] === 'remote' && a[1] === 'get-url') return { out: 'https://github.com/acme/board.git\n', code: 0 };
    return realGit(args, opts.cwd);
  };
  const pointerFile = path.join(r.root, 'guardrails', 'landing-chain.json');
  const make = (extra = {}) => createLandingChain({ ledger, liveRoot: r.live, cfg: { get mode() { return w.mode; } }, ownerId: OWNER.id, label: LABEL,
    env: { XPC_SERVICE_NAME: LABEL }, run, log: () => {}, recordEvent: async (k, s) => { w.events.push(`${k}: ${s}`); },
    busyReasons: () => w.busy, liveSlug: () => 'acme/board', integrityNow: async () => w.integrity, keepAlive: async () => w.keepAlive,
    startCheck: async () => w.start,
    // the real receipt chain (verify, flagged, approvalLine, mode, file); `settled` can be made to report a held line
    receipts: { mode: rc.mode, file: receiptsFile, verify: (...a) => rc.verify(...a), flagged: () => rc.flagged(), approvalLine: (...a) => rc.approvalLine(...a),
      settled: () => (w.unwritten ? Promise.resolve({ unwritten: w.unwritten }) : rc.settled()) },
    ledgerIdle: () => ledger.idle(), outboxIdle: async () => {},
    closeServer: async () => { w.closed += 1; return { reopen: async () => { w.reopened += 1; } }; },
    exit: (code) => w.exits.push(code), pointerFile, tell: async (x) => { w.tells.push(x); },
    commit: r.sha, bootId: 'boot-old', modeCovered: () => true, ...extra });   // the tests stand where the digest PR will put the board
  return { r, ledger, rc, w, filed, make, pointerFile, receiptsFile };
}
const passes = async (chain, n) => { for (let i = 0; i < n; i++) await chain.pass(); };
const steps = (gate) => gate.followups.map((f) => `${f.step}:${f.ok ? 'ok' : 'stop'}${f.would ? ':would' : ''}${f.superseded ? `:superseded ${f.superseded}` : ''}`);

test('on: the switch reads on now; a row filed under on says "Approving this also"', () => {
  assert.equal(chainMode({ mode: 'on' }), 'on');
  assert.deepEqual(profileFor({ cls: 'merge', ref: { kind: 'pr', repo: 'acme/board', number: 7, head: 'a'.repeat(40) }, prBase: 'main', alone: true, liveSlug: 'acme/board', cfg: { mode: 'on' } }), { profile: PROFILE, mode: 'on' });
  assert.equal(slugOfUrl('git@github.com:acme/board.git'), 'acme/board');
  assert.equal(slugOfUrl('https://github.com/acme/board'), 'acme/board');
  assert.equal(slugOfUrl('/tmp/origin.git'), null);
  assert.ok(STATUS_ARGS.includes('--ignored=matching'));
  assert.ok(NEVER_SUPERSEDED.has('landing'));
});

test('the whole chain: CI, fetch + fast-forward, start check, restart (exit once), then the new process reads the version back', async () => {
  const s = await world();
  const L = await s.filed();
  const chain = s.make();
  await passes(chain, 6);
  let gate = await L.gate();
  assert.deepEqual(steps(gate), ['merged:ok', 'ci:ok', 'pull:ok', 'restart:ok']);
  assert.equal(g(s.r.live, ['rev-parse', 'HEAD']), s.r.sha, 'the live checkout is at the merge commit');
  assert.deepEqual(s.w.exits, [0], 'the board ended itself once');
  assert.equal(s.w.closed, 1);
  const p = JSON.parse(await readFile(s.pointerFile, 'utf8'));
  assert.deepEqual([p.task, p.gate, p.sha, p.bootId], [L.task, L.gid, s.r.sha, 'boot-old']);
  assert.ok((await readFile(s.receiptsFile, 'utf8')).includes('"event":"followup restart:ok"'), 'the restart receipt is in the chain file before the exit');
  // no fetch other than main, no hook, no stash; every git call bare
  const git = s.w.calls.filter((c) => c.cmd === 'git');
  assert.ok(git.every((c) => c.args.slice(0, GIT_BARE.length).join(' ') === GIT_BARE.join(' ')));
  const fetch = git.find((c) => c.args.includes('fetch'));
  assert.deepEqual(fetch.args.slice(GIT_BARE.length), ['fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main']);
  assert.ok(!git.some((c) => c.args.includes('stash') || c.args.includes('reset') || c.args.includes('pull')));
  // the new process: a new boot at the sha
  const next = s.make({ bootId: 'boot-new' });
  await next.pass();
  gate = await L.gate();
  assert.deepEqual(steps(gate), ['merged:ok', 'ci:ok', 'pull:ok', 'restart:ok', 'version:ok']);
  assert.equal(existsSync(s.pointerFile), false, 'the pointer is removed');
  assert.deepEqual(s.w.tells.map((x) => x.kind), ['done']);
  assert.match(s.w.tells[0].text, /landed and live at .{7}, bootId boot-new; no restart row needed/);
  assert.equal(s.w.tells[0].agent, 'builder');
});

test('a planted post-merge hook does not run on the fast-forward', async () => {
  const s = await world();
  const L = await s.filed();
  await mkdir(path.join(s.r.live, '.git', 'hooks'), { recursive: true });
  const mark = path.join(s.r.root, 'HOOK-RAN');
  await writeFile(path.join(s.r.live, '.git', 'hooks', 'post-merge'), `#!/bin/sh\ntouch "${mark}"\n`); await chmod(path.join(s.r.live, '.git', 'hooks', 'post-merge'), 0o755);
  await passes(s.make(), 3);
  assert.deepEqual(steps(await L.gate()), ['merged:ok', 'ci:ok', 'pull:ok']);
  assert.equal(existsSync(mark), false);
});

test('a row filed under observe takes readings only, even with the switch on; a flip away from on stops an on row', async () => {
  const s = await world();
  const L = await s.filed({ mode: 'observe' });
  await passes(s.make(), 6);
  assert.deepEqual(steps(await L.gate()), ['merged:ok:would', 'ci:ok:would', 'pull:ok:would', 'restart:ok:would']);
  assert.equal(g(s.r.live, ['rev-parse', 'HEAD']), s.r.base, 'nothing moved');
  assert.deepEqual(s.w.exits, []);

  const s2 = await world();
  const L2 = await s2.filed();
  const c2 = s2.make();
  await passes(c2, 2);
  s2.w.mode = 'observe';
  await passes(c2, 2);
  assert.deepEqual(steps(await L2.gate()), ['merged:ok', 'ci:ok', 'pull:stop']);
  assert.match((await L2.gate()).followups.at(-1).detail, /the switch reads observe now, not on/);
  assert.equal(g(s2.r.live, ['rev-parse', 'HEAD']), s2.r.base);
});

test('pull stops before anything moves: a dirty tracked source file, the registry, untracked or ignored code', async () => {
  for (const [what, act, re] of [
    ['dirty source', async (live) => writeFile(path.join(live, 'src', 'a.mjs'), 'export const a = 9;\n'), /src\/a\.mjs/],
    ['registry', async (live) => writeFile(path.join(live, 'overlay', 'config', 'jobs.mjs'), 'export const SETTINGS = { x: 1 };\n'), /overlay\/config\/jobs\.mjs/],
    ['untracked src', async (live) => writeFile(path.join(live, 'src', 'extra.mjs'), ''), /src\/extra\.mjs/],
    ['untracked overlay', async (live) => writeFile(path.join(live, 'overlay', 'config', 'local.json'), '{}'), /overlay\/config\/local\.json/],
    ['ignored under src', async (live) => { await mkdir(path.join(live, 'src', 'node_modules'), { recursive: true }); await writeFile(path.join(live, 'src', 'node_modules', 'x.js'), ''); }, /src\/node_modules/],
  ]) {
    const s = await world();
    const L = await s.filed();
    await act(s.r.live);
    await passes(s.make(), 4);
    const f = (await L.gate()).followups.at(-1);
    assert.equal(`${f.step}:${f.ok}`, 'pull:false', what); assert.match(f.detail, re, what);
    assert.ok(!s.w.calls.some((c) => c.args.includes('fetch')), `${what}: nothing fetched`);
    assert.equal(g(s.r.live, ['rev-parse', 'HEAD']), s.r.base, what);
    assert.equal(s.w.tells.at(-1).kind, 'stop'); assert.match(s.w.tells.at(-1).text, /Mission Control files the restart row/);
  }
  // an allowed file stays as it is and does not stop the pull
  const s = await world();
  const L = await s.filed();
  await writeFile(path.join(s.r.live, 'overlay', 'config', 'mesh.json'), '{"x":1}\n');
  await passes(s.make(), 3);
  assert.deepEqual(steps(await L.gate()), ['merged:ok', 'ci:ok', 'pull:ok']);
  assert.match((await L.gate()).followups.at(-1).detail, /1 allowed local change/);
  assert.equal(await readFile(path.join(s.r.live, 'overlay', 'config', 'mesh.json'), 'utf8'), '{"x":1}\n');
  assert.equal(readDirty(' M src/x.mjs\0!! .DS_Store\0!! src/.DS_Store\0').blocking.join(), 'src/x.mjs');
});

test('A6: a later commit with no chain on top stops with true words; a later owner-approved on landing supersedes quietly', async () => {
  const s = await world();
  const L = await s.filed();
  await s.r.land('src/b.mjs', 'export const b = 1;\n');            // a direct push / a program-go landing: no chain
  await passes(s.make(), 3);
  const f = (await L.gate()).followups.at(-1);
  assert.equal(`${f.step}:${f.ok}`, 'pull:false');
  assert.match(f.detail, /a later commit with no chain sits on top \(.{7}\); nothing will restart the board/);
  assert.doesNotMatch(f.detail, /carries it/);

  const s2 = await world();
  const L1 = await s2.filed({ number: 7 });
  const sha2 = await s2.r.land('src/c.mjs', 'export const c = 1;\n');
  const L2 = await s2.filed({ number: 8, sha: sha2, agent: 'other-builder' });
  const c2 = s2.make();
  await passes(c2, 3);
  assert.deepEqual(steps(await L1.gate()), ['merged:ok', 'ci:ok', `pull:ok:superseded ${L2.gid}`]);
  assert.deepEqual(s2.w.tells.map((x) => x.kind), ['superseded']);
  assert.ok(!s2.w.events.some((e) => e.startsWith('error')), 'no red line');
  assert.equal(g(s2.r.live, ['rev-parse', 'HEAD']), s2.r.base, 'the superseded chain moved nothing');
  // the next chain (the oldest open one) carries the landing
  await passes(c2, 4);
  assert.deepEqual(steps(await L2.gate()), ['merged:ok', 'ci:ok', 'pull:ok', 'restart:ok']);
  assert.equal(g(s2.r.live, ['rev-parse', 'HEAD']), sha2);
});

test('ci: a re-run in progress waits, a cancelled newest run stops', async () => {
  const s = await world({ runs: [{ databaseId: 92, status: 'in_progress', conclusion: '' }] });
  const L = await s.filed();
  const c = s.make();
  await passes(c, 3);
  assert.deepEqual(steps(await L.gate()), ['merged:ok']);
  s.w.runs = [{ databaseId: 92, status: 'completed', conclusion: 'cancelled' }];
  await passes(c, 1);
  assert.deepEqual(steps(await L.gate()), ['merged:ok', 'ci:stop']);
  assert.match((await L.gate()).followups.at(-1).detail, /run 92 was cancelled/);
});

test('restart: busy waits, then stops at 2 min; KeepAlive not true stops; nothing exits', async () => {
  const s = await world({ busy: ['1 delivery(ies) typing into a pane'] });
  const L = await s.filed();
  let t = Date.now();
  const c = s.make({ now: () => t });
  await passes(c, 4);
  assert.deepEqual(steps(await L.gate()), ['merged:ok', 'ci:ok', 'pull:ok'], 'busy: nothing recorded yet');
  t += BUSY_WAIT_MS + 1000;
  await passes(c, 1);
  assert.deepEqual(steps(await L.gate()), ['merged:ok', 'ci:ok', 'pull:ok', 'restart:stop']);
  assert.match((await L.gate()).followups.at(-1).detail, /still busy after 2 min: 1 delivery\(ies\) typing into a pane/);
  assert.deepEqual(s.w.exits, []);

  const s2 = await world({ keepAlive: false });
  const L2 = await s2.filed();
  await passes(s2.make(), 4);
  assert.match((await L2.gate()).followups.at(-1).detail, /KeepAlive is not true/);
  assert.deepEqual(s2.w.exits, []);
});

test('A1 and A4: HEAD moved or a file dirtied after the pull, the gate files not current, or the new code not loading: no exit', async () => {
  for (const [what, act, re] of [
    ['HEAD moved', async (s) => { g(s.r.live, ['checkout', '-q', '--detach']); g(s.r.live, ['commit', '-q', '--allow-empty', '-m', 'x']); g(s.r.live, ['checkout', '-q', '-B', 'main']); }, /HEAD is .{7}, not/],
    ['dirtied', async (s) => writeFile(path.join(s.r.live, 'src', 'a.mjs'), 'export const a = 7;\n'), /src\/a\.mjs \(looked again/],
    ['integrity', async (s) => { s.w.integrity = 'behind'; }, /gate files read behind, not current/],
    ['start check', async (s) => { s.w.start = { ok: false, detail: 'src/x.mjs did not load: boom' }; }, /the new code did not load here: src\/x\.mjs did not load: boom/],
  ]) {
    const s = await world();
    const L = await s.filed();
    const c = s.make();
    await passes(c, 3);
    assert.deepEqual(steps(await L.gate()), ['merged:ok', 'ci:ok', 'pull:ok'], what);
    await act(s);
    await passes(c, 1);
    const f = (await L.gate()).followups.at(-1);
    assert.equal(`${f.step}:${f.ok}`, 'restart:false', what); assert.match(f.detail, re, what);
    assert.deepEqual(s.w.exits, [], what); assert.equal(s.w.closed, 0, what);
    assert.equal(existsSync(s.pointerFile), false, what);
  }
});

test('A2: a receipt line not on disk after the restart receipt: not restarted, the server reopened, the pointer removed', async () => {
  const s = await world();
  const L = await s.filed();
  const c = s.make();
  await passes(c, 3);
  s.w.unwritten = 1;
  await passes(c, 1);
  assert.deepEqual(steps(await L.gate()), ['merged:ok', 'ci:ok', 'pull:ok', 'restart:ok', 'version:stop']);
  assert.match((await L.gate()).followups.at(-1).detail, /not restarted: 1 receipt line\(s\) are not on disk; the old board keeps running/);
  assert.deepEqual(s.w.exits, []);
  assert.equal(existsSync(s.pointerFile), false);
});

test('condition 6: a planted or unbacked pointer is never obeyed; it is removed and told', async () => {
  for (const [what, pointer] of [
    ['no gate', (L, s) => ({ task: L.task, gate: 'g9', sha: s.r.sha, bootId: 'x', at: new Date().toISOString() })],
    ['receipts short', (L, s) => ({ task: L.task, gate: L.gid, sha: s.r.sha, bootId: 'x', at: new Date().toISOString() })],
    ['old', (L, s) => ({ task: L.task, gate: L.gid, sha: s.r.sha, bootId: 'x', at: '2020-01-01T00:00:00Z' })],
    ['not json', () => null],
  ]) {
    const s = await world();
    const L = await s.filed();
    await mkdir(path.dirname(s.pointerFile), { recursive: true });
    await writeFile(s.pointerFile, pointer(L, s) ? JSON.stringify(pointer(L, s)) : '{nope');
    await s.make({ bootId: 'boot-new' }).pass();
    assert.equal(existsSync(s.pointerFile), false, what);
    assert.ok(s.w.events.some((e) => /a landing pointer the ledger does not back/.test(e)), what);
    assert.equal(s.w.tells.at(-1).kind, 'stop', what);
    assert.equal((await L.gate()).followups?.length || 0, 0, `${what}: nothing recorded on the gate, nothing run`);
    assert.ok(!s.w.calls.some((c) => c.args.includes('fetch') || c.args.includes('merge')), what);
  }
  assert.match(pointerProblem({ task: 1, gate: 'g1', sha: 'z', at: new Date().toISOString() }, { tasks: [], ownerId: OWNER.id }), /names no task, gate or sha/);
});

test('A5 and the version step: another commit, the same boot, or files changed during the restart stop at version', async () => {
  for (const [what, extra, act, re] of [
    ['commit', { commit: 'f'.repeat(40) }, null, /this process runs fffffff, not/],
    ['boot', { bootId: 'boot-old' }, null, /the boot id did not change/],
    ['tree', {}, async (s) => writeFile(path.join(s.r.live, 'src', 'late.mjs'), ''), /files changed during the restart: src\/late\.mjs/],
  ]) {
    const s = await world();
    const L = await s.filed();
    await passes(s.make(), 4);
    assert.deepEqual(s.w.exits, [0], what);
    if (act) await act(s);
    await s.make({ bootId: 'boot-new', ...extra }).pass();
    const f = (await L.gate()).followups.at(-1);
    assert.equal(`${f.step}:${f.ok}`, 'version:false', what); assert.match(f.detail, re, what);
    assert.equal(existsSync(s.pointerFile), false, what);
  }
});

test('A7: the exit is reachable only from the restart step; the server calls the chain only through pass()', async () => {
  const src = await readFile(path.join(HERE, '..', 'src', 'landing-chain.mjs'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  assert.equal((code.match(/\bexit\(/g) || []).length, 1, 'one call of the injected exit');
  assert.doesNotMatch(code, /process\.exit/);
  const restart = code.slice(code.indexOf('async function restartOn'), code.indexOf('// ── version'));
  assert.match(restart, /exit\(0\)/, 'and it sits in restartOn');
  const server = await readFile(path.join(HERE, '..', 'server.mjs'), 'utf8');
  const uses = [...server.matchAll(/landingChain\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(uses)], ['pass']);
});

test('the start check script: loads what server.mjs imports, fails on a syntax error or a module that throws', async () => {
  const mk = async (serverText, files = {}) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'start check '));
    await mkdir(path.join(dir, 'scripts')); await mkdir(path.join(dir, 'src'));
    await copyFile(path.join(HERE, '..', 'scripts', 'start-check.mjs'), path.join(dir, 'scripts', 'start-check.mjs'));
    await writeFile(path.join(dir, 'server.mjs'), serverText);
    for (const [f, t] of Object.entries(files)) await writeFile(path.join(dir, f), t);
    return spawnSync(process.execPath, [path.join(dir, 'scripts', 'start-check.mjs')], { encoding: 'utf8', timeout: 10000 });
  };
  const good = await mk("import { a } from './src/a.mjs';\nimport b from './src/b.mjs';\nconsole.log(a, b);\n", { 'src/a.mjs': 'export const a = 1;\n', 'src/b.mjs': 'export default 2;\n' });
  assert.equal(good.status, 0, good.stderr); assert.match(good.stdout, /2 modules load/);
  const throws = await mk("import { a } from './src/a.mjs';\n", { 'src/a.mjs': "throw new Error('boom');\n" });
  assert.equal(throws.status, 1); assert.match(throws.stderr, /\.\/src\/a\.mjs did not load: boom/);
  const syntax = await mk('import { a } from ./src/a.mjs;\n', {});
  assert.equal(syntax.status, 1); assert.match(syntax.stderr, /does not parse/);
});

// ── review items P1 to P8 ──
const tamper = async (s, L, fn) => {
  const file = path.join(s.r.root, 'tasks', `${L.task}.json`);
  const t = JSON.parse(await readFile(file, 'utf8'));
  fn(t.gates.find((x) => x.id === L.gid));
  await writeFile(file, JSON.stringify(t, null, 2));
  const l = createLedger(path.join(s.r.root, 'tasks'));      // a board that reads the task file as it now is
  l.subscribe((task, w) => s.rc.record(task, w));            // with the same receipt chain, as the board's ledger
  return l;
};

test('P1: a gate record changed outside a decision stops before anything moves (pull), and in the new process (version)', async () => {
  const s = await world();
  const L = await s.filed();
  await passes(s.make(), 2);                                  // merged, ci
  const ledger2 = await tamper(s, L, (g) => { g.decided_at = '2026-01-01T00:00:00.000Z'; });
  await passes(s.make({ ledger: ledger2 }), 1);
  const f = (await ledger2.get(L.task)).gates.find((x) => x.id === L.gid).followups.at(-1);
  assert.equal(`${f.step}:${f.ok}`, 'pull:false');
  assert.match(f.detail, /the gate record is not what the receipt chain recorded/);
  assert.ok(!s.w.calls.some((c) => c.args.includes('fetch')), 'nothing fetched');
  assert.equal(g(s.r.live, ['rev-parse', 'HEAD']), s.r.base);

  // in the new process: the pointer is backed by the ledger, the receipt chain is not
  const s2 = await world();
  const L2 = await s2.filed();
  await passes(s2.make(), 4);
  assert.deepEqual(s2.w.exits, [0]);
  const l3 = await tamper(s2, L2, (g) => { g.decided_at = '2026-01-01T00:00:00.000Z'; });
  await s2.make({ ledger: l3, bootId: 'boot-new' }).pass();
  const v = (await l3.get(L2.task)).gates.find((x) => x.id === L2.gid).followups.at(-1);
  assert.equal(`${v.step}:${v.ok}`, 'version:false'); assert.match(v.detail, /not what the receipt chain recorded/);
});

test('P1: receiptBacking wants a verified record, no flag, and an approval line from a decision', async () => {
  const task = { id: 4, gates: [{ id: 'g1' }] }; const gate = task.gates[0];
  const rc = (o = {}) => ({ mode: 'on', verify: async () => ({ problems: o.problems || [] }), flagged: () => o.flagged || [], approvalLine: () => (o.line === undefined ? { seq: 3, event: 'approved' } : o.line) });
  assert.equal((await receiptBacking(rc(), task, gate)).ok, true);
  assert.match((await receiptBacking(rc({ line: { seq: 3, event: 'auto-approved' } }), task, gate)).why, /auto-approved, not a decision/);
  assert.match((await receiptBacking(rc({ line: null }), task, gate)).why, /no approval line/);
  assert.match((await receiptBacking(rc({ flagged: [{ task: 4, gate: 'g1' }] }), task, gate)).why, /flagged/);
  assert.match((await receiptBacking(rc({ problems: [{ task: 4, gate: 'g1', why: 'differs' }] }), task, gate)).why, /differs/);
  assert.match((await receiptBacking(rc({ problems: [{ why: 'truncated' }] }), task, gate)).why, /truncated/, 'a file-level problem counts');
  assert.equal((await receiptBacking(rc({ problems: [{ task: 4, gate: 'g2', why: 'other gate' }] }), task, gate)).ok, true);
  assert.match((await receiptBacking({ ...rc(), mode: 'observe' }, task, gate)).why, /observe, not on/);
  assert.match((await receiptBacking(null, task, gate)).why, /not available/);
});

test('P2: busy again after the server closed: not restarted, the server listens again, no exit', async () => {
  const s = await world();
  const L = await s.filed();
  const c = s.make({ settleMs: 300, sleep: async () => {}, busyReasons: () => (s.w.closed ? ['1 delivery(ies) typing into a pane'] : []) });
  await passes(c, 4);
  const f = (await L.gate()).followups.at(-1);
  assert.equal(`${f.step}:${f.ok}`, 'version:false');
  assert.match(f.detail, /not restarted: busy again after the close: 1 delivery/);
  assert.deepEqual(s.w.exits, []); assert.equal(s.w.reopened, 1); assert.equal(existsSync(s.pointerFile), false);
});

test('P3: an on row not finished within 2 h gets one stop at its next step; a reading row does not', async () => {
  const s = await world();
  const L = await s.filed();
  const R = await s.filed({ mode: 'observe', number: 8 });
  const later = Date.now() + 3 * 3600e3;
  const c = s.make({ now: () => later });
  await passes(c, 2);
  const f = (await L.gate()).followups;
  assert.equal(f.length, 1); assert.equal(`${f[0].step}:${f[0].ok}`, 'merged:false');
  assert.match(f[0].detail, /not finished within 2 h/);
  assert.equal(((await R.gate()).followups || []).length, 0, 'a reading row ages out quietly');
  assert.equal(s.w.tells.filter((x) => x.kind === 'stop').length, 1, 'told once');
  assert.equal(agedOnChains(await s.ledger.list(), { now: later }).length, 0);
});

test('P4: a board that cannot listen again says so, tries every poll, and says when it listens', async () => {
  const s = await world();
  const L = await s.filed();
  let fail = true;
  // something fails AFTER the server closed (busy again), and the listen fails too
  const c = s.make({ settleMs: 200, sleep: async () => {}, busyReasons: () => (s.w.closed ? ['a gate check in flight'] : []),
    closeServer: async () => { s.w.closed += 1; return { reopen: async () => { s.w.reopened += 1; if (fail) throw new Error('EADDRINUSE'); } }; } });
  await passes(c, 4);
  assert.match((await L.gate()).followups.at(-1).detail, /BUT IS NOT LISTENING/);
  assert.equal(s.w.reopened, 3, 'three tries');
  assert.deepEqual(s.w.tells.map((x) => x.kind), ['deaf', 'stop']);
  await passes(c, 1);
  assert.equal(s.w.reopened, 4, 'tried again on the next poll');
  assert.equal(s.w.tells.filter((x) => x.kind === 'deaf').length, 1, 'one notice per 10 min');
  fail = false;
  await passes(c, 1);
  assert.ok(s.w.events.some((e) => /the board listens again/.test(e)));
  assert.deepEqual(s.w.exits, []);
});

test('inert until the digest covers the mode: by default every on row stops at pull and nothing moves', async () => {
  const s = await world();
  const L = await s.filed();
  await passes(s.make({ modeCovered: undefined }), 4);
  const f = (await L.gate()).followups;
  assert.deepEqual(f.map((x) => `${x.step}:${x.ok}`), ['merged:true', 'ci:true', 'pull:false']);
  assert.match(f.at(-1).detail, /does not cover this row's mode yet/);
  assert.ok(!s.w.calls.some((c) => c.args.includes('fetch') || c.args.includes('merge')), 'nothing fetched or merged');
  assert.equal(g(s.r.live, ['rev-parse', 'HEAD']), s.r.base);
  assert.deepEqual(s.w.exits, []);
  // the digest PR: the board covers a row only when it was filed with digestV 2 (one line in server.mjs)
  const server = await readFile(path.join(HERE, '..', 'server.mjs'), 'utf8');
  assert.deepEqual(server.match(/modeCovered: .*$/gm), ['modeCovered: (task, g) => g.digestV === 2,']);
});

// ── the digest change (D1) ──
test('digest: a gate filed with a profile carries digestV 2 and its mode is in the digest; every older digest is unchanged', async () => {
  const { gateDigest } = await import('../src/receipt-chain.mjs');
  const { addGate } = await import('../src/gate-ledger.mjs');
  const old = { id: 'g1', cls: 'merge', cmdHash: 'h', agent: 'a', requested_at: '2026-01-01T00:00:00.000Z', status: 'executed', decision: 'approve', decided_by: 'owner', decided_at: '2026-01-01T00:01:00.000Z', via: 'board', recorded_by: null, expires_at: null, executed_at: '2026-01-01T00:02:00.000Z' };
  // pinned from the code before this PR (no marker: the same bytes as before)
  assert.equal(gateDigest(3, old), gateDigest(3, { ...old, followUps: { profile: PROFILE, mode: 'on' } }), 'a profile alone (an older gate) changes nothing');
  const t = { id: 3, gates: [] };
  const g = addGate(t, { cls: 'merge', label: 'merge', command: 'gh pr merge 7', followUps: { profile: PROFILE, mode: 'on' }, digestV: 9 }, '2026-01-01T00:00:00.000Z');
  assert.equal(g.digestV, 2, 'set by the ledger with the profile; a caller-sent value is not taken');
  assert.equal(addGate(t, { cls: 'merge', command: 'x', digestV: 2 }, '2026-01-01T00:00:00.000Z').digestV, undefined, 'no profile, no marker');
  const d = gateDigest(3, g);
  assert.notEqual(gateDigest(3, { ...g, followUps: { ...g.followUps, mode: 'observe' } }), d, 'the mode is covered');
  assert.notEqual(gateDigest(3, { ...g, digestV: undefined }), d, 'dropping the marker changes it');
});

test('D1: an edited mode or marker, then an ordinary write, is flagged (never absorbed); the runner stops; the ledger refuses the change', async () => {
  // the runner world with REAL coverage: modeCovered = digestV 2, as the board passes it
  const s = await world();
  const L = await s.filed();
  assert.equal((await L.gate()).digestV, 2);
  await passes(s.make({ modeCovered: (t, x) => x.digestV === 2 }), 2);                   // merged, ci
  // the task file edited by hand (the marker dropped), loaded by a "restarted" board, then an ordinary comment
  const ledger2 = await tamper(s, L, (x) => { delete x.digestV; });
  await ledger2.update(L.task, { op: 'comment', actor: 'builder', text: 'an ordinary write' });
  assert.ok(s.rc.flagged().some((x) => x.task === L.task && x.gate === L.gid), 'flagged, not taken in');
  assert.ok((await s.rc.verify(await ledger2.list())).problems.some((p) => p.gate === L.gid));
  await passes(s.make({ ledger: ledger2, modeCovered: () => true }), 1);
  const f = (await ledger2.get(L.task)).gates.find((x) => x.id === L.gid).followups.at(-1);
  assert.equal(`${f.step}:${f.ok}`, 'pull:false'); assert.match(f.detail, /not what the receipt chain recorded/);
  assert.equal(g(s.r.live, ['rev-parse', 'HEAD']), s.r.base);

  // a mode rewritten in place (marker kept) is flagged the same way
  const s2 = await world();
  const L2 = await s2.filed();
  const l3 = await tamper(s2, L2, (x) => { x.followUps = { ...x.followUps, mode: 'observe' }; });
  await l3.update(L2.task, { op: 'comment', actor: 'builder', text: 'x' });
  assert.ok(s2.rc.flagged().some((x) => x.task === L2.task && x.gate === L2.gid));

  // a marker (and an on profile) planted on a gate the chain knew without them is flagged too
  const s3 = await world();
  const t3 = await s3.ledger.create({ title: 'plain merge', requester: 'helper', owner: 'builder' });
  const u3 = await s3.ledger.update(t3.id, { op: 'gate_request', actor: 'board', gate: { cls: 'merge', label: 'merge', command: 'gh pr merge 9 --squash', agent: 'builder' } }, { gateSystem: true });
  const gid3 = u3.task.gates.at(-1).id;
  assert.equal(u3.task.gates.at(-1).digestV, undefined);
  const file3 = path.join(s3.r.root, 'tasks', `${t3.id}.json`);
  const raw3 = JSON.parse(await readFile(file3, 'utf8'));
  Object.assign(raw3.gates.find((x) => x.id === gid3), { digestV: 2, followUps: { profile: PROFILE, mode: 'on' } });
  await writeFile(file3, JSON.stringify(raw3, null, 2));
  const l4 = createLedger(path.join(s3.r.root, 'tasks'));
  l4.subscribe((task, w) => s3.rc.record(task, w));
  await l4.update(t3.id, { op: 'comment', actor: 'builder', text: 'x' });
  assert.ok(s3.rc.flagged().some((x) => x.task === t3.id && x.gate === gid3), 'planted marker flagged');

  // the ledger refuses any write whose result changes a gate's profile, mode or marker (no op does today; the guard
  // stands for the next one): read in the source, and an ordinary op on a covered gate passes
  const src = await readFile(path.join(HERE, '..', 'src', 'tasks.mjs'), 'utf8');
  assert.match(src, /its follow-up profile and mode are fixed at filing/);
  const { applyPatch } = await import('../src/tasks.mjs');
  const t = await s.ledger.get(L.task);
  assert.doesNotThrow(() => applyPatch(t, { op: 'comment', actor: 'builder', text: 'ok' }, {}));
});

test('P5: no exit function = a stop before the server is touched', async () => {
  const s = await world();
  const L = await s.filed();
  await passes(s.make({ exit: null }), 4);
  const f = (await L.gate()).followups.at(-1);
  assert.equal(`${f.step}:${f.ok}`, 'restart:false'); assert.match(f.detail, /without a way to end itself/);
  assert.equal(s.w.closed, 0); assert.equal(existsSync(s.pointerFile), false);
});

test('P6 and P7: a superseded step reads superseded in the receipt; a refused fast-forward says what the checkout is', async () => {
  const s = await world();
  const L = await s.filed();
  g(s.r.live, ['commit', '-q', '--allow-empty', '-m', 'a local commit']);   // not a fast-forward any more
  const local = g(s.r.live, ['rev-parse', 'HEAD']);
  await passes(s.make(), 3);
  const f = (await L.gate()).followups.at(-1);
  assert.equal(`${f.step}:${f.ok}`, 'pull:false');
  assert.match(f.detail, new RegExp(`the checkout is unchanged \\(HEAD ${local.slice(0, 7)}\\)`));

  const s2 = await world();
  const L1 = await s2.filed({ number: 7 });
  const sha2 = await s2.r.land('src/c.mjs', 'export const c = 1;\n');
  await s2.filed({ number: 8, sha: sha2 });
  await passes(s2.make(), 3);
  assert.equal((await L1.gate()).followup_step, 'pull:superseded');
  assert.ok((await readFile(s2.receiptsFile, 'utf8')).includes('"event":"followup pull:superseded"'));
});

test('P8: the start check leaves a copy of this checkout unchanged; a hang and a missing script both stop', async () => {
  const repo = path.resolve(HERE, '..');
  const copy = await mkdtemp(path.join(os.tmpdir(), 'start check copy '));
  execFileSync('git', ['checkout-index', '-a', `--prefix=${copy}/`], { cwd: repo, env: GENV });
  // A public checkout tracks no overlay; every install has one from `install.sh init`, which seeds the mesh directory
  // (the one file the config module writes when it is missing). Seed it the same way so the copy is an install's.
  if (!existsSync(path.join(copy, 'overlay', 'config', 'agents.json'))) {
    await mkdir(path.join(copy, 'overlay', 'config'), { recursive: true });
    await copyFile(path.join(copy, 'examples', 'config', 'agents.json'), path.join(copy, 'overlay', 'config', 'agents.json'));
  }
  const listing = async (dir) => {
    const out = [];
    const walk = async (d) => { for (const e of await readdir(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) await walk(p); else { const st = await stat(p); out.push(`${path.relative(dir, p)} ${st.size} ${st.mtimeMs}`); } } };
    await walk(dir); return out.sort().join('\n');
  };
  const before = await listing(copy);
  const r = await runStartCheck(copy, { limitMs: 20000 });
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /start check ok: server\.mjs parses, \d+ modules load/);
  assert.equal(await listing(copy), before, 'nothing written in the checkout');

  const hang = await mkdtemp(path.join(os.tmpdir(), 'start check hang '));
  await mkdir(path.join(hang, 'scripts')); await mkdir(path.join(hang, 'src'));
  await copyFile(path.join(repo, 'scripts', 'start-check.mjs'), path.join(hang, 'scripts', 'start-check.mjs'));
  await writeFile(path.join(hang, 'server.mjs'), "import './src/slow.mjs';\n");
  await writeFile(path.join(hang, 'src', 'slow.mjs'), 'setInterval(() => {}, 1000);\nawait new Promise((r) => setTimeout(r, 60000));\n');
  const h = await runStartCheck(hang, { limitMs: 1500 });
  assert.equal(h.ok, false); assert.match(h.detail, /no answer in 2 s/);

  const none = await mkdtemp(path.join(os.tmpdir(), 'start check none '));
  await writeFile(path.join(none, 'server.mjs'), '');
  const n = await runStartCheck(none, { limitMs: 5000 });
  assert.equal(n.ok, false);
});
