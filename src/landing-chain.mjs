// Landing chain (#962, slice A of program #961): one owner decision for a landing in the board's own repository and
// the restart that loads it. The steps that may follow a landing are a FIXED list in this file; the board decides at
// filing whether a merge row carries them (`profileFor`), never the caller (a gate record is written only by the
// board's gate service). The row says in plain words what the approval also covers.
//
// Two kinds of row, fixed at filing (`followUps.mode`):
//   observe  (PR 1) the board READS each step and records what it would do (`followup` events, `would: true`). It
//            fetches nothing, pulls nothing and restarts nothing.
//   on       (PR 2) the board RUNS the steps: waits for main's CI on the merge commit, fetches and fast-forwards the
//            live checkout, checks the new code loads, restarts itself, and reads the version back in the new process.
//            Only while the switch still reads `on`; a stop ends the chain and the old way (Mission Control's restart
//            row) takes over. Design rules (1-9, A1-A8), all honoured here:
//   1. a merge auto-approved under a program go gets no profile; a chain runs only on the owner's own decision;
//   2. the row records the mode it was filed under; a row filed under observe never runs a step (the ledger refuses);
//   3. the PR's base is the configured branch, at filing and again when the merge is read back;
//   4. the pull names tracked changes outside ALLOWED_DIRTY and untracked or ignored files in code folders (names only),
//      before the move, after it, just before the restart (A1) and in the new process (A5);
//   5. git runs bare: an argument array, no GIT_* in its environment, hooks and fsmonitor off, no optional locks, no
//      autostash;
//   6. the pointer the new process reads is never authority: every word of it is checked against the ledger, the
//      receipt chain and GitHub, and it is removed in every outcome;
//   7. no restart while single-use state lives in memory or the board is typing into a pane (busyReasons, A3);
//   8. who is told: the merging agent and Mission Control (done, superseded); plus the owner's desk on a stop;
//   A2. everything the new process needs is on disk before the exit; A4. a start check of the new code first;
//   A6. a later landing on top is told truthfully (superseded by its own chain, or a stop that says no chain carries it);
//   A7. the exit is reachable only from the restart step below (a test reads the source).
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { readChild } from './gate-integrity.mjs';
import { writePrivate } from './private-file.mjs';

export const PROFILE = 'board-landing';
/** What may follow a landing, in order. Nothing else ever rides on a merge approval. */
export const LANDING_FOLLOW_UPS = Object.freeze(['merged', 'ci', 'pull', 'restart', 'version']);
export const MODES = Object.freeze(['off', 'observe', 'on']);

// ── #993: a change to a deploy-on-push app as ONE owner decision (steps A1-A7 below)
// The profile rides on the PUSH row of a branch of the configured repository, offered only when Mission Control has a
// read stamp for exactly that head (A1). This build is OBSERVE only: readings, every row as today (the merge keeps its
// own row); the switch to on is the owner's own row after a week of readings.
// The id is a name only, kept as first written: it is part of gate digests and receipt lines already recorded.
export const APP_PROFILE = 'acc-change';
/** The app chain's steps, in order (twin: APP_STEPS in src/gate-ledger.mjs, a test pins them equal). */
export const APP_FOLLOW_UPS = Object.freeze(['pushed', 'checks', 'merged', 'deploy']);
/** A2: the run-out from the release of the push, as other grants (MC: 2 h, not 24). */
export const APP_RUN_OUT_MS = 2 * 3600e3;
/** After the would-release reading, how long the merged and deploy readings keep watching for the owner's own merge. */
export const APP_READ_WINDOW_MS = 24 * 3600e3;
/** A5: kinds never released by the chain, by path (a PR that edits its own checks is never released by them). */
export const APP_EXCLUDED = Object.freeze([
  [/(^|\/)database\/migrations\//i, 'a migration'], [/\.sql$/i, 'SQL'],
  [/(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.dockerignore)$/i, 'a container file'],
  [/(^|\/)\.env[^/]*$/i, 'an env file'], [/^\.github\//i, 'CI or check config'],
  [/(^|\/)(jest|vitest|playwright)\.config\.[cm]?[jt]s$|(^|\/)\.eslintrc[^/]*$|(^|\/)eslint\.config\.[cm]?[jt]s$|(^|\/)tsconfig[^/]*\.json$/i, 'CI or check config'],
  [/(^|\/)vercel\.json$/i, 'vercel config'], [/(^|\/)next\.config\.[cm]?[jt]s$/i, 'next config'],
  [/(^|\/)package\.json$/i, 'a package manifest'], [/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i, 'a lock file'],
]);
const SHA40 = /^[0-9a-f]{40}$/i;
const SLUG = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
export const appMode = (cfg) => chainMode(cfg?.app);
/** The branch a push refspec sends (`task/x`, `HEAD:task/x`, `refs/heads/task/x`); null for anything else (pure). */
export function pushedBranch(name) {
  const s = String(name || '').trim();
  if (!s || /\s/.test(s)) return null;                                   // one ref only
  const dst = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
  const b = dst.replace(/^\+/, '').replace(/^refs\/heads\//, '');
  return BRANCH.test(b) && !b.startsWith('refs/') && b !== 'HEAD' ? b : null;
}
/**
 * The app profile for a push row, or null (pure). A1: only when Mission Control stamped a read of exactly this head
 * (`stamps` = the task's `mc_reads`, newest last). The stamp's base is the main the head was read against (M).
 * This build files every profile row under observe, whatever the switch says beyond off.
 */
export function appProfileFor({ cls, ref, slug, stamps = [], cfg }) {
  const c = cfg?.app;
  if (appMode(cfg) === 'off' || cls !== 'push' || !c || !SLUG.test(String(c.repo || ''))) return null;
  if (!ref || ref.kind !== 'push' || !SHA40.test(String(ref.head || '')) || !slug || lower(slug) !== lower(c.repo)) return null;
  const branch = pushedBranch(ref.name);
  if (!branch || branch === branchOf(cfg)) return null;                  // a push to main itself is never a change branch
  // the NEWEST stamp for this head decides, and it must say accepted (MC's 994 note); sent_back = today's row
  const st = [...(stamps || [])].reverse().find((s) => s && lower(s.head) === lower(ref.head));
  if (!st || st.verdict !== 'accepted' || !SHA40.test(String(st.base || ''))) return null;
  return { profile: APP_PROFILE, mode: 'observe', repo: c.repo, branch, head: lower(ref.head), base: lower(st.base) };
}
/** A5: the excluded kinds among a PR's changed files → [{ path, kind }] (pure). */
export function appExcluded(files, extra = []) {
  // `extra` = the app's own folders, from the settings: [{ dir: 'services/mailer', kind: 'the mail service' }]
  const own = (Array.isArray(extra) ? extra : []).filter((x) => x && typeof x.dir === 'string' && /^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}$/.test(x.dir) && !x.dir.split('/').includes('..'))
    .map((x) => [new RegExp(`(^|/)${x.dir.replace(/\/+$/, '').replace(/[.]/g, '\\.')}/`, 'i'), String(x.kind || x.dir)]);
  const rules = [...APP_EXCLUDED, ...own];
  const out = [];
  for (const f of files || []) { const p = String(f?.path ?? f ?? ''); const hit = rules.find(([re]) => re.test(p)); if (hit) out.push({ path: p, kind: hit[1] }); }
  return out;
}
/**
 * A3 + A7: every named check on the head (check runs matched by name prefix, commit statuses by context), the NEWEST
 * run of each deciding. → { ok, pending: [names], bad: [names], missing: [names] } (pure). A missing named check is a
 * refusal, never a pass.
 */
export function appChecks({ runs = [], statuses = [] }, { checks = [], contexts = [] } = {}) {
  const newest = (xs, at) => [...xs].sort((a, b) => String(at(b) || '').localeCompare(String(at(a) || '')))[0];
  const pending = []; const bad = []; const missing = [];
  for (const name of checks) {
    const mine = runs.filter((r) => String(r.name || '').startsWith(name));
    if (!mine.length) { missing.push(name); continue; }
    const r = newest(mine, (x) => x.started_at || x.completed_at);
    if (r.status !== 'completed') pending.push(name);
    else if (r.conclusion !== 'success') bad.push(`${name} ${r.conclusion}`);
  }
  for (const ctx of contexts) {
    const mine = statuses.filter((s) => s.context === ctx);
    if (!mine.length) { missing.push(ctx); continue; }
    const s = newest(mine, (x) => x.updated_at || x.created_at);
    if (s.state === 'pending') pending.push(ctx);
    else if (s.state !== 'success') bad.push(`${ctx} ${s.state}`);
  }
  return { ok: !pending.length && !bad.length && !missing.length, pending, bad, missing };
}
/** The owner's row for an app observe profile (the same words as APP_FOLLOW_UP_TEXT in public/decide.js; a test pins it). */
export const APP_ROW_TEXT = 'The board will read whether this change\'s merge could be released without a second row (every check green on this head, main not moved since Mission Control\'s read, no excluded files) and run none of it: the merge keeps its own row.';
/** A6: the exact pinned call the agent would be woken to run (the board's words). */
export const appMergeCall = (repo, number, head) => `gh pr merge ${Number(number)} --repo ${repo} --squash --match-head-commit ${head}`;
/** Released app profile rows whose readings are not finished (pure). */
export function openAppChains(tasks, { now = Date.now() } = {}) {
  const out = [];
  for (const t of tasks) for (const g of t.gates || []) {
    if (g.followUps?.profile !== APP_PROFILE || g.status !== 'executed') continue;
    const f = g.followups || [];
    if (f.some((x) => !x.ok) || f.length >= APP_FOLLOW_UPS.length) continue;
    const age = now - Date.parse(g.executed_at);
    const checked = f.find((x) => x.step === 'checks');
    if (!checked && !(age < APP_RUN_OUT_MS + 10 * 60e3)) continue;          // the run-out step is written; then it ends
    if (checked && !(now - Date.parse(checked.at) < APP_READ_WINDOW_MS + 10 * 60e3)) continue;
    out.push({ task: t, gate: g, next: APP_FOLLOW_UPS[f.length] });
  }
  return out.sort((a, b) => Date.parse(a.gate.executed_at) - Date.parse(b.gate.executed_at));
}
/**
 * The tracked files that may differ from the merged commit in the live checkout: EXACT names (MC's read of PR 1). The
 * mesh directory and its switches (the board writes them), the owner's rules file and its rendered text (changed by
 * held rows), the resident's state file. Every other tracked change stops the pull, the registry included
 * (overlay/config/jobs.mjs holds every switch the restart would load).
 * What the board loads at start that is NOT in the commit: data/secrets.env, data/local.env (ignored), the files above,
 * and overlay/config/local.json when present (mergeLocal; not ignored, so it shows untracked and blocks below).
 */
export const ALLOWED_DIRTY = Object.freeze(['overlay/config/agents.json', 'overlay/config/mesh.json', 'overlay/POLICY.md', 'overlay/policy.json', '.claude/RESIDENT-STATE.md']);
/** An untracked OR ignored file here is code or settings the restart would load beside the merged commit. */
export const CODE_UNTRACKED = Object.freeze([/^src\//, /^scripts\//, /^public\//, /^overlay\//, /^config\//, /^[^/]+\.(mjs|js)$/, /^node_modules\//]);
/** The status read every dirty check uses: untracked files listed one by one, ignored ones by the matching pattern. */
export const STATUS_ARGS = Object.freeze(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']);
/** How long the board may wait for a quiet moment before a restart, and for each settle step before the exit. */
export const BUSY_WAIT_MS = 2 * 60e3;
export const SETTLE_MS = 10e3;
/** pick 1 (MC's cap): the longest the chain waits for this poll's outbox drain before it reads busy as before. */
export const DRAIN_WAIT_MS = 60e3;
/** Wait for a promise to settle, at most `ms`. → true when it settled, false when the cap came first (pure but for time). */
export async function settleWithin(p, ms) {
  let done = false; let timer = null;
  const settled = Promise.resolve(p).then(() => { done = true; }, () => { done = true; });
  const cap = new Promise((r) => { timer = setTimeout(r, ms); });     // cleared below: it never outlives the wait
  await Promise.race([settled, cap]);
  clearTimeout(timer);
  return done;
}
/** The new process's version step: the GitHub read is tried on this many polls before the chain stops. */
export const VERSION_TRIES = 10;
export const WAY_ON = 'Mission Control files the restart row';

export const ROW_TEXT = Object.freeze({
  on: 'Approving this also: wait for main\'s CI (test and gate) on the merge commit, fast-forward the live checkout to it, restart the board, read the version back. It stops at the first failure and tells you and Mission Control.',
  observe: 'The board will read what it would do after this landing (CI, pull, restart) and run none of it: Mission Control still files the restart row.',
});

/** SETTINGS.landingChain → 'off' | 'observe' | 'on'. */
export function chainMode(cfg) {
  const m = typeof cfg === 'string' ? cfg : cfg?.mode;
  return MODES.includes(m) ? m : 'off';
}

const lower = (s) => String(s || '').toLowerCase();
/**
 * The profile a merge row carries, or null. Every condition must hold; the inputs are the board's own reads.
 *   cls, ref    the gate as filed (ref from the PR read: kind pr, repo, head; never pinnedOnly)
 *   prBase      the PR's base branch as read
 *   alone       the gh call is the whole command (landingAlone)
 *   auto        the row is being auto-approved under a program go (condition 1: never)
 *   liveSlug    the live checkout's origin repository
 */
export function profileFor({ cls, ref, prBase, alone, auto = false, liveSlug, cfg }) {
  const mode = chainMode(cfg);
  if (mode === 'off' || auto || cls !== 'merge' || !alone) return null;
  if (!ref || ref.kind !== 'pr' || ref.pinnedOnly || !ref.head || !ref.repo || !Number(ref.number)) return null;
  if (!liveSlug || lower(ref.repo) !== lower(liveSlug)) return null;
  if (!prBase || prBase !== branchOf(cfg)) return null;
  return { profile: PROFILE, mode };
}
export const branchOf = (cfg) => (typeof cfg?.branch === 'string' && /^[A-Za-z0-9._/-]{1,100}$/.test(cfg.branch) ? cfg.branch : 'main');

// ── git and gh, bare ─────────────────────────────────────────────────────────
/** The environment a chain child gets: the board's, minus every GIT_* name (condition 5). */
export function bareEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_/i.test(k)));
}
/** git's own arguments in front of every chain call: no hooks, no fsmonitor, no optional locks. */
export const GIT_BARE = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '--no-optional-locks']);
function bareRun(cmd, args, { timeout, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout, cwd, env: bareEnv(), killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (!err) return resolve({ out, code: 0, killed: false });
      resolve({ out: String(out || ''), code: typeof err.code === 'number' ? err.code : null, killed: err.killed || typeof err.code !== 'number' });
    });
  });
}
export const gitArgs = (args) => [...GIT_BARE, ...args];
/** The live checkout's origin URL, read bare (null when unread). The caller turns it into owner/name. */
export async function originUrl(liveRoot, { run = bareRun } = {}) {
  const r = await readChild('git', gitArgs(['remote', 'get-url', 'origin']), { limitMs: 3000, label: 'landing chain', cwd: liveRoot, run });
  return r.code === 0 ? r.out.trim() || null : null;
}
/** owner/name of a GitHub address (https or ssh), or null (pure). */
export function slugOfUrl(u) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(u || '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The status read (STATUS_ARGS) → { blocking: [names], allowed: n } (condition 4; ignored entries too, MC's Q1). */
export function readDirty(z) {
  const blocking = []; let allowed = 0;
  const parts = String(z || '').split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const x = parts[i]; const st = x.slice(0, 2); const name = x.slice(3);
    if (st[0] === 'R' || st[0] === 'C') i += 1;          // a rename or copy carries its old name as the next entry
    if (st === '??' || st === '!!') {
      if (/(^|\/)\.DS_Store$/.test(name)) continue;
      if (CODE_UNTRACKED.some((re) => re.test(name))) blocking.push(name);
      continue;
    }
    if (ALLOWED_DIRTY.includes(name)) allowed += 1; else blocking.push(name);
  }
  return { blocking, allowed };
}
const names = (list) => `${list.slice(0, 6).join(', ')}${list.length > 6 ? ` and ${list.length - 6} more` : ''}`;

const sha7 = (s) => String(s || '').slice(0, 7);
/** Whose decision the row carries (condition 1): the owner's own, or something else (named). */
// The owner's own = decided on the board, or a recorded or typed answer he confirmed there (proposal.confirmed_at).
// A pane answer recorded by someone else and never confirmed (paneAnswers 'direct') carries the owner's name with no
// click of his: not his own. A typed approval decided directly (tripwire 'agent'): the board cannot tell who typed it.
export function decisionOf(g, ownerId) {
  if (g.via === 'standing') return { owner: false, why: `auto-approved under program go ${g.go || ''}`.trim() };
  if (g.decision !== 'approve') return { owner: false, why: `decision ${g.decision || 'none'}` };
  if (g.decided_by !== ownerId) return { owner: false, why: `decided by ${g.decided_by || 'nobody'}` };
  if (g.proposal?.confirmed_at) return { owner: true, why: 'the owner confirmed a recorded answer on the board' };
  if (g.recorded_by) return { owner: false, why: `recorded by ${g.recorded_by}, not confirmed by the owner` };
  if (g.via !== 'board') return { owner: false, why: `decided via ${g.via || 'unknown'}, not on the board` };
  return { owner: true, why: 'the owner\'s own (board)' };
}

/** The merge sha a chain recorded at its `merged` step, or null. */
export const mergedSha = (g) => (g.followups || []).find((x) => x.step === 'merged' && x.ok)?.sha || null;

/**
 * The merge gates whose chain is not finished: profile, released, not older than maxAgeH, no stop, not superseded, no
 * restart or version step yet. Oldest `executed_at` first (A6: the next chain is the oldest one open).
 */
export function openChains(tasks, { now = Date.now(), maxAgeH = 2 } = {}) {
  const out = [];
  for (const t of tasks) for (const g of t.gates || []) {
    if (g.followUps?.profile !== PROFILE || g.status !== 'executed') continue;
    if (!(now - Date.parse(g.executed_at) < maxAgeH * 3600e3)) continue;
    const f = g.followups || [];
    if (f.some((x) => !x.ok || x.superseded) || f.some((x) => x.step === 'restart' || x.step === 'version')) continue;
    out.push({ task: t, gate: g, next: LANDING_FOLLOW_UPS[f.length] });
  }
  return out.sort((a, b) => Date.parse(a.gate.executed_at) - Date.parse(b.gate.executed_at));
}

/**
 * MC's P3: rows filed under on whose chain did not finish within maxAgeH (the board was down, a poll stalled) and that
 * hold no stop yet. Each gets ONE stop at its next step, so an "approving this also" never ends in silence.
 */
export function agedOnChains(tasks, { now = Date.now(), maxAgeH = 2 } = {}) {
  const out = [];
  for (const t of tasks) for (const g of t.gates || []) {
    if (g.followUps?.profile !== PROFILE || g.followUps.mode !== 'on' || g.status !== 'executed') continue;
    if (now - Date.parse(g.executed_at) < maxAgeH * 3600e3) continue;
    const f = g.followups || [];
    if (f.some((x) => !x.ok || x.superseded) || f.some((x) => x.step === 'version')) continue;
    out.push({ task: t, gate: g, next: LANDING_FOLLOW_UPS[f.length] });
  }
  return out;
}

/**
 * MC's P1: does the receipt chain back this gate record? The runner acts on it, so the ledger alone is not enough:
 * the chain's own verification of the task shows no difference for the gate (or for the file), the gate is not flagged
 * changed outside a decision, and the chain holds an APPROVAL line for it that came from a decision ('approved'; a
 * program go writes 'auto-approved'). The digest covers id, cls, cmdHash, agent, requested_at, status, decision,
 * decided_by, decided_at, via, recorded_by, expires_at, executed_at and the follow-up step; NOT followUps.mode (said in
 * the plan: adding it to the digest is a gate change of its own). → { ok, why }
 */
export async function receiptBacking(rc, task, g) {
  if (!rc || typeof rc.verify !== 'function') return { ok: false, why: 'the receipt chain is not available' };
  if (rc.mode && rc.mode !== 'on') return { ok: false, why: `the receipt chain is ${rc.mode}, not on` };
  const v = await rc.verify([task], { only: task.id }).catch((e) => ({ problems: [{ why: e.message }] }));
  const p = (v.problems || []).find((x) => x.gate == null || x.gate === g.id);
  if (p) return { ok: false, why: p.why };
  if ((rc.flagged?.() || []).some((x) => x.task === Number(task.id) && x.gate === g.id)) return { ok: false, why: 'flagged: changed outside a decision' };
  const a = rc.approvalLine?.(task.id, g.id);
  if (!a) return { ok: false, why: 'the chain holds no approval line for it' };
  if (a.event !== 'approved') return { ok: false, why: `its approval line is ${a.event || 'unnamed'}, not a decision` };
  return { ok: true, why: `approval line ${a.seq}` };
}

/**
 * MC's A4 (and P8): scripts/start-check.mjs from the checkout, in a child with a bare environment (PATH = the Node
 * folder + system folders, HOME; no GIT_*, no NODE_OPTIONS), limitMs. → { ok, detail }
 */
export function runStartCheck(liveRoot, { limitMs = 10000, node = process.execPath, home = process.env.HOME || '' } = {}) {
  return new Promise((resolve) => {
    const env = { PATH: `${path.dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home };
    execFile(node, [path.join(liveRoot, 'scripts', 'start-check.mjs')], { cwd: liveRoot, env, timeout: limitMs, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (err, out, errOut) => resolve(err
        ? { ok: false, detail: err.killed ? `no answer in ${Math.round(limitMs / 1000)} s` : String(errOut || err.message || '').trim().split('\n')[0] || 'failed' }
        : { ok: true, detail: String(out).trim() }));
  });
}

/** The pointer the restart leaves for the new process (condition 6): a pointer, never authority (pure check). */
export function pointerProblem(p, { tasks, ownerId, now = Date.now(), maxAgeH = 2 }) {
  if (!p || typeof p !== 'object') return 'the pointer is not readable';
  if (!Number(p.task) || !/^g\d{1,4}$/.test(String(p.gate)) || !/^[0-9a-f]{40}$/.test(String(p.sha))) return 'the pointer names no task, gate or sha';
  if (!(now - Date.parse(p.at) < maxAgeH * 3600e3)) return 'the pointer is older than 2 h';
  const t = tasks.find((x) => x.id === Number(p.task));
  const g = t?.gates?.find((x) => x.id === p.gate);
  if (!g) return `no gate ${p.gate} on #${p.task}`;
  if (g.followUps?.profile !== PROFILE || g.followUps.mode !== 'on') return `${p.gate} was not filed under on`;
  if (!decisionOf(g, ownerId).owner) return `${p.gate} was not the owner's own decision`;
  const f = g.followups || [];
  const want = ['merged', 'ci', 'pull', 'restart'];
  if (f.length !== want.length || f.some((x, i) => x.step !== want[i] || !x.ok || x.would || x.superseded)) return `${p.gate}'s receipts do not reach the restart`;
  if (mergedSha(g) !== p.sha) return `the pointer's sha is not ${p.gate}'s merge commit`;
  return null;
}

/**
 * The board's chain. pass() runs once per poll. Rows filed under observe get readings (PR 1, every open one); rows filed
 * under on get steps, ONE chain at a time, the oldest first. A step with no answer yet (CI running, the board busy)
 * records nothing and is read again on the next poll.
 *
 * Injected by the server (tests pass fakes; none of them is ever called with text from an agent):
 *   liveSlug()        the live checkout's origin slug read at start
 *   integrityNow()    → 'current' | other state: one forced read of the gate integrity check
 *   keepAlive()       → true when the board's own LaunchAgent has KeepAlive true
 *   startCheck(sha)   → { ok, detail }: scripts/start-check.mjs from the checkout, in a bare child (A4)
 *   receipts          { settled(), file } of the receipt chain (A2)
 *   ledgerIdle(), outboxIdle()   promises for the writes queued so far (A2)
 *   closeServer()     stop taking connections, answer what is in flight; → reopen() (A2)
 *   exit(code)        the board ending itself; called ONLY in restartOn below (A7)
 *   tell({ kind, task, gate, agent, text })   kind done | superseded | stop
 *   commit, bootId    this process's commit and boot id (the version step)
 */
export function createLandingChain({ ledger, liveRoot, cfg = {}, ownerId = 'owner', label = '', env = process.env,
  busyReasons = () => [], recordEvent = async () => {}, afterTaskChange = async () => {}, run = bareRun, now = () => Date.now(), log = console.log,
  liveSlug = () => null, integrityNow = async () => 'unread', keepAlive = async () => false, startCheck = async () => ({ ok: false, detail: 'no start check' }),
  receipts = null, ledgerIdle = async () => {}, outboxIdle = async () => {}, closeServer = async () => ({ reopen: async () => {} }), exit = null,
  pointerFile = null, tell = async () => {}, commit = null, bootId = null, demo = false, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), settleMs = SETTLE_MS,
  modeCovered = () => false, drainWaitMs = DRAIN_WAIT_MS } = {}) {
  // values or functions (the server knows its boot id and commit only after this is built)
  const bootOf = () => (typeof bootId === 'function' ? bootId() : bootId);
  const commitOf = async () => (typeof commit === 'function' ? commit() : commit);
  const mode = () => chainMode(cfg);
  const branch = branchOf(cfg);
  const workflow = typeof cfg.workflow === 'string' ? cfg.workflow : 'ci.yml';
  const jobs = Array.isArray(cfg.jobs) && cfg.jobs.length ? cfg.jobs.map(String) : ['test', 'gate'];
  const ciLimitMin = Number(cfg.ciLimitMinutes) || 45;
  const read = (cmd, args, limitMs = 10000) => readChild(cmd, args, { limitMs, label: 'landing chain', cwd: liveRoot, run, log });
  const git = (args, limitMs = 5000) => read('git', gitArgs(args), limitMs);
  const busySince = new Map();          // gate key → first time the restart found the board busy (in memory: a restart clears it)
  let busy = null;
  let version = null;                   // { pointer, tries } while the new process's version step is pending
  let deaf = null;                      // MC's P4: { closed, since, toldAt } while the board could not listen again

  /** MC's P4: listen again after a restart that did not happen: three tries a second apart; else told, and tried every poll. */
  async function relisten(closed) {
    for (let i = 0; i < 3; i++) {
      try { await closed.reopen(); deaf = null; return true; }
      catch (e) { log(`${new Date(now()).toISOString()} [landing-chain] listen again failed (${i + 1}/3): ${e.message}`); }
      if (i < 2) await sleep(1000);
    }
    deaf = { closed, since: now(), toldAt: 0 };
    await tellDeaf();
    return false;
  }
  async function relistenOnce() {
    try { await deaf.closed.reopen(); deaf = null; recordEvent('sys', 'landing chain: the board listens again').catch(() => {}); return true; }
    catch { return false; }
  }
  async function tellDeaf() {
    if (!deaf || now() - deaf.toldAt < 10 * 60e3) return;    // at most one notice per 10 min
    deaf.toldAt = now();
    const text = 'The board is running but not listening (a landing restart did not happen and it could not listen again); restart it.';
    recordEvent('error', `landing chain: ${text}`).catch(() => {});
    await tell({ kind: 'deaf', task: null, gate: null, agent: null, text }).catch(() => {});
  }

  async function record(t, g, step, ok, detail, extra = {}) {
    const would = g.followUps?.mode !== 'on';
    const u = await ledger.update(t.id, { op: 'gate_event', actor: 'board', gate: g.id, event: 'followup',
      followup: { step, ok, would, detail: String(detail).slice(0, 200), ...extra } }, { gateSystem: true });
    await afterTaskChange(u.task, u, 'board');
    const tag = would ? 'landing chain (observe)' : 'landing chain';
    recordEvent(!would && !ok ? 'error' : 'sys', `${tag}: #${t.id} ${g.id} ${step} ${extra.superseded ? `superseded by ${extra.superseded}` : ok ? 'ok' : 'STOP'}: ${String(detail).slice(0, 140)}`).catch(() => {});
    if (!would && !ok) {
      const way = step === 'merged' || step === 'ci' ? 'nothing ran; the landing stands as merged, and ' + WAY_ON : WAY_ON;
      await tell({ kind: 'stop', task: t.id, gate: g.id, agent: g.agent, step, text: `#${t.id} ${g.id}: the landing chain stopped at ${step}: ${String(detail).slice(0, 200)}. ${way}.` }).catch(() => {});
    }
    return u;
  }
  const stop = (t, g, step, detail, extra) => record(t, g, step, false, detail, extra);

  // ── the shared steps (a reading or a step by the row's filed mode) ──
  async function merged(t, g) {
    const r = await read('gh', ['pr', 'view', String(g.ref.number), '-R', g.ref.repo, '--json', 'state,mergeCommit,baseRefName,headRefOid']);
    if (r.code !== 0) return stop(t, g, 'merged', `the PR could not be read${r.ranOut ? ' (ran out)' : ''}`);
    let j; try { j = JSON.parse(r.out); } catch { return stop(t, g, 'merged', 'the PR read was not JSON'); }
    const sha = j.mergeCommit?.oid || null;
    const who = decisionOf(g, ownerId);
    if (j.state !== 'MERGED' || !sha) return stop(t, g, 'merged', `the PR is ${String(j.state || 'unknown').toLowerCase()}, not merged`);
    if (lower(j.headRefOid) !== lower(g.ref.head)) return stop(t, g, 'merged', `merged head ${sha7(j.headRefOid)} is not the approved head ${sha7(g.ref.head)}`);
    if (j.baseRefName !== branch) return stop(t, g, 'merged', `base ${j.baseRefName} is not ${branch}`);
    if (!who.owner) return stop(t, g, 'merged', `merged at ${sha7(sha)}, but the decision is not the owner's own (${who.why}): no chain`, { sha });
    return record(t, g, 'merged', true, `merged at ${sha7(sha)} into ${branch}; decision ${who.why}`, { sha });
  }
  async function ci(t, g, sha) {
    // the NEWEST run for the commit decides; not completed (queued, running, or re-run after a failure) = read again
    const r = await read('gh', ['run', 'list', '-R', g.ref.repo, '--commit', sha, '--workflow', workflow, '--event', 'push', '--json', 'databaseId,status,conclusion', '--limit', '5']);
    const late = now() - Date.parse(g.executed_at) > ciLimitMin * 60e3;
    let runs = []; try { runs = r.code === 0 ? JSON.parse(r.out) : []; } catch { runs = []; }
    const run1 = runs[0];
    if (!run1 || run1.status !== 'completed') return late ? stop(t, g, 'ci', `no finished ${workflow} run on ${sha7(sha)} in ${ciLimitMin} min`) : null;
    if (run1.conclusion === 'cancelled') return stop(t, g, 'ci', `run ${run1.databaseId} was cancelled`);
    const v = await read('gh', ['run', 'view', String(run1.databaseId), '-R', g.ref.repo, '--json', 'jobs']);
    let got = []; try { got = v.code === 0 ? JSON.parse(v.out).jobs || [] : []; } catch { got = []; }
    const by = Object.fromEntries(got.map((x) => [x.name, x.conclusion]));
    const bad = jobs.filter((n) => by[n] !== 'success');
    return bad.length ? stop(t, g, 'ci', `run ${run1.databaseId}: ${bad.map((n) => `${n} ${by[n] || 'missing'}`).join(', ')}`)
      : record(t, g, 'ci', true, `run ${run1.databaseId}: ${jobs.join(' and ')} success`);
  }

  // ── #993: the app chain's readings (observe: every row as today; nothing pushed, merged or woken) ──
  const appCfg = () => cfg.app || {};
  const ghJson = async (args) => { const r = await read('gh', args); if (r.code !== 0) return { err: r.ranOut ? 'ran out' : `gh exit ${r.code}` }; try { return { j: JSON.parse(r.out) }; } catch { return { err: 'not JSON' }; } };
  const ranOut = (g) => now() - Date.parse(g.executed_at) >= APP_RUN_OUT_MS;
  async function appPr(g, state = 'open') {
    const l = await ghJson(['pr', 'list', '-R', g.followUps.repo, '--head', g.followUps.branch, '--state', state, '--json', 'number', '--limit', '5']);
    if (l.err) return { err: l.err };
    const n = (l.j || []).map((x) => x.number).sort((a, b) => b - a)[0];
    if (!n) return { none: true };
    const v = await ghJson(['pr', 'view', String(n), '-R', g.followUps.repo, '--json', 'number,state,headRefOid,baseRefName,mergeStateStatus,files,mergeCommit,mergedAt']);
    return v.err ? { err: v.err } : { pr: v.j };
  }
  async function appPushed(t, g) {
    const fu = g.followUps;
    const b = await ghJson(['api', `repos/${fu.repo}/branches/${encodeURIComponent(fu.branch)}`]);
    const sha = lower(b.j?.commit?.sha);
    if (sha === fu.head) return record(t, g, 'pushed', true, `${fu.branch} is at ${sha7(fu.head)} on ${fu.repo}`);
    if (sha && sha !== fu.head) return stop(t, g, 'pushed', `${fu.branch} is at ${sha7(sha)}, not the read head ${sha7(fu.head)}`);
    return ranOut(g) ? stop(t, g, 'pushed', `${fu.branch} not read on the remote within 2 h (${b.err || 'no branch'})`) : null;
  }
  async function appChecksReading(t, g) {
    const fu = g.followUps; const c = appCfg();
    const p = await appPr(g);
    if (p.err || p.none) return ranOut(g) ? stop(t, g, 'checks', `would not release: ${p.none ? `no open PR from ${fu.branch}` : `the PR was not read (${p.err})`} within 2 h`) : null;
    const pr = p.pr;
    if (lower(pr.headRefOid) !== fu.head) return stop(t, g, 'checks', `would not release: PR ${pr.number} head ${sha7(pr.headRefOid)} is not the read head ${sha7(fu.head)}`);
    if (pr.baseRefName !== branch) return stop(t, g, 'checks', `would not release: PR ${pr.number} base is ${pr.baseRefName}, not ${branch}`);
    const ex = appExcluded(pr.files || [], appCfg().excluded);
    if (ex.length) return stop(t, g, 'checks', `would not release: PR ${pr.number} changes ${[...new Set(ex.map((x) => x.kind))].join(', ')} (${ex.slice(0, 3).map((x) => x.path).join(', ')}${ex.length > 3 ? ' …' : ''})`);
    const m = await ghJson(['api', `repos/${fu.repo}/commits/${branch}`, '--jq', '{sha: .sha}']);
    const tip = lower(m.j?.sha);
    if (tip && tip !== fu.base) return stop(t, g, 'checks', `would not release: ${branch} moved from ${sha7(fu.base)} to ${sha7(tip)} since Mission Control's read`);
    const runs = await ghJson(['api', `repos/${fu.repo}/commits/${fu.head}/check-runs?per_page=100`, '--jq', '[.check_runs[] | {name, status, conclusion, started_at, completed_at}]']);
    const sts = await ghJson(['api', `repos/${fu.repo}/commits/${fu.head}/statuses?per_page=100`, '--jq', '[.[] | {context, state, created_at, updated_at}]']);
    if (!tip || runs.err || sts.err) return ranOut(g) ? stop(t, g, 'checks', `would not release: ${!tip ? `${branch} not read` : 'the checks were not read'} within 2 h`) : null;
    const v = appChecks({ runs: runs.j || [], statuses: sts.j || [] }, { checks: c.checks || [], contexts: c.contexts || [] });
    if (v.bad.length) return stop(t, g, 'checks', `would not release: ${v.bad.join(', ')} on ${sha7(fu.head)}`);
    const clean = pr.mergeStateStatus === 'CLEAN';
    if (!v.ok || !clean) {
      if (!ranOut(g)) return null;                                        // pending or not started: read again next pass
      return stop(t, g, 'checks', `would not release: run out after 2 h (${[...v.pending.map((n) => `${n} pending`), ...v.missing.map((n) => `${n} missing`), ...(clean ? [] : [`PR ${String(pr.mergeStateStatus || 'unknown').toLowerCase()}`])].join(', ')})`);
    }
    // A6: under on the agent would get ONE wake (kind landing) naming this call; observe records it only
    return record(t, g, 'checks', true, `would release now and wake ${g.agent}: ${appMergeCall(fu.repo, pr.number, fu.head)}`);
  }
  async function appMerged(t, g) {
    const fu = g.followUps;
    const checked = (g.followups || []).find((x) => x.step === 'checks');
    const p = await appPr(g, 'all');
    const pr = p.pr;
    const late = now() - Date.parse(checked?.at || g.executed_at) >= APP_READ_WINDOW_MS;
    if (!pr || pr.state === 'OPEN') return late ? stop(t, g, 'merged', 'not merged within 24 h of the would-release reading') : null;
    if (pr.state !== 'MERGED' || !SHA40.test(String(pr.mergeCommit?.oid || ''))) return stop(t, g, 'merged', `PR ${pr.number} is ${String(pr.state).toLowerCase()}`);
    const mins = checked ? Math.round((Date.parse(pr.mergedAt) - Date.parse(checked.at)) / 60e3) : null;
    const same = lower(pr.headRefOid) === fu.head;
    return record(t, g, 'merged', same, `PR ${pr.number} merged at ${sha7(pr.mergeCommit.oid)} by its own row${mins != null ? `, ${mins} min after the would-release reading` : ''}${same ? '' : `; merged head ${sha7(pr.headRefOid)} is NOT the read head`}`, { sha: lower(pr.mergeCommit.oid) });
  }
  async function appDeploy(t, g, sha) {
    const fu = g.followUps; const ctx = appCfg().deployContext || 'Vercel';
    const sts = await ghJson(['api', `repos/${fu.repo}/commits/${sha}/statuses?per_page=100`, '--jq', '[.[] | {context, state, created_at, updated_at}]']);
    const mine = (sts.j || []).filter((s) => s.context === ctx).sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    const merged = (g.followups || []).find((x) => x.step === 'merged');
    const late = now() - Date.parse(merged?.at || g.executed_at) >= 60 * 60e3;
    if (!mine.length || mine[0].state === 'pending') return late ? stop(t, g, 'deploy', `no finished ${ctx} status on ${sha7(sha)} within 1 h of the merge`) : null;
    return mine[0].state === 'success' ? record(t, g, 'deploy', true, `${ctx} ${mine[0].state} on ${sha7(sha)} at ${String(mine[0].updated_at || '').slice(11, 16)}Z (the agent posts its alias read-back as today)`)
      : stop(t, g, 'deploy', `${ctx} ${mine[0].state} on ${sha7(sha)}`);
  }

  /** Branch, HEAD and the dirty list of the live checkout, or { problem }. */
  async function tree() {
    const head = await git(['rev-parse', 'HEAD']);
    const br = await git(['symbolic-ref', '--short', 'HEAD']);
    const st = await git([...STATUS_ARGS]);
    if (head.code !== 0 || st.code !== 0) return { problem: 'the live checkout could not be read' };
    if (br.out.trim() !== branch) return { problem: `the live checkout is on ${br.out.trim() || 'a detached HEAD'}, not ${branch}` };
    return { head: head.out.trim(), dirty: readDirty(st.out) };
  }

  // ── observe: readings only (PR 1) ──
  async function pullReading(t, g, sha) {
    const x = await tree();
    if (x.problem) return stop(t, g, 'pull', x.problem);
    if (x.dirty.blocking.length) return stop(t, g, 'pull', `would stop: changes outside the allowed files: ${names(x.dirty.blocking)}`);
    return record(t, g, 'pull', true, `would fast-forward ${sha7(x.head)} → ${sha7(sha)} (no fetch in observe); ${x.dirty.allowed} allowed local change(s) kept`);
  }
  // pick 1 (12-06): the reading keeps the runner's own wait (first busy time per gate, BUSY_WAIT_MS across passes),
  // so it says what restartOn would do: restart now, wait N s then restart, or stop after 2 min (and what held it)
  const readingBusy = new Map();        // gate key → { first, reasons: Set }
  async function restartReading(t, g, sha) {
    const key = `${t.id}:${g.id}`;
    const fixed = [];
    if (!label || env.XPC_SERVICE_NAME !== label) fixed.push('this process is not the board\'s LaunchAgent');
    if (env.ZULU_NO_LAUNCHD) fixed.push('ZULU_NO_LAUNCHD is set');
    const busyNow = [].concat(busyReasons() || []);
    if (fixed.length) {                   // no wait clears these: the runner stops at once
      readingBusy.delete(key);
      return record(t, g, 'restart', false, `would stop: ${[...fixed, ...busyNow].join('; ')}`);
    }
    if (busyNow.length) {
      const st = readingBusy.get(key) || { first: now(), reasons: new Set() };
      for (const r of busyNow) st.reasons.add(r);
      readingBusy.set(key, st);
      if (now() - st.first < BUSY_WAIT_MS) return null;           // read again at the next pass, as the runner waits
      readingBusy.delete(key);
      return record(t, g, 'restart', false, `would stop after ${Math.round(BUSY_WAIT_MS / 60e3)} min: still busy (${busyNow.join('; ')}); held by: ${[...st.reasons].join('; ')}`);
    }
    const st = readingBusy.get(key); readingBusy.delete(key);
    const tail = `read the version back at ${sha7(sha)}; observe: nothing run, Mission Control files the restart row`;
    return st ? record(t, g, 'restart', true, `would wait ${Math.round((now() - st.first) / 1000)} s, then restart (held by: ${[...st.reasons].join('; ')}) and ${tail}`)
      : record(t, g, 'restart', true, `would restart now and ${tail}`);
  }

  // ── on: steps ──
  /** A6: what sits on top of the sha. → { by: { task, gate } } when every commit is a later owner-decided chain's landing. */
  async function onTop(t, g, sha, tip) {
    const rl = await git(['rev-list', '--reverse', `${sha}..${tip}`]);
    const commits = rl.code === 0 ? rl.out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
    if (!commits.length) return { unmatched: sha7(tip) };
    const later = [];
    for (const t2 of await ledger.list()) for (const g2 of t2.gates || []) {
      if (t2.id === t.id && g2.id === g.id) continue;
      if (g2.followUps?.profile !== PROFILE || g2.followUps.mode !== 'on' || g2.status !== 'executed') continue;
      if (!decisionOf(g2, ownerId).owner || !(Date.parse(g2.executed_at) >= Date.parse(g.executed_at))) continue;
      later.push({ t2, g2 });
    }
    const byCommit = new Map();
    for (const { t2, g2 } of later) {
      let s = mergedSha(g2);
      if (!s && g2.ref?.number) {
        const r = await read('gh', ['pr', 'view', String(g2.ref.number), '-R', g2.ref.repo, '--json', 'state,mergeCommit']);
        try { const j = JSON.parse(r.out); if (r.code === 0 && j.state === 'MERGED') s = lower(j.mergeCommit?.oid) || null; } catch { s = null; }
      }
      if (s) byCommit.set(lower(s), { task: t2.id, gate: g2.id });
    }
    const miss = commits.find((c) => !byCommit.has(lower(c)));
    if (miss) return { unmatched: sha7(miss) };
    return { by: byCommit.get(lower(commits[commits.length - 1])) };
  }

  /** MC's P1: the receipt chain must back the gate record before anything moves. → null or the stop's words. */
  async function unbacked(t, g) {
    const b = await receiptBacking(receipts, t, g);
    return b.ok ? null : `the gate record is not what the receipt chain recorded (${String(b.why).slice(0, 120)})`;
  }

  async function pullOn(t, g, sha) {
    // MC's routing (962, after f29717a): the gate digest does not cover followUps.mode yet (its own PR, the owner's
    // row). Until it does, `modeCovered` answers false for every gate and no row moves anything: this PR lands inert.
    if (!(await Promise.resolve(modeCovered(t, g)).catch(() => false))) {
      return stop(t, g, 'pull', 'the receipt chain does not cover this row\'s mode yet (followUps.mode is not in the gate digest): nothing moves');
    }
    const nb = await unbacked(t, g);
    if (nb) return stop(t, g, 'pull', nb);
    const before = await tree();
    if (before.problem) return stop(t, g, 'pull', before.problem);
    const url = await git(['remote', 'get-url', 'origin']);
    const slug = url.code === 0 ? slugOfUrl(url.out) : null;
    if (!slug || !liveSlug() || lower(slug) !== lower(liveSlug())) return stop(t, g, 'pull', `origin is ${slug || 'unread'}, not ${liveSlug() || 'the repository read at start'}`);
    if (before.dirty.blocking.length) return stop(t, g, 'pull', `changes outside the allowed files: ${names(before.dirty.blocking)}`);
    const f = await git(['fetch', '--no-tags', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`], 30000);
    if (f.code !== 0) return stop(t, g, 'pull', `the fetch of ${branch} failed${f.ranOut ? ' (ran out)' : ''}`);
    const tipR = await git(['rev-parse', `refs/remotes/origin/${branch}`]);
    const tip = lower(tipR.out.trim());
    if (tipR.code !== 0 || !/^[0-9a-f]{40}$/.test(tip)) return stop(t, g, 'pull', `origin/${branch} could not be read after the fetch`);
    if (tip !== lower(sha)) {
      const anc = await git(['merge-base', '--is-ancestor', sha, tip]);
      if (anc.code !== 0) return stop(t, g, 'pull', `origin/${branch} (${sha7(tip)}) does not contain the merge commit ${sha7(sha)}`);
      const top = await onTop(t, g, sha, tip);
      if (top.by) {
        const u = await record(t, g, 'pull', true, `a later landing sits on top (${sha7(tip)}): #${top.by.task} ${top.by.gate}'s own chain carries it`, { superseded: top.by.gate, supersededTask: top.by.task });
        await tell({ kind: 'superseded', task: t.id, gate: g.id, agent: g.agent, text: `#${t.id} ${g.id}: landed at ${sha7(sha)}; superseded by #${top.by.task} ${top.by.gate}, whose chain carries the restart.` }).catch(() => {});
        return u;
      }
      return stop(t, g, 'pull', `a later commit with no chain sits on top (${top.unmatched}); nothing will restart the board`);
    }
    if (lower(before.head) !== lower(sha)) {
      const m = await git(['merge', '--ff-only', '--no-autostash', '--no-edit', sha], 30000);
      if (m.code !== 0) {
        // MC's P7: say what the checkout IS after the failure, read again
        const now1 = await git(['rev-parse', 'HEAD']);
        const h = now1.code === 0 ? now1.out.trim() : null;
        const state = m.ranOut ? `the merge was cut off: the checkout may be partly updated (HEAD ${h ? sha7(h) : 'unread'})`
          : !h ? 'HEAD could not be read again' : lower(h) === lower(before.head) ? `the checkout is unchanged (HEAD ${sha7(h)})` : `HEAD is now ${sha7(h)}`;
        return stop(t, g, 'pull', `git refused the fast-forward ${sha7(before.head)} → ${sha7(sha)} (a file changed here and by the merge, or not a fast-forward); ${state}`);
      }
    }
    const after = await verifyTree(sha);
    if (after) return stop(t, g, 'pull', `${after}; the checkout is at ${sha7(sha)} and the old board keeps running`);
    return record(t, g, 'pull', true, `${lower(before.head) === lower(sha) ? `already at ${sha7(sha)}` : `fast-forwarded ${sha7(before.head)} → ${sha7(sha)}`}; ${before.dirty.allowed} allowed local change(s) kept; gate files current`);
  }
  /** Condition 4 / A1: HEAD = sha, nothing outside the allowed files, the gate files current. → null or the problem. */
  async function verifyTree(sha) {
    const x = await tree();
    if (x.problem) return x.problem;
    if (lower(x.head) !== lower(sha)) return `HEAD is ${sha7(x.head)}, not ${sha7(sha)}`;
    if (x.dirty.blocking.length) return `changes outside the allowed files: ${names(x.dirty.blocking)}`;
    const integ = await integrityNow().catch(() => 'unread');
    if (integ !== 'current') return `the gate files read ${integ}, not current`;
    return null;
  }

  async function restartOn(t, g, sha) {
    const key = `${t.id}:${g.id}`;
    if (demo) return stop(t, g, 'restart', 'a demo board never restarts itself');
    if (typeof exit !== 'function') return stop(t, g, 'restart', 'this board was started without a way to end itself');   // MC's P5
    if (!label || env.XPC_SERVICE_NAME !== label) return stop(t, g, 'restart', 'this process is not the board\'s LaunchAgent');
    if (env.ZULU_NO_LAUNCHD) return stop(t, g, 'restart', 'ZULU_NO_LAUNCHD is set');
    if ((await keepAlive().catch(() => false)) !== true) return stop(t, g, 'restart', 'the LaunchAgent would not start it again (KeepAlive is not true)');
    // condition 7 / A3: no gate check, Codex release, setup or upgrade run, delivery or repair in flight
    const busyNow = [].concat(busyReasons() || []);
    if (busyNow.length) {
      const first = busySince.get(key) ?? now(); busySince.set(key, first);
      if (now() - first < BUSY_WAIT_MS) return null;
      busySince.delete(key);
      return stop(t, g, 'restart', `still busy after ${Math.round(BUSY_WAIT_MS / 60e3)} min: ${busyNow.join('; ')}`);
    }
    busySince.delete(key);
    // A1: look again at the last moment
    const again = (await unbacked(t, g)) || (await verifyTree(sha));   // MC's P1 again, with A1
    if (again) return stop(t, g, 'restart', `${again} (looked again just before the restart)`);
    // A4: the new code must load here first
    const sc = await startCheck(sha).catch((e) => ({ ok: false, detail: e.message }));
    if (!sc?.ok) return stop(t, g, 'restart', `the new code did not load here: ${String(sc?.detail || 'no answer').slice(0, 120)}`);
    // A2 (1): the pointer, read back
    const pointer = { task: t.id, gate: g.id, sha: lower(sha), bootId: bootOf(), at: new Date(now()).toISOString() };
    try {
      if (!pointerFile) throw new Error('no pointer file configured');
      await mkdir(path.dirname(pointerFile), { recursive: true, mode: 0o700 });
      await writePrivate(pointerFile, JSON.stringify(pointer));
      const back = JSON.parse(await readFile(pointerFile, 'utf8'));
      if (JSON.stringify(back) !== JSON.stringify(pointer)) throw new Error('read back differs');
    } catch (e) { await rm(pointerFile, { force: true }).catch(() => {}); return stop(t, g, 'restart', `the pointer could not be written (${e.message})`); }
    // A2 (2)-(5): the receipt on the ledger and in the receipt chain file, nothing held in memory, then quiet
    await record(t, g, 'restart', true, `restarting at ${sha7(sha)}; the new process reads the version back`);
    let closed = null;
    const notRestarted = async (why) => {
      await rm(pointerFile, { force: true }).catch(() => {});
      const listening = closed ? await relisten(closed) : true;
      return stop(t, g, 'version', `not restarted: ${why}; the old board keeps running${listening ? '' : ' BUT IS NOT LISTENING (it tries again every poll)'}`);
    };
    const within = (p, what) => Promise.race([Promise.resolve(p).then(() => true), new Promise((r) => setTimeout(() => r(false), settleMs).unref?.())])
      .then((ok) => { if (!ok) throw new Error(`${what} did not settle in ${settleMs / 1000} s`); });
    try {
      await within(ledgerIdle(), 'the ledger');
      const rs = receipts ? await receipts.settled() : { unwritten: 0 };
      if (rs.unwritten) throw new Error(`${rs.unwritten} receipt line(s) are not on disk`);
      if (receipts?.file) {
        const lines = (await readFile(receipts.file, 'utf8')).trim().split('\n').slice(-200).map((l) => { try { return JSON.parse(l); } catch { return null; } });
        if (!lines.some((l) => l && l.task === t.id && l.gate === g.id && l.event === 'followup restart:ok')) throw new Error('the restart receipt is not in the receipt chain file');
      }
      closed = await closeServer();
      await within(ledgerIdle(), 'the ledger');
      await within(outboxIdle(), 'the outbox');
      const rs2 = receipts ? await receipts.settled() : { unwritten: 0 };
      if (rs2.unwritten) throw new Error(`${rs2.unwritten} receipt line(s) are not on disk`);
      // MC's P2: a request on a live connection during the close may have started work (a wake typing, a gate check):
      // ask again immediately before the exit, wait up to SETTLE_MS for it to clear
      const t0 = Date.now();             // the real clock: this wait is real seconds whatever now() is
      let late = [].concat(busyReasons() || []);
      while (late.length && Date.now() - t0 < settleMs) { await sleep(Math.min(250, settleMs)); late = [].concat(busyReasons() || []); }
      if (late.length) throw new Error(`busy again after the close: ${late.join('; ')}`);
    } catch (e) { return notRestarted(e.message); }
    log(`${new Date(now()).toISOString()} [landing-chain] #${t.id} ${g.id}: restarting at ${sha} (the board ends itself; launchd starts it)`);
    if (typeof exit === 'function') exit(0);   // A7: the only call of the injected exit
    return null;
  }

  // ── version: in the new process, from the pointer, checked against the ledger and GitHub (condition 6, A5) ──
  async function loadPointer() {
    if (!pointerFile) return;
    let text = null;
    try { text = await readFile(pointerFile, 'utf8'); } catch { return; }
    let p = null; try { p = JSON.parse(text); } catch { p = null; }
    version = { pointer: p, tries: 0 };
  }
  async function versionPass() {
    const p = version.pointer;
    const tasks = await ledger.list();
    const problem = pointerProblem(p, { tasks, ownerId, now: now() });
    const t = problem ? null : tasks.find((x) => x.id === Number(p.task));
    const g = t ? t.gates.find((x) => x.id === p.gate) : null;
    const finish = async () => { version = null; await rm(pointerFile, { force: true }).catch(() => {}); };
    if (problem) {
      await finish();
      recordEvent('error', `landing chain: a landing pointer the ledger does not back (${problem}): nothing run`).catch(() => {});
      await tell({ kind: 'stop', task: Number(p?.task) || null, gate: null, agent: null, step: 'version', text: `The landing chain found a pointer the ledger does not back (${problem}); nothing ran. ${WAY_ON} if a landing is waiting.` }).catch(() => {});
      return;
    }
    const nb = await unbacked(t, g);           // MC's P1 in the new process too (the chain file is read again at start)
    if (nb) { await finish(); return stop(t, g, 'version', nb); }
    const r = await read('gh', ['pr', 'view', String(g.ref.number), '-R', g.ref.repo, '--json', 'state,mergeCommit']);
    let j = null; try { j = r.code === 0 ? JSON.parse(r.out) : null; } catch { j = null; }
    if (!j) {
      version.tries += 1;
      if (version.tries < VERSION_TRIES) return;
      await finish(); return stop(t, g, 'version', `the PR could not be read in ${VERSION_TRIES} polls`);
    }
    if (j.state !== 'MERGED' || lower(j.mergeCommit?.oid) !== lower(p.sha)) { await finish(); return stop(t, g, 'version', `GitHub does not read #${g.ref.number} merged at ${sha7(p.sha)}`); }
    const runs = await commitOf().catch(() => null);
    const boot = bootOf();
    if (lower(runs) !== lower(p.sha)) { await finish(); return stop(t, g, 'version', `this process runs ${sha7(runs) || 'an unread commit'}, not ${sha7(p.sha)}`); }
    if (!boot || boot === p.bootId) { await finish(); return stop(t, g, 'version', 'the boot id did not change: the board did not restart'); }
    const x = await tree();
    if (x.problem || x.dirty.blocking.length) { await finish(); return stop(t, g, 'version', `live at ${sha7(p.sha)} but files changed during the restart: ${x.problem || names(x.dirty.blocking)}`); }
    await finish();
    await record(t, g, 'version', true, `live at ${sha7(p.sha)}, boot ${boot}`);
    await tell({ kind: 'done', task: t.id, gate: g.id, agent: g.agent, text: `#${t.id} ${g.id} landed and live at ${sha7(p.sha)}, bootId ${boot}; no restart row needed.` }).catch(() => {});
  }

  let started = false;
  /**
   * pick 1: `after` = this poll's outbox drain (the server starts it without waiting). The chain waits for it to settle,
   * at most DRAIN_WAIT_MS (MC's cap), before it reads anything, so the busy check does not meet the drain mid-pass on
   * every poll; past the cap it reads busy as before. The poll itself never waits.
   */
  async function pass({ after = null } = {}) {
    if (busy) return busy;
    busy = (async () => {
      try {
        if (after && !(await settleWithin(after, drainWaitMs))) log(`${new Date(now()).toISOString()} [landing-chain] the outbox drain did not settle in ${Math.round(drainWaitMs / 1000)} s; reading as before`);
        if (deaf) { if (!(await relistenOnce())) await tellDeaf(); }
        if (!started) { started = true; await loadPointer(); }
        if (version) { await versionPass(); return; }
        // MC's P3: an on row whose chain did not finish in 2 h gets ONE stop at its next step (any mode)
        for (const { task, gate, next } of agedOnChains(await ledger.list(), { now: now() })) {
          await stop(task, gate, next, 'not finished within 2 h of the merge (the board was down or a poll stalled)');
        }
        // #993: the app chain's readings (rows filed under observe only in this build; never a step)
        if (appMode(cfg) !== 'off') {
          for (const { task, gate, next } of openAppChains(await ledger.list(), { now: now() })) {
            const sha = (gate.followups || []).find((x) => x.step === 'merged')?.sha || null;
            const reading = { pushed: appPushed, checks: appChecksReading, merged: appMerged, deploy: appDeploy }[next];
            if (reading) await reading(task, gate, sha);
          }
        }
        const m = mode();
        if (m === 'off') return;
        let onDone = false;
        for (const { task, gate, next } of openChains(await ledger.list(), { now: now() })) {
          const sha = mergedSha(gate) || (gate.followups || []).find((x) => x.step === 'merged')?.sha || null;
          if (gate.followUps.mode !== 'on') {
            const reading = { merged, ci, pull: pullReading, restart: restartReading }[next];
            if (reading) await reading(task, gate, sha);
            continue;
          }
          if (onDone) continue;                 // one chain at a time: the oldest open one
          onDone = true;
          if (m !== 'on') { await stop(task, gate, next, `the switch reads ${m} now, not on`); continue; }
          const step = { merged, ci, pull: pullOn, restart: restartOn }[next];
          if (step) await step(task, gate, sha);
        }
      } catch (e) { log(`${new Date(now()).toISOString()} [landing-chain] pass failed: ${e.message}`); }
    })().finally(() => { busy = null; });
    return busy;
  }
  return { pass, mode };
}
