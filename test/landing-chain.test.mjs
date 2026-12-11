import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { profileFor, chainMode, LANDING_FOLLOW_UPS, ROW_TEXT, readDirty, bareEnv, gitArgs, GIT_BARE, createLandingChain, openChains, decisionOf, PROFILE, settleWithin, BUSY_WAIT_MS, DRAIN_WAIT_MS } from '../src/landing-chain.mjs';
import { LANDING_STEPS, addGate, gateEvent, auditRows, pendingGates } from '../src/gate-ledger.mjs';
import { gateDigest, eventOf } from '../src/receipt-chain.mjs';
import { createGateService } from '../src/gate-service.mjs';
import { createLedger } from '../src/tasks.mjs';
import { DEFAULT_POLICY, CHECKS } from '../src/gates.mjs';
import { landingWindow, computeReading, readingText } from '../src/operating-reading.mjs';
import { OWNER } from '../src/config.mjs';

// #962 (slice A of #961), PR 1: the landing profile at filing and the observe readings. Neutral fixtures: the board's
// repository is acme/board, its label com.example.board. Nothing here fetches, pulls or restarts.
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const MERGE = 'b2c3d4e5f60718293a4b5c6d7e8f9012345678a1';
const REF = { kind: 'pr', repo: 'acme/board', number: 7, head: HEAD };
const CFG = { mode: 'observe' };
const ok = (x = {}) => profileFor({ cls: 'merge', ref: REF, prBase: 'main', alone: true, liveSlug: 'acme/board', cfg: CFG, ...x });

test('the profile: only a bound, lone merge of a PR into the live checkout\'s repository and default branch, filed for the owner', () => {
  assert.deepEqual(ok(), { profile: PROFILE, mode: 'observe' });
  assert.equal(ok({ auto: true }), null, 'condition 1: a row auto-approved under a program go never carries one');
  assert.equal(ok({ prBase: 'release/1.4' }), null, 'condition 3: base not main');
  assert.equal(ok({ cfg: { mode: 'observe', branch: 'trunk' }, prBase: 'trunk' })?.profile, PROFILE, 'the branch is a setting');
  assert.equal(ok({ liveSlug: 'acme/other' }), null, 'another repository');
  assert.equal(ok({ liveSlug: null }), null, 'the live origin unread');
  assert.equal(ok({ ref: { ...REF, pinnedOnly: true } }), null, 'a head the board did not read');
  assert.equal(ok({ ref: { ...REF, head: '' } }), null);
  assert.equal(ok({ ref: { kind: 'push', name: 'main', head: HEAD } }), null);
  assert.equal(ok({ alone: false }), null, 'something else runs in the same text');
  assert.equal(ok({ cls: 'push' }), null);
  assert.equal(ok({ cfg: { mode: 'off' } }), null);
  assert.equal(ok({ cfg: undefined }), null, 'absent = off');
  assert.equal(ok({ liveSlug: 'ACME/Board' })?.profile, PROFILE, 'repository names compare without case');
  // PR 2 (the runner): `on` reads as on, and a row filed then says "approving this also" (test/landing-chain-runner)
  assert.equal(chainMode({ mode: 'on' }), 'on');
  assert.deepEqual(ok({ cfg: { mode: 'on' } }), { profile: PROFILE, mode: 'on' });
});

test('one fixed list of steps, in two files; the page says the same words as the module', () => {
  assert.deepEqual([...LANDING_STEPS], [...LANDING_FOLLOW_UPS]);
  assert.ok(Object.isFrozen(LANDING_FOLLOW_UPS) && Object.isFrozen(LANDING_STEPS));
  const require = createRequire(import.meta.url);
  const BoardDecide = require('../public/decide.js');
  assert.deepEqual({ ...BoardDecide.FOLLOW_UP_TEXT }, { ...ROW_TEXT });
  assert.match(BoardDecide.followUpsHtml({ profile: PROFILE, mode: 'observe' }), /run none of it/);
  assert.match(BoardDecide.followUpsHtml({ profile: PROFILE, mode: 'on' }), /Approving this also/);
  assert.equal(BoardDecide.followUpsHtml({ profile: 'deploy-everything', mode: 'on' }), '');
  assert.equal(BoardDecide.followUpsHtml(null), '');
});

const iso = '2026-01-05T10:00:00.000Z';
function released(extra = {}) {
  const t = { id: 3, gates: [] };
  const g = addGate(t, { cls: 'merge', label: 'merge', command: 'gh pr merge 7', ref: REF, followUps: { profile: PROFILE, mode: 'observe' }, ...extra }, iso);
  Object.assign(g, { status: 'executed', decision: 'approve', decided_by: OWNER.id, decided_at: iso, via: 'board', executed_at: iso });
  return { t, g };
}

test('the ledger keeps only the fixed profile and takes the steps in order, once, and nothing after a stop', () => {
  const t = { id: 1, gates: [] };
  assert.equal(addGate(t, { cls: 'merge', followUps: { profile: 'anything', mode: 'on' } }, iso).followUps, undefined);
  assert.equal(addGate(t, { cls: 'merge', followUps: { profile: PROFILE, mode: 'later' } }, iso).followUps, undefined);
  assert.deepEqual(addGate(t, { cls: 'merge', followUps: { profile: PROFILE, mode: 'on', extra: 'rm -rf' } }, iso).followUps, { profile: PROFILE, mode: 'on' });
  assert.deepEqual(pendingGates(t)[2].followUps, { profile: PROFILE, mode: 'on' });

  const { t: t2, g } = released();
  assert.throws(() => gateEvent(t2, { gate: g.id, event: 'followup', followup: { step: 'ci', ok: true } }, iso), /next follow-up step is merged/);
  gateEvent(t2, { gate: g.id, event: 'followup', followup: { step: 'merged', ok: true, would: true, detail: 'x', sha: MERGE } }, iso);
  assert.equal(g.followups[0].sha, MERGE); assert.equal(g.followup_step, 'would merged:ok');
  gateEvent(t2, { gate: g.id, event: 'followup', followup: { step: 'ci', ok: false, would: true, detail: 'test failure' } }, iso);
  assert.throws(() => gateEvent(t2, { gate: g.id, event: 'followup', followup: { step: 'pull', ok: true } }, iso), /stopped at ci/);
  assert.equal(g.status, 'executed', 'a follow-up never changes the status');
  assert.ok(auditRows({ ...t2 }).some((r) => r.event === 'landing reading ci: stopped'));

  const plain = { id: 2, gates: [] };
  const pg = addGate(plain, { cls: 'merge' }, iso); pg.status = 'executed';
  assert.throws(() => gateEvent(plain, { gate: pg.id, event: 'followup', followup: { step: 'merged', ok: true } }, iso), /no follow-up profile/);
  const { t: t3, g: g3 } = released(); g3.status = 'approved';
  assert.throws(() => gateEvent(t3, { gate: g3.id, event: 'followup', followup: { step: 'merged', ok: true } }, iso), /is approved/);
});

test('receipt chain: an older gate\'s digest is unchanged; a follow-up is its own line and never an approval', () => {
  const FIELDS = ['id', 'cls', 'cmdHash', 'agent', 'requested_at', 'status', 'decision', 'decided_by', 'decided_at', 'via', 'recorded_by', 'expires_at', 'executed_at'];
  const { g } = released();
  const before = createHash('sha256').update(JSON.stringify([3, ...FIELDS.map((k) => g[k] ?? null)])).digest('hex');
  assert.equal(gateDigest(3, { ...g, digestV: undefined }), before, 'a gate without the marker: the digest of 1.3');
  // the digest PR: a gate filed with a profile carries digestV 2, and its profile and mode join the digest
  assert.equal(g.digestV, 2);
  assert.equal(gateDigest(3, g), createHash('sha256').update(JSON.stringify([3, ...FIELDS.map((k) => g[k] ?? null), 'v2', PROFILE, 'observe'])).digest('hex'));
  const d0 = gateDigest(3, g);
  g.followup_step = 'would merged:ok';
  assert.notEqual(gateDigest(3, g), d0);
  assert.equal(eventOf(g, 'executed'), 'followup would merged:ok');
  assert.equal(eventOf({ ...g, followup_step: undefined }, 'approved'), 'released');
});

test('condition 1 in the readings: whose decision the row carries', () => {
  assert.equal(decisionOf({ via: 'standing', go: 'go1', decision: 'approve', decided_by: OWNER.id }, OWNER.id).owner, false);
  assert.equal(decisionOf({ via: 'board', decision: 'approve', decided_by: OWNER.id }, OWNER.id).owner, true);
  assert.equal(decisionOf({ via: 'board', decision: 'approve', decided_by: 'helper' }, OWNER.id).owner, false);
  // MC's read of PR 1: a pane answer recorded by someone else (paneAnswers 'direct') carries the owner's name, no click
  const recorded = decisionOf({ via: 'pane', decision: 'approve', decided_by: OWNER.id, recorded_by: 'coordinator' }, OWNER.id);
  assert.equal(recorded.owner, false); assert.match(recorded.why, /recorded by coordinator, not confirmed/);
  assert.equal(decisionOf({ via: 'pane', decision: 'approve', decided_by: OWNER.id, recorded_by: 'coordinator', proposal: { confirmed_at: '2026-01-05T10:00:00Z' } }, OWNER.id).owner, true);
  assert.equal(decisionOf({ via: 'cli', decision: 'approve', decided_by: OWNER.id }, OWNER.id).owner, false, 'typed in a terminal and decided directly: nobody knows who typed it');
  assert.equal(decisionOf({ via: 'board', decision: 'decline', decided_by: OWNER.id }, OWNER.id).owner, false);
});

test('a reading never stands in for a step: observe rows take readings only, on rows take steps only', () => {
  const { t, g } = released();
  assert.throws(() => gateEvent(t, { gate: g.id, event: 'followup', followup: { step: 'merged', ok: true, would: false } }, iso), /filed under observe: only readings/);
  assert.throws(() => gateEvent(t, { gate: g.id, event: 'followup', followup: { step: 'merged', ok: true } }, iso), /filed under observe/);
  const on = released({ followUps: { profile: PROFILE, mode: 'on' } });
  assert.throws(() => gateEvent(on.t, { gate: on.g.id, event: 'followup', followup: { step: 'merged', ok: true, would: true } }, iso), /filed under on: its follow-ups are steps/);
  gateEvent(on.t, { gate: on.g.id, event: 'followup', followup: { step: 'merged', ok: true, would: false } }, iso);
  assert.equal(on.g.followup_step, 'merged:ok');
});

test('condition 4: tracked changes outside the allowed files and untracked code are named; the overlay and state file are not', () => {
  const z = [' M overlay/config/agents.json', ' M overlay/config/mesh.json', ' M overlay/POLICY.md', ' M overlay/policy.json', ' M .claude/RESIDENT-STATE.md',
    ' M src/gates.mjs', '?? src/extra.mjs', '?? data/notes.md', '?? scripts/x.sh', '?? helper.mjs', 'R  src/new.mjs', 'src/old.mjs', '?? secrets.env.example copy',
    // MC's read of PR 1: the registry the restart would load blocks, and so does an untracked local settings file
    ' M overlay/config/jobs.mjs', '?? overlay/config/local.json', ' M overlay/config/models.json', ' M .claude/settings.local.json'].join('\0') + '\0';
  const d = readDirty(z);
  assert.deepEqual(d.blocking, ['src/gates.mjs', 'src/extra.mjs', 'scripts/x.sh', 'helper.mjs', 'src/new.mjs',
    'overlay/config/jobs.mjs', 'overlay/config/local.json', 'overlay/config/models.json', '.claude/settings.local.json']);
  assert.equal(d.allowed, 5);
  assert.deepEqual(readDirty(''), { blocking: [], allowed: 0 });
});

test('condition 5: git runs bare (no GIT_* in its environment; a planted hook does not run)', async () => {
  const env = bareEnv({ PATH: '/bin', GIT_DIR: '/elsewhere', git_work_tree: '/x', HOME: '/h' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
  assert.ok(GIT_BARE.includes('core.hooksPath=/dev/null') && GIT_BARE.includes('--no-optional-locks') && GIT_BARE.includes('core.fsmonitor=false'));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'landing hook '));
  const g = (args, opts = {}) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...bareEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }, ...opts });
  g(['init', '-q', '-b', 'main']); await writeFile(path.join(dir, 'a.txt'), '1'); g(['add', '.']); g(['commit', '-qm', 'one']);
  await mkdir(path.join(dir, '.git', 'hooks'), { recursive: true });
  const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
  const mark = path.join(dir, 'HOOK-RAN');
  await writeFile(hook, `#!/bin/sh\ntouch "${mark}"\n`); await chmod(hook, 0o755);
  execFileSync('git', gitArgs(['checkout', '-q', '-b', 'side']), { cwd: dir, env: bareEnv() });
  assert.equal(existsSync(mark), false, 'the chain\'s git arguments switch hooks off');
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir, env: bareEnv() });
  assert.equal(existsSync(mark), true, 'control: the same hook runs without them');
});

// ── the readings, against a real ledger with gh and git injected ──
async function world(over = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'landing-'));
  const ledger = createLedger(path.join(dir, 'tasks'));
  const task = await ledger.create({ title: 'land it', requester: 'helper', owner: 'builder' });
  await ledger.update(task.id, { op: 'start', actor: 'builder' });
  const t0 = Date.parse('2026-01-05T10:00:00Z');
  const w = { t: t0, pr: { state: 'MERGED', mergeCommit: { oid: MERGE }, baseRefName: 'main', headRefOid: HEAD }, runs: [{ databaseId: 91, status: 'completed', conclusion: 'success' }],
    jobs: [{ name: 'test', conclusion: 'success' }, { name: 'gate', conclusion: 'success' }], status: ' M overlay/config/mesh.json\0', branch: 'main', calls: [], events: [], ...over };
  const run = async (cmd, args, opts) => {
    w.calls.push({ cmd, args, cwd: opts.cwd });
    const a = args.filter((x) => !GIT_BARE.includes(x));
    if (cmd === 'gh' && args[0] === 'pr') return { out: JSON.stringify(w.pr), code: 0 };
    if (cmd === 'gh' && args[1] === 'list') return { out: JSON.stringify(w.runs), code: 0 };
    if (cmd === 'gh' && args[1] === 'view') return { out: JSON.stringify({ jobs: w.jobs }), code: 0 };
    if (cmd === 'git' && a[0] === 'rev-parse') return { out: `${'c'.repeat(40)}\n`, code: 0 };
    if (cmd === 'git' && a[0] === 'symbolic-ref') return { out: `${w.branch}\n`, code: 0 };
    if (cmd === 'git' && a[0] === 'status') return { out: w.status, code: 0 };
    return { out: '', code: 1 };
  };
  // the gate as the gate service files it and the board releases it
  const r = await ledger.update(task.id, { op: 'gate_request', actor: 'board', gate: { cls: 'merge', label: 'merge', command: 'gh pr merge 7 --squash', agent: 'builder', ref: REF, followUps: { profile: PROFILE, mode: 'observe' } } }, { gateSystem: true });
  const gid = r.task.gates.at(-1).id;
  await ledger.update(task.id, { op: 'gate_decide', actor: OWNER.id, gate: gid, decision: 'approve' }, { decider: true, now: t0 });
  await ledger.update(task.id, { op: 'gate_event', actor: 'board', gate: gid, event: 'executed' }, { gateSystem: true });
  const chain = createLandingChain({ ledger, liveRoot: '/work/board', cfg: CFG, ownerId: OWNER.id, label: 'com.example.board', env: { XPC_SERVICE_NAME: 'com.example.board' },
    run, now: () => w.t + 60e3, recordEvent: async (k, s) => { w.events.push(s); }, log: () => {} });
  const gate = async () => (await ledger.get(task.id)).gates.find((x) => x.id === gid);
  const passes = async (n) => { for (let i = 0; i < n; i++) await chain.pass(); };
  return { ledger, task, chain, w, gate, passes, gid };
}

test('observe: merged, CI, the pull and the restart are read and recorded; nothing is fetched, pulled or restarted', async () => {
  const s = await world();
  await s.passes(6);
  const g = await s.gate();
  assert.deepEqual(g.followups.map((f) => `${f.step}:${f.ok}:${f.would}`), ['merged:true:true', 'ci:true:true', 'pull:true:true', 'restart:true:true']);
  assert.equal(g.followups[0].sha, MERGE);
  assert.match(g.followups[2].detail, /would fast-forward cccccccc?/);
  assert.match(g.followups[3].detail, /observe: nothing run, Mission Control files the restart row/);
  // every git call carries the bare arguments, and none writes: no fetch, merge, pull, reset, checkout or stash
  const git = s.w.calls.filter((c) => c.cmd === 'git');
  assert.ok(git.length && git.every((c) => c.args.slice(0, GIT_BARE.length).join(' ') === GIT_BARE.join(' ')));
  const verbs = git.map((c) => c.args[GIT_BARE.length]);
  assert.deepEqual([...new Set(verbs)].sort(), ['rev-parse', 'status', 'symbolic-ref']);
  assert.ok(s.w.calls.filter((c) => c.cmd === 'gh').every((c) => ['view', 'list'].includes(c.args[1])), 'gh reads only');
  // done: no further readings, and the comments say what was read
  const n = s.w.calls.length; await s.passes(2); assert.equal(s.w.calls.length, n);
  assert.ok((await s.ledger.get(s.task.id)).comments.some((c) => /landing reading \(observe, nothing run\) restart: ok/.test(c.text)));
});

test('CI still running records nothing until it finishes; a failed job stops the readings at ci', async () => {
  const s = await world({ runs: [{ databaseId: 91, status: 'in_progress', conclusion: '' }] });
  await s.passes(3);
  assert.deepEqual((await s.gate()).followups.map((f) => f.step), ['merged']);
  s.w.runs = [{ databaseId: 91, status: 'completed', conclusion: 'failure' }];
  s.w.jobs = [{ name: 'test', conclusion: 'success' }, { name: 'gate', conclusion: 'failure' }];
  await s.passes(3);
  const g = await s.gate();
  assert.deepEqual(g.followups.map((f) => `${f.step}:${f.ok}`), ['merged:true', 'ci:false']);
  assert.match(g.followups[1].detail, /gate failure/);
});

test('a dirty tracked source file or untracked code stops at pull, names only', async () => {
  const s = await world({ status: ' M src/gates.mjs\0?? src/extra.mjs\0 M overlay/policy.json\0' });
  await s.passes(5);
  const f = (await s.gate()).followups.at(-1);
  assert.equal(f.step, 'pull'); assert.equal(f.ok, false);
  assert.match(f.detail, /src\/gates\.mjs, src\/extra\.mjs/);
});

test('base not main, a different merged head, or an open PR stops at merged', async () => {
  for (const [pr, re] of [[{ baseRefName: 'next' }, /base next is not main/], [{ headRefOid: 'f'.repeat(40) }, /not the approved head/], [{ state: 'OPEN', mergeCommit: null }, /open, not merged/]]) {
    const s = await world();
    Object.assign(s.w.pr, pr);
    await s.passes(2);
    const g = await s.gate();
    assert.equal(g.followups.length, 1); assert.equal(g.followups[0].ok, false); assert.match(g.followups[0].detail, re);
  }
});

test('the restart reading names what would hold it (not the board\'s LaunchAgent, work in flight)', async () => {
  const s = await world();
  const chain = createLandingChain({ ledger: s.ledger, liveRoot: '/work/board', cfg: CFG, ownerId: OWNER.id, label: 'com.example.board', env: { XPC_SERVICE_NAME: 'other' },
    busyReasons: () => ['1 gate check(s) in flight'], run: async (cmd, args) => {
      const a = args.filter((x) => !GIT_BARE.includes(x));
      if (cmd === 'gh' && args[0] === 'pr') return { out: JSON.stringify(s.w.pr), code: 0 };
      if (cmd === 'gh' && args[1] === 'list') return { out: JSON.stringify(s.w.runs), code: 0 };
      if (cmd === 'gh' && args[1] === 'view') return { out: JSON.stringify({ jobs: s.w.jobs }), code: 0 };
      if (a[0] === 'symbolic-ref') return { out: 'main\n', code: 0 };
      return { out: a[0] === 'status' ? '' : 'c'.repeat(40), code: 0 };
    }, now: () => s.w.t + 60e3, log: () => {} });
  for (let i = 0; i < 5; i++) await chain.pass();
  const f = (await s.gate()).followups.at(-1);
  assert.equal(f.step, 'restart'); assert.equal(f.ok, false);
  assert.match(f.detail, /not the board's LaunchAgent; 1 gate check\(s\) in flight/);
});

// pick 1 (12-06): the restart reading keeps the runner's own 2-minute wait, and the chain waits for this poll's drain
async function busyWorld(drainWaitMs = DRAIN_WAIT_MS) {
  const s = await world();
  s.busy = [];
  s.chain = createLandingChain({ ledger: s.ledger, liveRoot: '/work/board', cfg: CFG, ownerId: OWNER.id, label: 'com.example.board', env: { XPC_SERVICE_NAME: 'com.example.board' },
    busyReasons: () => s.busy, run: async (cmd, args) => {
      const a = args.filter((x) => !GIT_BARE.includes(x));
      if (cmd === 'gh' && args[0] === 'pr') return { out: JSON.stringify(s.w.pr), code: 0 };
      if (cmd === 'gh' && args[1] === 'list') return { out: JSON.stringify(s.w.runs), code: 0 };
      if (cmd === 'gh' && args[1] === 'view') return { out: JSON.stringify({ jobs: s.w.jobs }), code: 0 };
      if (a[0] === 'symbolic-ref') return { out: 'main\n', code: 0 };
      return { out: a[0] === 'status' ? '' : 'c'.repeat(40), code: 0 };
    }, now: () => s.w.t, log: () => {}, drainWaitMs });
  return s;
}

test('pick 1: busy for a while, then quiet = "would wait N s, then restart (held by: …)"; nothing recorded while it waits', async () => {
  const s = await busyWorld();
  for (let i = 0; i < 3; i++) await s.chain.pass();             // merged, ci, pull
  s.busy = ['an outbox drain is running'];
  await s.chain.pass();
  assert.deepEqual((await s.gate()).followups.map((f) => f.step), ['merged', 'ci', 'pull'], 'waiting: no restart reading yet');
  s.w.t += 60e3; s.busy = ['a restore repair pass is running'];
  await s.chain.pass();
  s.w.t += 30e3; s.busy = [];
  await s.chain.pass();
  const f = (await s.gate()).followups.at(-1);
  assert.equal(f.step, 'restart'); assert.equal(f.ok, true);
  assert.match(f.detail, /^would wait 90 s, then restart \(held by: an outbox drain is running; a restore repair pass is running\)/);
});

test('pick 1: still busy after 2 min = "would stop after 2 min" with every reason that held it; quiet at once = "would restart now"', async () => {
  const s = await busyWorld();
  for (let i = 0; i < 3; i++) await s.chain.pass();
  s.busy = ['an outbox drain is running'];
  await s.chain.pass();
  s.w.t += BUSY_WAIT_MS;
  await s.chain.pass();
  const f = (await s.gate()).followups.at(-1);
  assert.equal(f.step, 'restart'); assert.equal(f.ok, false);
  assert.match(f.detail, /^would stop after 2 min: still busy \(an outbox drain is running\); held by: an outbox drain is running/);
  const q = await busyWorld();
  for (let i = 0; i < 4; i++) await q.chain.pass();
  assert.match((await q.gate()).followups.at(-1).detail, /^would restart now and read the version back/);
});

test('pick 1: the chain waits for this poll\'s drain (at most the cap) before it reads; a drain that never settles does not stop it', async () => {
  assert.equal(await settleWithin(new Promise((r) => setTimeout(r, 20)), 1000), true, 'settles first');
  assert.equal(await settleWithin(Promise.reject(new Error('x')), 1000), true, 'a failed drain counts as settled');
  const t0 = Date.now();
  assert.equal(await settleWithin(new Promise(() => {}), 60), false, 'the cap comes first');
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(DRAIN_WAIT_MS, 60e3, 'MC\'s cap');
  // the drain is still running when the pass starts; it settles, and only then is busy read (quiet by then)
  const s = await busyWorld(5000);
  for (let i = 0; i < 3; i++) await s.chain.pass();
  s.busy = ['an outbox drain is running'];
  const drain = new Promise((r) => setTimeout(() => { s.busy = []; r(); }, 30));
  await s.chain.pass({ after: drain });
  assert.match((await s.gate()).followups.at(-1).detail, /^would restart now/);
  // a drain that never settles: after the cap the reading goes on as before (here: busy, so it waits)
  const n = await busyWorld(40);
  for (let i = 0; i < 3; i++) await n.chain.pass();
  n.busy = ['an outbox drain is running'];
  await n.chain.pass({ after: new Promise(() => {}) });
  n.w.t += BUSY_WAIT_MS;
  await n.chain.pass({ after: new Promise(() => {}) });
  assert.match((await n.gate()).followups.at(-1).detail, /^would stop after 2 min/);
});

test('openChains: only released profile rows younger than 2 h, not finished, not stopped', () => {
  const now = Date.parse('2026-01-05T11:00:00Z');
  const mk = (g) => ({ id: 1, gates: [{ id: 'g1', followUps: { profile: PROFILE, mode: 'observe' }, status: 'executed', executed_at: '2026-01-05T10:30:00Z', ...g }] });
  assert.equal(openChains([mk({})], { now })[0].next, 'merged');
  assert.equal(openChains([mk({ status: 'approved' })], { now }).length, 0);
  assert.equal(openChains([mk({ followUps: undefined })], { now }).length, 0);
  assert.equal(openChains([mk({ executed_at: '2026-01-05T08:00:00Z' })], { now }).length, 0);
  assert.equal(openChains([mk({ followups: [{ step: 'merged', ok: false }] })], { now }).length, 0);
  assert.equal(openChains([mk({ followups: ['merged', 'ci', 'pull', 'restart'].map((step) => ({ step, ok: true })) })], { now }).length, 0);
});

// ── filing, through the gate service ──
const policy = { ...structuredClone(DEFAULT_POLICY), checks: Object.fromEntries(CHECKS.map((n) => [n, 'off'])) };
async function service({ go = false, base = 'main', cfg = CFG } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'landing-svc-'));
  const ledger = createLedger(path.join(dir, 'tasks'));
  await writeFile(path.join(dir, 'policy.json'), JSON.stringify(policy));
  const svc = createGateService({
    root: dir, ledger, policyFile: path.join(dir, 'policy.json'), stateDir: path.join(dir, 'guardrails'), ownerId: OWNER.id,
    identifyWs: async (ws) => ({ W1: 'builder' }[ws] || null), home: '/home/u', mcName: async () => 'coordinator', isPrivateRepo: async () => true,
    prInfo: async () => ({ number: 7, title: 'Add the thing', head: 'feature-x', base, headOid: HEAD, repo: 'acme/board' }),
    git: (cwd, args) => (args[0] === 'remote' ? 'git@github.com:acme/board.git' : args[0] === 'rev-parse' ? 'main' : null),
    landingProfile: (x) => profileFor({ ...x, liveSlug: 'acme/board', cfg }),
  });
  const task = await ledger.create({ title: 'ship it', requester: 'helper', owner: 'builder' });
  await ledger.update(task.id, { op: 'start', actor: 'builder' });
  if (go) {
    await ledger.update(task.id, { op: 'request_approval', actor: 'builder', policy_item: 'program: ship', kind: 'program' });
    await ledger.update(task.id, { op: 'decide', actor: OWNER.id, decision: 'approve' }, { decider: true });
  }
  const check = (command) => svc.check({ event: 'pre', engine: 'claude', tool: 'Bash', command, cwd: '/work/board', workspaceId: 'W1' });
  return { ledger, task, check, gates: async () => (await ledger.get(task.id)).gates };
}

test('filing: a lone merge into the board\'s own main, filed for the owner, carries the profile; the others do not', async () => {
  const s = await service();
  const r = await s.check('gh pr merge 7 --squash');
  assert.equal(r.decision, 'deny');
  assert.deepEqual((await s.gates()).at(-1).followUps, { profile: PROFILE, mode: 'observe' });
  await s.check('gh pr merge 7 --squash && echo done');
  assert.equal((await s.gates()).at(-1).followUps, undefined, 'not alone');
  const b = await service({ base: 'release' });
  await b.check('gh pr merge 7 --squash');
  assert.equal((await b.gates()).at(-1).followUps, undefined, 'base not main');
  const off = await service({ cfg: { mode: 'off' } });
  await off.check('gh pr merge 7 --squash');
  assert.equal((await off.gates()).at(-1).followUps, undefined, 'switch off');
});

test('filing: a merge auto-approved under a program go gets no profile (condition 1)', async () => {
  const s = await service({ go: true });
  const r = await s.check('gh pr merge 7 --squash');
  assert.equal(r.decision, 'allow');
  const g = (await s.gates()).at(-1);
  assert.equal(g.via, 'standing'); assert.equal(g.followUps, undefined);
});

test('weekly reading: landings with the profile, how far they got, owner rows per landing', () => {
  const at = '2026-01-05T10:00:00.000Z';
  const tasks = [{ id: 1, status: 'done', closed_at: at, gates: [
    { id: 'g1', cls: 'merge', followUps: { profile: PROFILE, mode: 'observe' }, status: 'executed', via: 'board', decided_at: at, requested_at: at, executed_at: at,
      followups: ['merged', 'ci', 'pull', 'restart'].map((step) => ({ step, ok: true, would: true })) },
    { id: 'g2', cls: 'self', status: 'executed', via: 'board', decided_at: at, requested_at: at, executed_at: at },
  ] }];
  const w = { from: Date.parse('2026-01-01T00:00:00Z'), to: Date.parse('2026-01-08T00:00:00Z') };
  assert.deepEqual(landingWindow(tasks, w), { n: 1, done: 0, stopped: 0, read: 1, superseded: 0, rowsPerLanding: 2 });
  // MC's P6: a superseded chain is counted apart (not done, not stopped, not read only)
  const sup = structuredClone(tasks);
  for (const t of sup) for (const g of t.gates || []) if (g.followUps) g.followups = [{ step: 'merged', ok: true }, { step: 'ci', ok: true }, { step: 'pull', ok: true, superseded: 'g9', supersededTask: 2 }];
  assert.deepEqual(landingWindow(sup, w), { n: 1, done: 0, stopped: 0, read: 0, superseded: 1, rowsPerLanding: 2 });
  assert.equal(landingWindow([], w), null);
  const text = readingText(computeReading(tasks, { end: w.to }));
  assert.match(text, /Board landings with the landing profile: 1 — chain done 0, stopped 0, read only 1 · owner rows per landing 2/);
});
