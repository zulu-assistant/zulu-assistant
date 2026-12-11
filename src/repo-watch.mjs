// Weekly repo backup check (#905): which watched repositories hold work that
// is on no remote. Read-only by construction: git is run with an argument array, `--no-optional-locks` (so `status`
// never rewrites the index), fsmonitor off, no `GIT_*` from the board's own environment, and only the read
// subcommands in READS (a test holds every call to that list). Never a fetch, pull, push, commit or stash, so ahead
// counts are against the last-fetched tracking refs, and the card says so.
//
// SETTINGS.repoWatch = { mode: 'off'|'on', weekday: 0 (Sun), hour: 2, repos: [extra paths], ignore: [paths] }.
// Repos = every `repo` of a non-closed mesh directory entry, plus `repos`, minus `ignore` (compared after realpath,
// letter case folded). A worktree is judged through its main checkout (one row per git common dir).
// Per repo: unpushed (every local branch: how many have commits on no remote ref, and the total of such commits; a
// detached HEAD's own commits too), no remote, not a repository, off the default branch (listed only), and a COUNT of
// modified tracked files (never their names). A read that fails or runs out = `not read`: never counted as clear.
// Once a week at the first poll after the slot (catch-up after downtime): the card `repos:backup` (amber when a repo
// has unpushed commits, no remote, is not a repository, or was not read; never red, never on the alert ladder), one
// ticker line, and one low task per episode to Mission Control (paths and counts only). A later reading comments only
// when the flagged set changes. The episode ends only on a reading with nothing flagged and nothing unread.
import { writeFile, rename } from 'node:fs/promises';
import { readFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lastWeeklySlot } from './ci-cost-watch.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = path.join(ROOT, 'data/repo-watch-state.json');
const RETRY_MS = 3600e3;
const READ_MS = 5000;
const AT_ONCE = 2;
const HISTORY = 12;
const MAX_TEXT = 2000;     // a ledger comment's limit
export const READS = Object.freeze(['rev-parse', 'remote', 'symbolic-ref', 'for-each-ref', 'rev-list', 'status']);
const BASE_ARGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];

const modeOf = (cfg) => (cfg && cfg.mode === 'on' ? 'on' : 'off');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The environment git gets: the board's minus every GIT_* name, never a prompt, no optional locks. */
export function gitEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^GIT_/i.test(k)) out[k] = v;
  return { ...out, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
}

/** The default reader: git in `dir`, read subcommands only. → { out, code, ranOut } */
export function gitReader({ timeoutMs = READ_MS, env = gitEnv() } = {}) {
  return (dir, args) => new Promise((resolve) => {
    if (!READS.includes(args[0])) { resolve({ out: '', code: null, ranOut: false, refused: true }); return; }
    execFile('git', [...BASE_ARGS, '-C', dir, ...args], { timeout: timeoutMs, env, maxBuffer: 8 << 20 }, (err, stdout) => {
      if (err && (err.killed || err.signal)) resolve({ out: '', code: null, ranOut: true });
      else resolve({ out: String(stdout || ''), code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, ranOut: false });
    });
  });
}

export const expandHome = (p, home = os.homedir()) => (p === '~' ? home : String(p).startsWith('~/') ? path.join(home, p.slice(2)) : p);
export const showHome = (p, home = os.homedir()) => (p === home ? '~' : p.startsWith(home + path.sep) ? `~/${p.slice(home.length + 1)}` : p);
const realOr = (p) => { try { return realpathSync(p); } catch { return p; } };
const fold = (p) => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p);

/** The repos to read (pure apart from realpath): [{ path, owners }], ignore applied, one row per real path. */
export function watchList({ agents = [], cfg = {}, home = os.homedir() } = {}) {
  const ignore = new Set((cfg.ignore || []).map((p) => fold(realOr(expandHome(p, home)))));
  const rows = new Map();
  const add = (p, owner) => {
    if (!p || typeof p !== 'string') return;
    const real = realOr(expandHome(p, home));
    const key = fold(real);
    if (ignore.has(key)) return;
    const row = rows.get(key) || { path: real, owners: [] };
    if (owner && !row.owners.includes(owner)) row.owners.push(owner);
    rows.set(key, row);
  };
  for (const a of agents) if (a && a.status !== 'closed') add(a.repo, a.name);
  for (const p of cfg.repos || []) add(p, null);
  return [...rows.values()].sort((a, b) => a.path.localeCompare(b.path));
}

const lines = (s) => String(s).split('\n').map((x) => x.trim()).filter(Boolean);

/** One repository's reading. `git(dir, args)` → { out, code, ranOut }. Never throws. */
export async function readRepo(dir, { git = gitReader() } = {}) {
  const row = { path: dir, read: true };
  const unread = (why) => ({ path: dir, read: false, why });
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { ...row, noRepo: true, why: 'folder not found' };
    const run = async (args) => {
      const r = await git(dir, args);
      if (r.ranOut) throw Object.assign(new Error(`git ${args[0]} ran out`), { unread: true });
      if (r.refused) throw Object.assign(new Error(`git ${args[0]} is not a read`), { unread: true });
      return r;
    };
    const top = await run(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (top.code !== 0) return { ...row, noRepo: true, why: 'not a git repository' };
    row.commonDir = top.out.trim();
    const remotes = await run(['remote']);
    if (remotes.code !== 0) return unread('git remote failed');
    row.noRemote = lines(remotes.out).length === 0;
    // tip, upstream state, name; a tab between them (the track text has spaces)
    const heads = await run(['for-each-ref', '--format=%(objectname)%09%(upstream:track)%09%(refname:short)', 'refs/heads']);
    if (heads.code !== 0) return unread('git for-each-ref failed');
    const refs = lines(heads.out).map((l) => { const [sha, track, name] = l.split('\t'); return { sha, gone: /\bgone\b/.test(track || ''), name }; })
      .filter((b) => b.sha && b.name);
    const branches = refs.map((b) => b.name);
    const sym = await run(['symbolic-ref', '-q', '--short', 'HEAD']);
    row.detached = sym.code !== 0;
    row.branch = row.detached ? null : sym.out.trim();
    if (row.noRemote) {
      row.unpushed = null;   // nothing is on a remote: the row is flagged as "no remote"
    } else {
      // A branch holds work on no remote ref exactly when its tip is on no remote ref (a tip a remote ref reaches
      // brings every ancestor with it), so one list of such commits answers every branch.
      const set = await run(['rev-list', '--branches', '--not', '--remotes']);
      if (set.code !== 0) return unread('git rev-list failed');
      const off = new Set(lines(set.out));
      const unpushedRefs = refs.filter((b) => off.has(b.sha));
      // a branch whose remote branch was deleted (`[gone]`): pushed once, and the usual end of a squash-merged PR.
      // Counted apart and listed only; its commits are not in the unpushed total.
      const work = unpushedRefs.filter((b) => !b.gone);
      row.goneBranches = unpushedRefs.length - work.length;
      let n = 0;
      if (work.length) {
        const c = await run(['rev-list', '--count', ...work.map((b) => `refs/heads/${b.name}`), '--not', '--remotes']);
        if (c.code !== 0) return unread('git rev-list failed');
        n = Number(c.out.trim()) || 0;
      }
      const withWork = work.length;
      if (row.detached) {
        const d = await run(['rev-list', '--count', 'HEAD', '--not', '--remotes', '--branches']);
        if (d.code !== 0) return unread('git rev-list failed');
        row.detachedUnpushed = Number(d.out.trim()) || 0;
        n += row.detachedUnpushed;
      }
      row.unpushed = n;
      row.branchesUnpushed = withWork;
    }
    const def = await run(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
    const defName = def.code === 0 ? def.out.trim().replace(/^origin\//, '') : branches.includes('main') ? 'main' : branches.includes('master') ? 'master' : null;
    row.offDefault = !row.detached && defName && row.branch && row.branch !== defName ? row.branch : null;
    const st = await run(['status', '--porcelain', '--untracked-files=no']);
    if (st.code !== 0) return unread('git status failed');
    row.uncommitted = lines(st.out).length;
    return row;
  } catch (e) {
    return e.unread ? unread(e.message) : unread(String(e.message || e).slice(0, 80));
  }
}

/** Run `fn` over `items`, `n` at a time, keeping order. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/** The whole reading: one row per git common dir (the main checkout's row wins). */
export async function readAll(list, { git = gitReader(), now = Date.now() } = {}) {
  const read = await pool(list, AT_ONCE, async (r) => ({ ...(await readRepo(r.path, { git })), owners: r.owners }));
  const byCommon = new Map();
  for (const r of read) {
    const key = r.commonDir ? fold(r.commonDir) : `path:${fold(r.path)}`;
    const had = byCommon.get(key);
    if (!had) { byCommon.set(key, r); continue; }
    const isMain = r.commonDir && fold(path.join(realOr(r.path), '.git')) === fold(realOr(r.commonDir));
    const owners = [...new Set([...(had.owners || []), ...(r.owners || [])])];
    byCommon.set(key, isMain ? { ...r, owners } : { ...had, owners });
  }
  const repos = [...byCommon.values()];
  return { at: now, repos, counts: countsOf(repos) };
}

export const flagged = (r) => r.read && (r.noRepo || r.noRemote || (r.unpushed || 0) > 0);

/** The counts of a reading (pure). */
export function countsOf(repos) {
  const c = { repos: repos.length, read: 0, unread: 0, unpushed: 0, unpushedCommits: 0, unpushedBranches: 0, noRemote: 0, noRepo: 0, offDefault: 0, uncommitted: 0 };
  for (const r of repos) {
    if (!r.read) { c.unread++; continue; }
    c.read++;
    if (r.noRepo) { c.noRepo++; continue; }
    if (r.noRemote) c.noRemote++;
    if ((r.unpushed || 0) > 0) { c.unpushed++; c.unpushedCommits += r.unpushed; c.unpushedBranches += r.branchesUnpushed || 0; }
    if (r.offDefault) c.offDefault++;
    if ((r.uncommitted || 0) > 0) c.uncommitted++;
  }
  return c;
}

/** One repo as a line: path, owners and counts only (pure). */
export function repoLine(r, home = os.homedir()) {
  const who = r.owners?.length ? ` (${r.owners.join(', ')})` : '';
  const p = `${showHome(r.path, home)}${who}`;
  if (!r.read) return `- ${p}: NOT READ (${r.why})`;
  if (r.noRepo) return `- ${p}: ${r.why || 'not a git repository'}`;
  const parts = [];
  if (r.noRemote) parts.push('no remote');
  if ((r.unpushed || 0) > 0) {
    const br = r.branchesUnpushed ? `${r.branchesUnpushed} local branch${r.branchesUnpushed === 1 ? '' : 'es'}` : '';
    const det = r.detachedUnpushed ? `${r.detachedUnpushed} on a detached HEAD` : '';
    parts.push(`${plural(r.unpushed, 'commit')} on no remote ref (${[br, det].filter(Boolean).join(', ')})`);
  }
  if (r.goneBranches) parts.push(`${plural(r.goneBranches, 'local branch')} whose remote branch was deleted (likely landed)`.replace('branchs', 'branches'));
  if (r.offDefault) parts.push(`checked out on ${r.offDefault}, not the default branch`);
  if ((r.uncommitted || 0) > 0) parts.push(`${plural(r.uncommitted, 'modified tracked file')}`);
  return `- ${p}: ${parts.join('; ') || 'clear'}`;
}

/** The one-line summary (pure). */
export function summaryLine(c) {
  const bits = [`${c.unpushed} with unpushed commits (${c.unpushedCommits} commits)`, `${c.noRemote} with no remote`];
  if (c.noRepo) bits.push(`${c.noRepo} not a repository`);
  if (c.unread) bits.push(`${c.unread} NOT READ`);
  bits.push(`${c.offDefault} off the default branch`, `${c.uncommitted} with modified tracked files`);
  return `repo check: ${c.repos} repos · ${bits.join(' · ')}`;
}

/** The task or comment text (pure): flagged and unread repos first, then the listed-only ones; capped. */
export function readingText(reading, home = os.homedir(), { max = MAX_TEXT } = {}) {
  const c = reading.counts;
  const head = [`${summaryLine(c)}.`, 'Ahead counts are against the last-fetched tracking refs (the check never fetches).'];
  const first = reading.repos.filter((r) => !r.read || flagged(r)).sort((a, b) => (b.unpushed || 0) - (a.unpushed || 0));
  const listed = reading.repos.filter((r) => r.read && !flagged(r) && (r.offDefault || (r.uncommitted || 0) > 0 || r.goneBranches));
  const body = [...head, '', ...(first.length ? ['Needs a push, a remote or a read:', ...first.map((r) => repoLine(r, home))] : []),
    ...(listed.length ? ['', 'Listed only (off the default branch, modified tracked files, or a branch whose remote branch was deleted):', ...listed.map((r) => repoLine(r, home))] : [])];
  let text = '';
  for (let i = 0; i < body.length; i++) {
    const next = `${text}${text ? '\n' : ''}${body[i]}`;
    if (next.length > max - 40) { text += `\n… and ${body.length - i} more line(s): node scripts/repo-watch.mjs`; break; }
    text = next;
  }
  return text;
}

/** The set that decides an episode's comments: flagged repos and what flags them (pure). */
export function flagKey(reading) {
  return reading.repos.filter(flagged).map((r) => `${fold(r.path)}:${r.noRepo ? 'x' : r.noRemote ? 'r' : 'u'}`).sort().join('|');
}

export function due({ now, cfg, state }) {
  const slot = lastWeeklySlot(now, cfg.weekday ?? 0, cfg.hour ?? 2);
  if ((state.lastRun || 0) >= slot) return false;
  return now.getTime() - (state.lastAttempt || 0) >= RETRY_MS;
}

export function readStateSync(file = STATE_FILE) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } }

/** The board card (pure). null when off. */
export function repoCard(state, cfg) {
  if (modeOf(cfg) === 'off') return null;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const base = { label: 'repos:backup', name: 'Repo backup check (weekly)', domain: 'cloud', logAvailable: false,
    schedule: `weekly ${days[cfg.weekday ?? 0]} ${String(cfg.hour ?? 2).padStart(2, '0')}:00 · never fetches` };
  if (!state?.counts) return { ...base, status: 'ok', detail: state?.lastError ? `no reading yet — ${state.lastError}` : 'no reading yet' };
  const c = state.counts;
  const amber = c.unpushed > 0 || c.noRemote > 0 || c.noRepo > 0 || c.unread > 0;
  const trend = (state.history || []).slice(-4).map((h) => h.unpushed).join(' → ');
  const top = (state.top || []).slice(0, 5).join(' · ');
  const tail = [trend && `unpushed by week: ${trend}`, top && `most: ${top}`, state.task && `#${state.task}`,
    state.lastError && `last attempt failed: ${state.lastError}`].filter(Boolean).join(' · ');
  return { ...base, status: amber ? 'warn' : 'ok', detail: `${summaryLine(c).replace(/^repo check: /, '')}${tail ? ` · ${tail}` : ''}` };
}

const TITLE = (c) => `Repo backup check: ${plural(c.unpushed, 'repo')} with unpushed commits, ${c.noRemote} with no remote${c.unread ? `, ${c.unread} not read` : ''}`;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

let busy = false;
/**
 * Poll hook. `agents` = the mesh directory (name, repo, status). `afterCreate(task)` wakes the task's owner.
 * Writes only its state file and the ledger (one task per episode, comments, a cancel when it clears).
 */
export async function maybeRepoWatch({ cfg, agents = [], ledger, now = new Date(), file = STATE_FILE, git = gitReader(),
  home = os.homedir(), record = async () => {}, afterCreate = async () => {}, force = false } = {}) {
  if (busy || modeOf(cfg) === 'off') return null;
  const state = readStateSync(file);
  if (!force && !due({ now, cfg, state })) return null;
  busy = true;
  try {
    const next = { ...state, lastAttempt: now.getTime() };
    let reading = null;
    try {
      reading = await readAll(watchList({ agents, cfg, home }), { git, now: now.getTime() });
      const c = reading.counts;
      const key = flagKey(reading);
      const text = readingText(reading, home);
      const anyFlag = reading.repos.some(flagged);
      const ep = state.episode || null;
      const live = ep?.task ? await ledger.get(ep.task) : null;
      const open = live && !['done', 'cancelled'].includes(live.status);
      if (anyFlag && (!ep || (!open && ep.key !== key))) {
        // a new episode: none yet, or the last one's task was closed and the set changed since
        const t = await ledger.create({ title: TITLE(c), requester: 'board', owner: cfg.owner || 'mission-control', priority: 'low',
          source: { via: 'repo-watch', key: `repo-watch:${dayOf(now.getTime())}` }, body: text }, now.getTime());
        if (!t.existing) await afterCreate(t);
        next.episode = { task: t.id, start: now.getTime(), key };
      } else if (ep && open && (anyFlag || c.unread) && ep.key !== key) {
        await ledger.update(ep.task, { op: 'comment', actor: 'board', text: `The set changed. ${text}`.slice(0, MAX_TEXT) }, { now: now.getTime() });
        next.episode = { ...ep, key };
      } else if (ep && !anyFlag && !c.unread) {
        // clear, and every repo read: the episode ends
        if (open && live.status === 'open') await ledger.update(ep.task, { op: 'cancel', actor: 'board', text: `cleared: ${summaryLine(c)}` }, { now: now.getTime() });
        else if (open) await ledger.update(ep.task, { op: 'comment', actor: 'board', text: `cleared: ${summaryLine(c)}` }, { now: now.getTime() });
        delete next.episode;
      }
      next.counts = c;
      next.top = reading.repos.filter((r) => (r.unpushed || 0) > 0).sort((a, b) => b.unpushed - a.unpushed).slice(0, 5)
        .map((r) => `${path.basename(r.path)} ${r.unpushed}`);
      next.history = [...(state.history || []), { at: now.getTime(), unpushed: c.unpushed, noRemote: c.noRemote, unread: c.unread }].slice(-HISTORY);
      next.lastRun = now.getTime();
      delete next.lastError;
      await record('sys', `${summaryLine(c)}${next.episode ? ` → #${next.episode.task}` : ''}`.slice(0, 300));
    } catch (e) {
      next.lastError = String(e.message).slice(0, 120);
      await record('sys', `repo check failed — ${next.lastError} (retry in 1h)`);
    }
    await writeFile(`${file}.tmp`, JSON.stringify(next, null, 1));
    await rename(`${file}.tmp`, file);
    return reading;
  } finally { busy = false; }
}
