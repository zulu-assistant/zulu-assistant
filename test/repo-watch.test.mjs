import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #905: the weekly repo backup check reads scratch repositories only, with real git,
// and every git call it makes is one of the read subcommands. Unpushed work on any local branch (and on a detached
// HEAD) is found, a repo that cannot be read is never clear, and the ledger gets one task per episode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  READS, gitReader, gitEnv, watchList, readRepo, readAll, countsOf, repoLine, readingText, repoCard, maybeRepoWatch, flagged,
} from '../src/repo-watch.mjs';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'repo-watch-'));
// the scratch repos are made without this machine's git settings (no hooks path, no signing)
const ENV = { ...gitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const g = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
function commit(dir, name, text = name) { writeFileSync(path.join(dir, name), text); g(dir, 'add', name); g(dir, 'commit', '-q', '-m', name); }

/** A bare "remote" and a clone of it with one pushed commit on main. */
function cloned() {
  const root = tmp();
  const bare = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env: ENV });
  const dir = path.join(root, 'work');
  execFileSync('git', ['clone', '-q', bare, dir], { env: ENV, stdio: 'ignore' });
  g(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  commit(dir, 'a.txt');
  g(dir, 'push', '-q', '-u', 'origin', 'main');
  g(dir, 'remote', 'set-head', 'origin', 'main');
  return { root, dir };
}

/** The reader with every call recorded. */
function recording() {
  const calls = [];
  const real = gitReader();
  return { calls, git: (dir, args) => { calls.push(args); return real(dir, args); } };
}

test('a clean clone reads clear, and every call is a read subcommand', async () => {
  const { dir } = cloned();
  const { calls, git } = recording();
  const r = await readRepo(dir, { git });
  assert.equal(r.read, true);
  assert.equal(flagged(r), false);
  assert.equal(r.unpushed, 0);
  assert.equal(r.uncommitted, 0);
  assert.equal(r.offDefault, null);
  for (const a of calls) assert.ok(READS.includes(a[0]), a.join(' '));
});

test('unpushed work on a side branch is found, not only on the checked-out one', async () => {
  const { dir } = cloned();
  g(dir, 'checkout', '-q', '-b', 'side');
  commit(dir, 'b.txt'); commit(dir, 'c.txt');
  g(dir, 'checkout', '-q', 'main');
  const r = await readRepo(dir);
  assert.equal(r.unpushed, 2);
  assert.equal(r.branchesUnpushed, 1);
  assert.equal(flagged(r), true);
  assert.match(repoLine(r), /2 commits on no remote ref \(1 local branch\)/);
});

test('a branch whose remote branch was deleted (a squash-merged PR) is counted apart and listed only', async () => {
  const { dir } = cloned();
  g(dir, 'checkout', '-q', '-b', 'task/1');
  commit(dir, 'b.txt');
  g(dir, 'push', '-q', '-u', 'origin', 'task/1');
  g(dir, 'push', '-q', 'origin', '--delete', 'task/1');
  g(dir, 'fetch', '-q', '--prune', 'origin');
  g(dir, 'checkout', '-q', 'main');
  const r = await readRepo(dir);
  assert.equal(r.unpushed, 0);
  assert.equal(r.goneBranches, 1);
  assert.equal(flagged(r), false);
  assert.match(repoLine(r), /1 local branch whose remote branch was deleted/);
  // one more commit on main that is on no remote: flagged, and the gone branch is not in the total
  commit(dir, 'c.txt');
  const r2 = await readRepo(dir);
  assert.equal(r2.unpushed, 1);
  assert.equal(r2.branchesUnpushed, 1);
});

test('a detached HEAD with its own commits is counted', async () => {
  const { dir } = cloned();
  g(dir, 'checkout', '-q', '--detach');
  commit(dir, 'd.txt');
  const r = await readRepo(dir);
  assert.equal(r.detached, true);
  assert.equal(r.detachedUnpushed, 1);
  assert.equal(r.unpushed, 1);
  assert.match(repoLine(r), /on a detached HEAD/);
});

test('no remote, not a repository, a missing folder: flagged; off the default branch and modified files: listed only', async () => {
  const solo = tmp();
  execFileSync('git', ['init', '-q', '-b', 'main', solo], { env: ENV });
  commit(solo, 'x.txt');
  assert.equal((await readRepo(solo)).noRemote, true);
  assert.equal((await readRepo(tmp())).noRepo, true);
  assert.equal((await readRepo(path.join(tmp(), 'gone'))).noRepo, true);
  const { dir } = cloned();
  g(dir, 'checkout', '-q', '-b', 'feature');
  g(dir, 'push', '-q', '-u', 'origin', 'feature');
  writeFileSync(path.join(dir, 'a.txt'), 'changed');
  const r = await readRepo(dir);
  assert.equal(r.offDefault, 'feature');
  assert.equal(r.uncommitted, 1);
  assert.equal(flagged(r), false);
  assert.doesNotMatch(repoLine(r), /a\.txt/, 'file names are never listed');
});

test('a read that runs out or is refused is NOT READ, never clear', async () => {
  const { dir } = cloned();
  const real = gitReader();
  const slow = (d, args) => (args[0] === 'status' ? { out: '', code: null, ranOut: true } : real(d, args));
  const r = await readRepo(dir, { git: slow });
  assert.equal(r.read, false);
  assert.match(repoLine(r), /NOT READ/);
  const c = countsOf([r]);
  assert.equal(c.unread, 1);
  assert.equal(repoCard({ counts: c }, { mode: 'on' }).status, 'warn');
  // the default reader refuses a non-read subcommand without running it
  const refused = await gitReader()(dir, ['push', 'origin', 'main']);
  assert.equal(refused.refused, true);
});

test('the reading changes nothing in the repository (index and refs untouched)', async () => {
  const { dir } = cloned();
  writeFileSync(path.join(dir, 'a.txt'), 'changed');
  const before = [readFileSync(path.join(dir, '.git/index')), g(dir, 'for-each-ref')];
  await readRepo(dir);
  assert.deepEqual([readFileSync(path.join(dir, '.git/index')), g(dir, 'for-each-ref')], before);
});

test('watchList: directory repos + the overlay list, closed entries and the ignore list left out, one row per path', () => {
  const home = tmp();
  for (const d of ['A', 'B', 'C', 'Skip']) mkdirSync(path.join(home, d));
  const list = watchList({ home, agents: [{ name: 'x', repo: '~/A', status: 'active' }, { name: 'y', repo: '~/A' }, { name: 'z', repo: '~/B', status: 'closed' }],
    cfg: { repos: ['~/C', '~/Skip'], ignore: ['~/Skip'] } });
  assert.deepEqual(list.map((r) => path.basename(r.path)), ['A', 'C']);
  assert.deepEqual(list[0].owners, ['x', 'y']);
});

test('a worktree is judged once, through its main checkout', async () => {
  const { root, dir } = cloned();
  const wt = path.join(root, 'wt');
  g(dir, 'worktree', 'add', '-q', '-b', 'task', wt);
  const r = await readAll([{ path: wt, owners: ['w'] }, { path: dir, owners: ['m'] }]);
  assert.equal(r.repos.length, 1);
  assert.equal(r.repos[0].path, dir);
  assert.deepEqual(r.repos[0].owners.sort(), ['m', 'w']);
});

test('readingText: paths and counts only, capped for a ledger comment', async () => {
  const repos = Array.from({ length: 80 }, (_, i) => ({ path: `/r/repo${i}`, read: true, unpushed: i + 1, branchesUnpushed: 1, owners: [] }));
  const text = readingText({ repos, counts: countsOf(repos) }, '/home/x');
  assert.ok(text.length <= 2000, String(text.length));
  assert.match(text, /and \d+ more line/);
});

function fakeLedger() {
  const tasks = new Map();
  let id = 0;
  return {
    tasks,
    async create(t) { const n = { ...t, id: ++id, status: 'open', comments: [] }; tasks.set(n.id, n); return n; },
    async get(i) { return tasks.get(i) || null; },
    async update(i, p) { const t = tasks.get(i); if (p.op === 'cancel') t.status = 'cancelled'; t.comments.push(p.text); return t; },
  };
}

test('one task per episode, a comment only when the set changes, cancelled when clear', async () => {
  const { dir } = cloned();
  const file = path.join(tmp(), 'state.json');
  const ledger = fakeLedger();
  const cfg = { mode: 'on', repos: [dir], owner: 'mc' };
  commit(dir, 'b.txt');   // one unpushed commit
  let woke = 0;
  const run = (now) => maybeRepoWatch({ cfg, ledger, file, now: new Date(now), afterCreate: async () => { woke++; } });
  await run('2026-11-29T12:00:00Z');
  assert.equal(ledger.tasks.size, 1);
  assert.equal(woke, 1);
  const t = ledger.tasks.get(1);
  assert.equal(t.priority, 'low');
  assert.equal(t.source.via, 'repo-watch');
  assert.match(t.body, /1 commit on no remote ref/);
  await run('2026-12-06T12:00:00Z');   // same set: nothing
  assert.equal(t.comments.length, 0);
  g(dir, 'push', '-q', 'origin', 'main');
  await run('2026-12-13T12:00:00Z');   // clear and all read: cancelled
  assert.equal(t.status, 'cancelled');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.episode, undefined);
  assert.deepEqual(state.history.map((h) => h.unpushed), [1, 1, 0]);
  assert.equal(repoCard(state, cfg).status, 'ok');
});

test('an episode never ends on a reading with an unread repo', async () => {
  const { dir } = cloned();
  const file = path.join(tmp(), 'state.json');
  const ledger = fakeLedger();
  const cfg = { mode: 'on', repos: [dir] };
  commit(dir, 'b.txt');
  await maybeRepoWatch({ cfg, ledger, file, now: new Date('2026-11-29T12:00:00Z') });
  g(dir, 'push', '-q', 'origin', 'main');
  const real = gitReader();
  const flaky = (d, args) => (args[0] === 'status' ? { out: '', code: null, ranOut: true } : real(d, args));
  await maybeRepoWatch({ cfg, ledger, file, now: new Date('2026-12-06T12:00:00Z'), git: flaky });
  const t = ledger.tasks.get(1);
  assert.equal(t.status, 'open');
  assert.match(t.comments.at(-1), /NOT READ/);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).episode);
});

test('off = nothing read; the slot is Sunday 02:00 local with catch-up', async () => {
  const file = path.join(tmp(), 'state.json');
  assert.equal(await maybeRepoWatch({ cfg: { mode: 'off' }, ledger: fakeLedger(), file }), null);
  assert.equal(repoCard({}, { mode: 'off' }), null);
  const ledger = fakeLedger();
  const cfg = { mode: 'on', repos: [] };
  const sat = new Date(2026, 10, 28, 23, 0);   // Saturday 23:00 local
  const r1 = await maybeRepoWatch({ cfg, ledger, file, now: sat });
  assert.ok(r1, 'the first run catches up');
  assert.equal(await maybeRepoWatch({ cfg, ledger, file, now: new Date(2026, 10, 29, 1, 0) }), null, 'before Sunday 02:00: not due');
  assert.ok(await maybeRepoWatch({ cfg, ledger, file, now: new Date(2026, 10, 29, 2, 5) }), 'Sunday 02:05: due');
  assert.match(repoCard(JSON.parse(readFileSync(file, 'utf8')), cfg).schedule, /weekly Sun 02:00/);
});
