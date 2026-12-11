import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #993: an app change as one owner decision, OBSERVE build (readings only; every row as
// today). Plan + MC's A1-A7 on 993. Neutral fixtures: repo acme/ledger-app, agent ledger-ui.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { APP_FOLLOW_UPS, APP_PROFILE, APP_RUN_OUT_MS, appProfileFor, appExcluded, appChecks, appMergeCall, pushedBranch, openAppChains, createLandingChain, GIT_BARE } from '../src/landing-chain.mjs';
import { APP_STEPS, appFollowUps, addGate } from '../src/gate-ledger.mjs';
import { gateDigest } from '../src/receipt-chain.mjs';
import { createLedger, applyPatch } from '../src/tasks.mjs';
import { OWNER } from '../src/config.mjs';

const REPO = 'acme/ledger-app';
const H = 'a'.repeat(40); const M = 'b'.repeat(40); const MERGE = 'c'.repeat(40);
const CFG = { mode: 'observe', branch: 'main', app: { mode: 'observe', repo: REPO, checks: ['Build', 'Mail'], contexts: ['Vercel'], deployContext: 'Vercel' } };
const ref = (name = 'task/x', head = H) => ({ kind: 'push', name, head });

test('one fixed list of steps in two files; the profile is offered only for a head Mission Control stamped (A1)', () => {
  assert.deepEqual([...APP_FOLLOW_UPS], [...APP_STEPS]);
  const stamps = [{ head: H, base: M, verdict: 'accepted', at: 'x', by: 'mc' }];
  assert.deepEqual(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps, cfg: CFG }), { profile: APP_PROFILE, mode: 'observe', repo: REPO, branch: 'task/x', head: H, base: M });
  assert.equal(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps: [], cfg: CFG }), null, 'no stamp = today rows');
  // MC's 994 note: the head's NEWEST stamp decides, and only accepted counts
  const sent = { head: H, base: M, verdict: 'sent_back', at: 'y', by: 'mc' };
  assert.equal(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps: [sent], cfg: CFG }), null, 'sent back = today rows');
  assert.equal(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps: [...stamps, sent], cfg: CFG }), null, 'accepted, then sent back: the newest decides');
  assert.ok(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps: [sent, ...stamps], cfg: CFG }), 'sent back, then accepted');
  assert.equal(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps: [{ head: H, base: M, at: 'x' }], cfg: CFG }), null, 'a stamp with no verdict never counts');
  assert.ok(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps: [...stamps, { ...sent, head: 'f'.repeat(40) }], cfg: CFG }), 'another head\'s newer stamp does not decide this one');
  assert.equal(appProfileFor({ cls: 'push', ref: ref('task/x', 'f'.repeat(40)), slug: REPO, stamps, cfg: CFG }), null, 'a stamp for another head');
  assert.equal(appProfileFor({ cls: 'push', ref: ref(), slug: 'acme/other', stamps, cfg: CFG }), null, 'another repository');
  assert.equal(appProfileFor({ cls: 'push', ref: ref('main'), slug: REPO, stamps, cfg: CFG }), null, 'a push to main itself');
  assert.equal(appProfileFor({ cls: 'push', ref: ref('task/x task/y'), slug: REPO, stamps, cfg: CFG }), null, 'two refs');
  assert.equal(appProfileFor({ cls: 'merge', ref: ref(), slug: REPO, stamps, cfg: CFG }), null);
  assert.equal(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps, cfg: { ...CFG, app: { ...CFG.app, mode: 'off' } } }), null);
  assert.equal(appProfileFor({ cls: 'push', ref: ref(), slug: REPO, stamps, cfg: { ...CFG, app: { ...CFG.app, mode: 'on' } } }).mode, 'observe', 'this build files observe only');
  assert.equal(pushedBranch('HEAD:refs/heads/task/x'), 'task/x'); assert.equal(pushedBranch('+task/x'), 'task/x'); assert.equal(pushedBranch('HEAD'), null);
});

test('A5: excluded kinds by their real paths; ordinary source is not excluded', () => {
  const kinds = (p) => appExcluded([p]).map((x) => x.kind);
  for (const [p, k] of [['api/database/migrations/20261206_x.sql', 'a migration'], ['database/migrations/1.sql', 'a migration'], ['scripts/fix.sql', 'SQL'],
    ['Dockerfile', 'a container file'], ['docker-compose.yml', 'a container file'], ['web/.env.production', 'an env file'],
    ['.github/workflows/app-ci.yml', 'CI or check config'], ['web/jest.config.js', 'CI or check config'], ['web/tsconfig.json', 'CI or check config'],
    ['vercel.json', 'vercel config'], ['web/next.config.mjs', 'next config'], ['web/package.json', 'a package manifest'], ['web/package-lock.json', 'a lock file'], ['pnpm-lock.yaml', 'a lock file']])
    assert.deepEqual(kinds(p), [k], p);
  assert.deepEqual(appExcluded(['web/app/page.tsx', 'web/lib/x.ts', 'README.md']), []);
  // the app's own folders come from its settings (`excluded`); a bad entry is ignored
  const extra = [{ dir: 'services/mailer', kind: 'the mail service' }, { dir: '../x' }, { dir: 7 }, null];
  assert.deepEqual(appExcluded(['services/mailer/src/a.py', 'api/services/mailer/b.py', 'services/mailerx/c.py'], extra).map((x) => x.kind), ['the mail service', 'the mail service']);
  assert.deepEqual(appExcluded(['services/mailer/src/a.py']), [], 'not excluded without the setting');
});

test('A3 + A7: every named check; the NEWEST run decides; a missing named check is never a pass', () => {
  const run = (name, conclusion, started, status = 'completed') => ({ name, status, conclusion, started_at: started });
  const ok = { runs: [run('Build — type-check, lint', 'cancelled', '2026-12-06T10:00:00Z'), run('Build — type-check, lint', 'success', '2026-12-06T10:05:00Z'), run('Mail — offline tests', 'success', '2026-12-06T10:00:00Z')],
    statuses: [{ context: 'Vercel', state: 'success', updated_at: '2026-12-06T10:06:00Z' }] };
  assert.deepEqual(appChecks(ok, CFG.app), { ok: true, pending: [], bad: [], missing: [] }, 'a cancelled duplicate beside a newer success (PR 181)');
  const newestFails = { ...ok, runs: [...ok.runs, run('Mail — offline tests', 'failure', '2026-12-06T10:09:00Z')] };
  assert.deepEqual(appChecks(newestFails, CFG.app).bad, ['Mail failure']);
  assert.deepEqual(appChecks({ runs: ok.runs, statuses: [] }, CFG.app).missing, ['Vercel'], 'Vercel is mandatory when named');
  assert.deepEqual(appChecks({ ...ok, runs: [run('Build', null, '2026-12-06T10:10:00Z', 'in_progress'), ...ok.runs.slice(2)] }, CFG.app).pending, ['Build']);
  assert.equal(appMergeCall(REPO, 7, H), `gh pr merge 7 --repo ${REPO} --squash --match-head-commit ${H}`);
});

test('the ledger: Mission Control alone stamps a read; the gate keeps only the exact app shape; the digest covers the binding', () => {
  const t = { id: 5, status: 'in_progress', owner: 'ledger-ui', comments: [], blocked_on: [], gates: [], links: {}, checklist: {}, history: [], created_at: '2026-12-06T09:00:00Z', updated_at: '2026-12-06T09:00:00Z' };
  const s = applyPatch(t, { op: 'mc_read', actor: 'mission-control', head: H, base: M, verdict: 'accepted' }, {});
  assert.deepEqual(s.task.mc_reads.map((x) => [x.head, x.base, x.verdict]), [[H, M, 'accepted']]);
  assert.match(s.task.comments.at(-1).text, /: accepted \(a read stamp, not a decision\)/);
  const sb = applyPatch(s.task, { op: 'mc_read', actor: 'mission-control', head: H, base: M, verdict: 'sent_back' }, {});
  assert.deepEqual(sb.task.mc_reads.map((x) => x.verdict), ['accepted', 'sent_back']);
  assert.match(sb.task.comments.at(-1).text, /: sent back/);
  for (const [actor, ctx] of [['ledger-ui', {}], ['board', {}], [OWNER.id, { decider: true }]])
    assert.throws(() => applyPatch(t, { op: 'mc_read', actor, head: H, base: M, verdict: 'accepted' }, ctx), /only mission-control/, actor);
  assert.throws(() => applyPatch(t, { op: 'mc_read', actor: 'mission-control', head: H, base: M, verdict: 'accepted' }, { intake: true }), /intake/, 'the intake is refused before the op');
  for (const v of [undefined, '', 'ok', 'ACCEPTED']) assert.throws(() => applyPatch(t, { op: 'mc_read', actor: 'mission-control', head: H, base: M, verdict: v }, {}), /needs a verdict: accepted or sent_back/, String(v));
  assert.throws(() => applyPatch(t, { op: 'mc_read', actor: 'mission-control', head: 'abc', base: M, verdict: 'accepted' }, {}), /full 40-character head/);
  assert.throws(() => applyPatch(t, { op: 'mc_read', actor: 'mission-control', head: H, verdict: 'accepted' }, {}), /--base/);
  const fu = { profile: APP_PROFILE, mode: 'observe', repo: REPO, branch: 'task/x', head: H, base: M };
  assert.deepEqual(appFollowUps(fu), fu);
  for (const bad of [{ ...fu, mode: 'on' }, { ...fu, head: 'xyz' }, { ...fu, repo: 'not a slug' }, { ...fu, extra: 1, base: null }]) assert.equal(appFollowUps(bad), null);
  const g = addGate({ ...t, gates: [] }, { cls: 'push', label: 'push', command: 'git push origin task/x', agent: 'ledger-ui', ref: ref(), followUps: { ...fu, evil: 'x' } }, '2026-12-06T10:00:00Z');
  assert.deepEqual(g.followUps, fu); assert.equal(g.digestV, 2);
  const g2 = addGate({ ...t, gates: [] }, { cls: 'push', label: 'push', command: 'git push origin task/x', agent: 'ledger-ui', ref: ref(), followUps: { ...fu, mode: 'on' } }, '2026-12-06T10:00:00Z');
  assert.equal(g2.followUps, undefined, 'only observe is kept in this build');
  assert.notEqual(gateDigest(5, g), gateDigest(5, { ...g, followUps: { ...fu, head: 'd'.repeat(40) } }), 'the binding is in the digest');
  const board = { ...g, followUps: { profile: 'board-landing', mode: 'observe' } };
  assert.equal(gateDigest(5, board), gateDigest(5, { ...board, followUps: { profile: 'board-landing', mode: 'observe', repo: REPO } }), 'a board landing digest reads no binding');
});

// ── the readings end to end, a real ledger, gh answered by a stand-in ──
async function world(over = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'app-chain-'));
  const ledger = createLedger(path.join(dir, 'tasks'));
  const task = await ledger.create({ title: 'app change', requester: 'helper', owner: 'ledger-ui' });
  await ledger.update(task.id, { op: 'start', actor: 'ledger-ui' });
  const t0 = Date.parse('2026-12-06T10:00:00Z');
  const w = { t: t0 + 60e3, branchSha: H, pr: { number: 7, state: 'OPEN', headRefOid: H, baseRefName: 'main', mergeStateStatus: 'CLEAN', files: [{ path: 'web/app/page.tsx' }], mergeCommit: null, mergedAt: null },
    main: M, runs: [], statuses: [], mergeStatuses: [], calls: [], ...over };
  const run = async (cmd, args) => {
    w.calls.push([cmd, ...args].join(' '));
    if (cmd !== 'gh') return { out: '', code: 1 };
    if (args[0] === 'pr' && args[1] === 'list') return { out: JSON.stringify(w.pr ? [{ number: w.pr.number }] : []), code: 0 };
    if (args[0] === 'pr' && args[1] === 'view') return { out: JSON.stringify(w.pr), code: 0 };
    const p = args[1] || '';
    if (/\/branches\//.test(p)) return { out: JSON.stringify({ commit: { sha: w.branchSha } }), code: 0 };
    if (/\/commits\/main$/.test(p)) return { out: JSON.stringify({ sha: w.main }), code: 0 };
    if (/\/check-runs/.test(p)) return { out: JSON.stringify(w.runs), code: 0 };
    if (p.includes(`/commits/${MERGE}/statuses`)) return { out: JSON.stringify(w.mergeStatuses), code: 0 };
    if (/\/statuses/.test(p)) return { out: JSON.stringify(w.statuses), code: 0 };
    return { out: '', code: 1 };
  };
  const fu = { profile: APP_PROFILE, mode: 'observe', repo: REPO, branch: 'task/x', head: H, base: M };
  const r = await ledger.update(task.id, { op: 'gate_request', actor: 'board', gate: { cls: 'push', label: 'push', command: 'git push origin task/x', agent: 'ledger-ui', ref: ref(), followUps: fu } }, { gateSystem: true });
  const gid = r.task.gates.at(-1).id;
  await ledger.update(task.id, { op: 'gate_decide', actor: OWNER.id, gate: gid, decision: 'approve' }, { decider: true, now: t0 });
  await ledger.update(task.id, { op: 'gate_event', actor: 'board', gate: gid, event: 'executed', at: new Date(t0).toISOString() }, { gateSystem: true });
  const chain = createLandingChain({ ledger, liveRoot: '/work/board', cfg: CFG, ownerId: OWNER.id, run, now: () => w.t, log: () => {} });
  const gate = async () => (await ledger.get(task.id)).gates.find((x) => x.id === gid);
  return { ledger, task, chain, w, gate, gid, t0 };
}
const green = (w) => { w.runs = [{ name: 'Build — x', status: 'completed', conclusion: 'success', started_at: '2026-12-06T10:01:00Z' }, { name: 'Mail — y', status: 'completed', conclusion: 'success', started_at: '2026-12-06T10:01:00Z' }]; w.statuses = [{ context: 'Vercel', state: 'success', updated_at: '2026-12-06T10:03:00Z' }]; };

test('observe: pushed, then nothing while checks run, then "would release now" with the pinned call; then the owner\'s merge and the deploy are read', async () => {
  const s = await world();
  await s.chain.pass();
  assert.deepEqual((await s.gate()).followups.map((f) => `${f.step}:${f.ok}:${f.would}`), ['pushed:true:true']);
  await s.chain.pass();
  assert.equal((await s.gate()).followups.length, 1, 'checks not started: nothing recorded');
  green(s.w);
  await s.chain.pass();
  const c = (await s.gate()).followups.at(-1);
  assert.equal(c.step, 'checks'); assert.equal(c.ok, true);
  assert.match(c.detail, new RegExp(`^would release now and wake ledger-ui: gh pr merge 7 --repo ${REPO} --squash --match-head-commit ${H}`));
  // the owner merges by his own row (today's flow); the reading records it and how long after
  s.w.t += 12 * 60e3; Object.assign(s.w.pr, { state: 'MERGED', mergeCommit: { oid: MERGE }, mergedAt: new Date(s.w.t).toISOString() });
  await s.chain.pass();
  const m = (await s.gate()).followups.at(-1);
  assert.equal(m.step, 'merged'); assert.equal(m.sha, MERGE); assert.match(m.detail, /merged at cccccc.* min after the would-release reading/);
  s.w.mergeStatuses = [{ context: 'Vercel', state: 'success', updated_at: '2026-12-06T10:20:00Z' }];
  await s.chain.pass();
  const d = (await s.gate()).followups.at(-1);
  assert.equal(d.step, 'deploy'); assert.equal(d.ok, true);
  assert.deepEqual(openAppChains([await s.ledger.get(s.task.id)], { now: s.w.t }), [], 'done');
  // nothing is ever written to GitHub: reads only
  assert.ok(s.w.calls.every((c) => /^gh (pr (list|view)|api repos\/)/.test(c)), s.w.calls.join('\n'));
  assert.ok(!s.w.calls.some((c) => /^gh pr (merge|create|edit|close)|--method|\s-X\s|\s-f\s|\s-F\s/.test(c)), 'no write call');
});

test('would not release: the head moved, main moved since the read, an excluded file, a red check, or run out after 2 h', async () => {
  const cases = [
    [(w) => { w.pr.headRefOid = 'e'.repeat(40); }, /PR 7 head eeeeeee is not the read head aaaaaaa/],
    [(w) => { w.main = 'd'.repeat(40); }, /main moved from bbbbbbb to ddddddd since Mission Control's read/],
    [(w) => { w.pr.files = [{ path: 'api/database/migrations/1.sql' }, { path: 'web/package-lock.json' }]; }, /changes a migration, a lock file/],
    [(w) => { green(w); w.runs[1].conclusion = 'failure'; }, /Mail failure on aaaaaaa/],
  ];
  for (const [prep, re] of cases) {
    const s = await world();
    await s.chain.pass();                  // pushed
    green(s.w); prep(s.w);
    await s.chain.pass();
    const f = (await s.gate()).followups.at(-1);
    assert.equal(f.step, 'checks'); assert.equal(f.ok, false); assert.match(f.detail, re);
  }
  const r = await world();
  await r.chain.pass();
  r.w.statuses = [];                       // Vercel never reports
  r.w.t = r.t0 + APP_RUN_OUT_MS + 60e3;
  await r.chain.pass();
  const f = (await r.gate()).followups.at(-1);
  assert.equal(f.ok, false); assert.match(f.detail, /run out after 2 h \(.*Vercel missing/);
  // a branch that moved on the remote stops at pushed
  const b = await world({ branchSha: 'f'.repeat(40) });
  await b.chain.pass();
  assert.match((await b.gate()).followups.at(-1).detail, /is at fffffff, not the read head aaaaaaa/);
});

test('the owner\'s row says what an app observe profile does, in the module\'s own words', async () => {
  const { readFileSync } = await import('node:fs');
  const { APP_ROW_TEXT } = await import('../src/landing-chain.mjs');
  const page = readFileSync(new URL('../public/decide.js', import.meta.url), 'utf8');   // a URL: a path with a space reads too
  const quoted = APP_ROW_TEXT.replace(/'/g, "\\'");
  assert.ok(page.includes(`'${quoted}'`), 'decide.js carries APP_ROW_TEXT word for word');
});

test('the gate service: a held push of a branch to the deploy-on-push repo gets the profile only with a read stamp for that head', async () => {
  const { writeFile } = await import('node:fs/promises');
  const { createGateService } = await import('../src/gate-service.mjs');
  const { DEFAULT_POLICY, CHECKS } = await import('../src/gates.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'app-file-'));
  const ledger = createLedger(path.join(dir, 'tasks'));
  const pol = { ...structuredClone(DEFAULT_POLICY), checks: Object.fromEntries(CHECKS.map((n) => [n, 'off'])), lists: { ...structuredClone(DEFAULT_POLICY.lists), deployOnPush: [REPO] } };
  await writeFile(path.join(dir, 'policy.json'), JSON.stringify(pol));
  const seen = [];
  const svc = createGateService({ root: dir, ledger, policyFile: path.join(dir, 'policy.json'), stateDir: path.join(dir, 'guardrails'), ownerId: OWNER.id,
    identifyWs: async (ws) => ({ W1: 'ledger-ui' }[ws] || null), home: '/home/u', mcName: async () => 'mission-control', isPrivateRepo: async () => true,
    git: (cwd, args) => (args[0] === 'rev-parse' && args.includes('--verify') ? ({ 'task/x': H, HEAD: H }[String(args.at(-1)).replace('^{commit}', '')] || null)
      : args[0] === 'rev-parse' ? 'task/x' : args[0] === 'remote' ? `git@github.com:${REPO}.git` : null),
    landingProfile: (x) => { seen.push(x); return x.cls === 'push' ? appProfileFor({ ...x, cfg: CFG }) : null; } });
  const t1 = await ledger.create({ title: 'app change', requester: 'mission-control', owner: 'ledger-ui' });
  await ledger.update(t1.id, { op: 'start', actor: 'ledger-ui' });
  const push = () => svc.check({ event: 'pre', engine: 'claude', tool: 'Bash', command: 'git push origin task/x', cwd: '/work/ledger', workspaceId: 'W1' });
  const d1 = await push();
  assert.equal(d1.decision, 'deny', d1.reason);
  let g = (await ledger.get(t1.id)).gates.at(-1);
  assert.equal(g.cls, 'push'); assert.equal(g.followUps, undefined, 'no read stamp: today\'s row');
  const call = seen.find((x) => x.cls === 'push');
  assert.equal(call.slug, REPO); assert.deepEqual(call.stamps, []); assert.equal(call.ref.head, H);
  // Mission Control stamps the head; the same call (a new row once the first is withdrawn) carries the profile
  await ledger.update(t1.id, { op: 'gate_withdraw', actor: 'ledger-ui', gate: g.id, reason: 'refile after the read stamp' });
  // a sent_back stamp first: still today's row
  await ledger.update(t1.id, { op: 'mc_read', actor: 'mission-control', head: H, base: M, verdict: 'sent_back' });
  const d1b = await push();
  assert.equal(d1b.decision, 'deny');
  const gs = (await ledger.get(t1.id)).gates.at(-1);
  assert.equal(gs.followUps, undefined, 'sent back: no profile');
  await ledger.update(t1.id, { op: 'gate_withdraw', actor: 'ledger-ui', gate: gs.id, reason: 'refile after the accepted stamp' });
  await ledger.update(t1.id, { op: 'mc_read', actor: 'mission-control', head: H, base: M, verdict: 'accepted' });
  const d2 = await push();
  assert.equal(d2.decision, 'deny');
  g = (await ledger.get(t1.id)).gates.at(-1);
  assert.deepEqual(g.followUps, { profile: APP_PROFILE, mode: 'observe', repo: REPO, branch: 'task/x', head: H, base: M });
  assert.equal(g.digestV, 2);
  // MC's read of b828c86: the app's agent is Codex. A Codex push from a folder the board read gets the profile too;
  // one from an unread folder (no workdir) gets none (and Codex's one rule refuses it unfiled, as before)
  await ledger.update(t1.id, { op: 'gate_withdraw', actor: 'ledger-ui', gate: g.id, reason: 'now as codex' });
  const codex = (extra) => svc.check({ event: 'pre', engine: 'codex', tool: 'exec_command', command: 'git push origin task/x', cwd: '/work/ledger', workspaceId: 'W1', turn: 't1', ...extra });
  const c1 = await codex({});
  assert.equal(c1.decision, 'deny', c1.reason);
  const cg = (await ledger.get(t1.id)).gates.at(-1);
  assert.equal(cg.engine, 'codex');
  assert.deepEqual(cg.followUps, { profile: APP_PROFILE, mode: 'observe', repo: REPO, branch: 'task/x', head: H, base: M });
  await ledger.update(t1.id, { op: 'gate_withdraw', actor: 'ledger-ui', gate: cg.id, reason: 'next case' });
  const before = (await ledger.get(t1.id)).gates.length;
  const c2 = await codex({ folderUnread: true, cwd: '/work/session' });
  assert.equal(c2.decision, 'deny');
  const after = (await ledger.get(t1.id)).gates;
  assert.ok(after.length === before || after.at(-1).followUps === undefined, 'an unread Codex folder never carries the profile');
});

test('the switch off reads nothing; rows without the profile are never read', async () => {
  const s = await world();
  const off = createLandingChain({ ledger: s.ledger, liveRoot: '/w', cfg: { ...CFG, app: { ...CFG.app, mode: 'off' } }, ownerId: OWNER.id, run: async () => ({ out: '', code: 1 }), now: () => s.w.t, log: () => {} });
  await off.pass();
  assert.equal((await s.gate()).followups, undefined);
  assert.ok(GIT_BARE.length);
});
