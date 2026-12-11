// Agent Mesh — fleet directory, reachability and delivery.
//
// Directory = config/agents.json (durable: who owns what, how to reach them)
// joined with the live Claude session registry (~/.claude/sessions/<pid>.json:
// name, status busy/idle, sessionId) and cmux's workspace ↔ session map
// (~/.cmuxterm/claude-hook-sessions.json).
//
// Delivery from a shell (scripts, Codex, the board) is `cmux send` into the
// target's workspace — SendMessage is only callable by Claude sessions. We
// NEVER type into a pane that is showing a dialog (permission prompt, trust
// folder, resume picker, Codex approval) or holding someone's half-typed
// draft: those messages go to the outbox (data/mesh-outbox.json) and are
// retried every board poll until the pane is ready (24h expiry).
import { readFile, writeFile, readdir, rename, mkdir, rmdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { acrossWindows } from './cmux-windows.mjs';
export { acrossWindows, parseWindows } from './cmux-windows.mjs';
import { fileURLToPath } from 'node:url';
import { SETTINGS, writable } from './config.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const AGENTS_FILE = writable('config/agents.json');   // overlay/ (seeded from examples/)
export const OUTBOX_FILE = path.join(ROOT, 'data', 'mesh-outbox.json');
const PW_FILE = path.join(ROOT, 'data', 'cmux-socket-password');
const REGISTRY_DIR = path.join(os.homedir(), '.claude', 'sessions');
const SESSION_MAP = path.join(os.homedir(), '.cmuxterm', 'claude-hook-sessions.json');

export const OUTBOX_TTL_MS = 24 * 3600e3;
const MAX_MESSAGE = 600;   // a wake is one line that links to the task, never pasted context

// ---- small io helpers --------------------------------------------------------

export async function writeJsonAtomic(file, obj) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(obj, null, 2) + '\n');
  await rename(tmp, file);
}

export async function loadAgents(file = AGENTS_FILE) {
  const d = JSON.parse(await readFile(file, 'utf8'));
  return d;
}

// Serialize read-modify-write of agents.json across processes with a mkdir lock
// (spawn/close scripts and the board can race).
export async function mutateAgents(fn, file = AGENTS_FILE) {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try { await mkdir(lock); break; } catch {
      if (i > 50) throw new Error(`agents.json locked (${lock}) — remove it if no spawn is running`);
      await delay(100);
    }
  }
  try {
    const d = await loadAgents(file);
    const out = (await fn(d)) ?? d;
    await writeJsonAtomic(file, out);
    return out;
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Live Claude sessions from Claude Code's own per-process registry. */
export async function readRegistry(dir = REGISTRY_DIR) {
  const out = [];
  let files = [];
  try { files = await readdir(dir); } catch { return out; }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const d = JSON.parse(await readFile(path.join(dir, f), 'utf8'));
      if (d.pid && pidAlive(d.pid)) out.push(d);
    } catch { /* partially written — next read */ }
  }
  return out;
}

export async function readSessionMap(file = SESSION_MAP) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return {}; }
}

// ---- directory (pure) --------------------------------------------------------

export const normTitle = (s) => String(s || '').replace(/^[✳⠂*⌘⚙\s]+/u, '').trim().toLowerCase();

/** The address for a workspace title: "⚙ RESIDENT: Web SEO" → "resident-web-seo". */
export function slugTitle(title) {
  return normTitle(title).normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'workspace';
}

/**
 * Join the static directory with live state. Pure — tests feed fixtures.
 * registry: [{sessionId,name,nameSource,status,pid,cwd}], sessionMap: cmux hook
 * file, workspaces: [{id, ref, title}].
 */
export function buildDirectory({ agents = [], registry = [], sessionMap = {}, workspaces = [] }) {
  const bySession = new Map(registry.map((r) => [r.sessionId, r]));
  const byName = new Map();
  for (const r of registry) byName.set(r.name, [...(byName.get(r.name) || []), r]);
  const activeByWs = sessionMap.activeSessionsByWorkspace || {};
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const lifecycleOf = (sid) => sessionMap.sessions?.[sid]?.agentLifecycle || null;

  const rows = agents.map((a) => {
    const ws = a.workspaceId ? wsById.get(a.workspaceId) : null;
    // identity = the workspace: the address follows its CURRENT title
    const name = ws ? slugTitle(ws.title) : a.name;
    let live = null;
    if (a.vendor === 'claude') {
      const sid = a.workspaceId ? activeByWs[a.workspaceId]?.sessionId : null;
      live = (sid && bySession.get(sid)) || null;
      if (!live) {
        const named = byName.get(name) || [];
        if (named.length === 1) live = named[0];
      }
    }
    const lifecycle = live ? lifecycleOf(live.sessionId) : null;
    return {
      ...a,
      name,
      title: ws?.title || a.title,
      ref: ws?.ref || null,
      workspaceOpen: a.workspaceId ? Boolean(ws) || workspaces.length === 0 : null,
      live: live ? {
        sessionId: live.sessionId,
        ref: live.sessionId.slice(0, 6),
        liveName: live.name,
        nameSource: live.nameSource,
        nameOk: live.name === name,
        status: lifecycle === 'needsInput' ? 'needs_input' : (live.status || 'unknown'),
        pid: live.pid,
      } : null,
    };
  });
  const count = new Map();
  for (const r of rows) if (r.status !== 'closed') count.set(r.name, (count.get(r.name) || 0) + 1);
  for (const r of rows) r.nameCollision = r.status !== 'closed' && count.get(r.name) > 1;
  return rows;
}

/**
 * Diff the directory against the live workspace list. Pure: returns the new
 * doc plus what changed. Never runs on an empty/failed listing (a socket
 * hiccup must not mark the whole fleet closed).
 */
export function reconcile(doc, { workspaces = [], sessionMap = {}, registry = [], ignoreIds = new Set(), now = Date.now() }) {
  const out = structuredClone(doc);
  const changes = { added: [], closed: [], renamed: [], reopened: [], purged: [] };
  if (!workspaces.length) return { doc: out, changes, skipped: 'no workspace listing' };
  const iso = new Date(now).toISOString();
  const byWs = new Map(out.agents.filter((a) => a.workspaceId).map((a) => [a.workspaceId, a]));
  const live = new Set(workspaces.map((w) => w.id));
  const activeByWs = sessionMap.activeSessionsByWorkspace || {};
  const regBySession = new Map(registry.map((r) => [r.sessionId, r]));

  // cmux-generated group anchors (empty placeholder workspaces a `workspace-group
  // create` can make) are not agents: never register them, and drop any that
  // were registered before this guard existed — unless someone has since given
  // the entry real ownership, which makes it a deliberate agent.
  const placeholder = (a) => a.kind === 'unassigned' && a.needsOwnership && !(a.owns || []).length;
  out.agents = out.agents.filter((a) => {
    if (a.workspaceId && ignoreIds.has(a.workspaceId) && placeholder(a)) { changes.purged.push(a); return false; }
    return true;
  });
  for (const a of changes.purged) byWs.delete(a.workspaceId);

  for (const w of workspaces) {
    const name = slugTitle(w.title);
    const a = byWs.get(w.id);
    if (!a && ignoreIds.has(w.id)) continue;
    if (!a) {
      const sid = activeByWs[w.id]?.sessionId;
      const sess = sid ? sessionMap.sessions?.[sid] : null;
      const cwd = (sess?.cwd || regBySession.get(sid)?.cwd || '').replace(/^\/Users\/[^/]+/, '~') || null;
      const entry = {
        name, title: w.title, workspaceId: w.id,
        vendor: sid ? 'claude' : 'unknown', kind: 'unassigned',
        repo: cwd, cwd, owns: [], escalate_to: 'mission-control', status: 'active',
        needsOwnership: true, added_at: iso,
      };
      out.agents.push(entry);
      changes.added.push(entry);
      continue;
    }
    if (a.status === 'closed') { a.status = 'active'; delete a.closed_at; changes.reopened.push(a); }
    if (a.title !== w.title || a.name !== name) {
      changes.renamed.push({ workspaceId: w.id, from: a.name, to: name, title: w.title });
      a.previousNames = [...new Set([...(a.previousNames || []), a.name])].slice(-5);
      a.title = w.title;
      a.name = name;
    }
  }
  for (const a of out.agents) {
    if (a.workspaceId && !live.has(a.workspaceId) && a.status !== 'closed') {
      a.status = 'closed';
      a.closed_at = iso;
      changes.closed.push(a);
    }
  }
  return { doc: out, changes };
}

/** Shortest name prefix the fuzzy tier accepts ("me" once matched a closed agent). */
export const MIN_PREFIX = 3;

/**
 * Resolve "<name>", "<name> [ref]", a workspace title, UUID or workspace:N.
 * Returns { agent } or { error, candidates }.
 * `exact: true` (identities: --as / actor / requester) skips the prefix tier — a
 * self-declared name must name an agent, never merely start one.
 */
export function resolveTarget(query, entries, { exact = false } = {}) {
  const q = String(query || '').trim();
  if (!q) return { error: 'empty target' };
  const refM = q.match(/^(.*?)\s*\[([0-9a-f]{4,})\]$/i);
  if (refM) {
    const [, n, ref] = refM;
    const hit = entries.filter((e) => (!n || e.name === n.toLowerCase())
      && (e.live?.sessionId?.startsWith(ref.toLowerCase()) || e.workspaceId?.toLowerCase().startsWith(ref.toLowerCase())));
    return hit.length === 1 ? { agent: hit[0] } : { error: hit.length ? 'ambiguous ref' : `no agent matches ${q}`, candidates: hit.map(label) };
  }
  const lc = q.toLowerCase();
  const open = entries.filter((e) => e.status !== 'closed');
  const tiers = [
    (e) => e.name === lc || (e.aliases || []).includes(lc),
    (e) => e.workspaceId && e.workspaceId.toLowerCase() === lc,
    (e) => e.ref && e.ref === lc,
    (e) => normTitle(e.title) === normTitle(q),
    (e) => e.live?.liveName === q,
    (e) => (e.previousNames || []).includes(lc),
  ];
  // fuzzy prefix: open agents only, and never on a fragment too short to mean anything
  const prefix = (e) => e.name.startsWith(lc) || normTitle(e.title).startsWith(normTitle(q));
  if (!exact && lc.length >= MIN_PREFIX) tiers.push(prefix);
  for (const t of tiers) {
    let hit = open.filter(t);
    if (!hit.length && t !== prefix) {   // a closed agent still resolves (history), but only exactly + unambiguously
      const all = entries.filter(t);
      if (all.length === 1) hit = all;
    }
    if (hit.length === 1) return { agent: hit[0] };
    if (hit.length > 1) return { error: `"${q}" is ambiguous — use a name or "name [ref]"`, candidates: hit.map(label) };
  }
  const near = exact || lc.length < MIN_PREFIX ? open.filter(prefix) : [];
  return { error: `no agent "${q}" in config/agents.json`, candidates: near.slice(0, 8).map(label) };
}

const label = (e) => `${e.name} [${e.live?.ref || e.workspaceId?.slice(0, 8) || '-'}] (${e.title})`;

// ---- screen classification (pure) ---------------------------------------------

// Checked against the bottom of the viewport only — the conversation above can
// legitimately contain these words.
const DIALOG = [
  /Do you want to (proceed|make this edit|create|overwrite|allow|run)/i,
  /Enter to confirm/i, /Press enter to confirm/i, /Enter to select/i, /Esc to cancel/i,
  /Tab to amend/i, /trust this folder/i, /Resume from summary/i,
  /^\s*[›❯»>]\s*1\.\s+\S/m,                // numbered choice with the cursor on it
  /\(y\)\s*$/m, /\[y\/n\]/i,
];
// Gemini CLI 0.70.0 (#811), in its box; read for a Gemini pane only
const GEMINI_DIALOG = [/^\s?│\s*Allow execution of\b/m, /^\s?│\s*Do you trust the files in this folder\?/m];
const BUSY = [/esc to interrupt/i, /\bWorking \(\d/i, /^\s*[✻✶✳✢·*]\s+\S+…\s*\(/m];
const READY_FOOTER = [/\? for shortcuts/i, /shift\+tab to cycle/i, /manual mode on/i, /accept edits on/i, /auto mode on/i, /bypass permissions on/i, /plan mode on/i];
// `enter/esc latest`: a Codex pane left scrolled up (0.162.1: "↓ Back to bottom", sometimes "New activity · Earlier
// messages available"). Probed on a scratch Codex pane (#624): typed text stays in the composer and one Enter submits
// it and jumps to the bottom, so the view is ready. Before, it read as not recognised and messages expired unread.
// Read on the footer line (the last line) only: the conversation above may quote the phrase (MC's read of 48a2875).
// #787: `← for agents` starting the footer: Codex 0.170.0 with an empty composer. In a narrow pane it drops
// `? for shortcuts` and keeps only `← for agents   ⚠ 3 warnings · f2 to view`, so the pane read "not recognised" and
// messages to it queued until the owner nudged it. Probed on a scratch Codex 0.170.0 pane: with a
// draft the hint is gone (only the warnings part stays), during a turn the busy line wins, and typed text + one Enter
// submits. Dialog, busy and draft are all decided before this line is read. The whole last line must be the hint,
// alone or with the warnings part, so a wrapped draft whose next line starts with the same words is not taken for it,
// and it counts only when the input line is exactly the empty-composer text both probed panes showed, with a blank
// line right under it (Codex's layout: input, blank, status, hint). A plain screen read cannot see that placeholder
// text is dimmed, so the other placeholder shapes (`Write tests for …`) are not taken here: a draft could start so.
const CODEX_EMPTY = 'Ask Codex to do anything';
const READY_LAST_LINE = [/\benter\/esc latest\b/i];
const CODEX_AGENTS_HINT = /^\s*← for agents(\s+⚠ \d+ warnings? · f2 to view)?\s*$/;
const PLACEHOLDER = /^(Ask Codex to do anything|Try ".*"|Implement \{feature\}|Find and fix a bug.*|Summarize recent commits|Write tests for .*|Explain this codebase|Improve documentation.*|Run \/review.*)$/i;
const SHELL = /(?:^|\s)[%$#]\s*$/;
// #811: Gemini CLI 0.70.0 draws its composer as a box: a bar of ▄, the input line (` > text`), a bar of ▀, then a
// footer of one or two lines (`workspace (/directory) … sandbox … /model` and its values). Empty, the input line is
// ` >   Type your message or @path/to/file` (three spaces; a draft has one). `>` is not in the prompt set below, so
// both Gemini panes read "not recognised" and every message expired queued. Probed on a scratch pane (11-23): typed
// text, 300 ms, one Enter submits; during a turn the empty box stays on screen under `⠋ Thinking... (esc to cancel,
// 1s)`, which DIALOG reads first; a tool approval (`Allow execution of [Shell]?`) hides the box, and the box then
// lowest on screen is the echo of the last message. So the box counts only when its ▀ bar is within the last 3
// lines and is followed by nothing or by the footer's `workspace` line (never a shell prompt: a box printed in a shell
// is not a composer), and ready only for the exact empty line alone in it. Any other text in it is a draft; a bottom
// bar with no top bar above it (a long draft) or any other shape, unknown. A plain screen read cannot see that the
// placeholder is dimmed, so a draft typed as two spaces and the placeholder's words reads as empty (as for Codex).
// All of it is read only for a pane the directory names `vendor: 'gemini'` (`classifyScreen(s, { vendor })`, passed
// by deliverNow), and such a pane is never read by the Claude/Codex ready rules: no other pane can be made ready by
// a screen that looks like Gemini's, and no Gemini pane by text that looks like another vendor's (Codex reviews).
const GEMINI_EMPTY = /^ ?> {3}Type your message or @path\/to\/file$/;
const GEMINI_TOP = /^▄{10,}$/;
const GEMINI_BOTTOM = /^▀{10,}$/;
const GEMINI_INPUT = /^ ?> (.*)$/;
const GEMINI_FOOTER = /^\s*workspace \(\/directory\)/;
const GEMINI_CONTENT = /^ ?> |^ {3}\S/;   // an input line, or a draft's continuation (indented 3)
const PROMPT_END = /[%$#>❯❱➜λ]\s*$/;        // a shell prompt such as `user@host:~$` or `~/my-app git(main) ❱`
const GEMINI_MODE = /^\s*(?:auto-accept edits\s+)?Shift\+Tab to (?:accept edits|plan)\b/;
function geminiComposer(lines) {
  let b = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 3); i--) if (GEMINI_BOTTOM.test(lines[i])) { b = i; break; }
  if (b < 0) return null;
  const after = lines.slice(b + 1);
  if (after.length > 2 || (after.length && !GEMINI_FOOTER.test(after[0]))) return null;
  if (after.some((l) => SHELL.test(l) || PROMPT_END.test(l))) return null;
  // the second footer line is the values row: the workspace folder first, then columns
  // (` ~/my-app     no sandbox     model`), never a prompt
  // (a folder may hold spaces, or be `~` alone)
  if (after.length === 2 && !(/^ ?[~/]/.test(after[1]) && /\S\s{3,}\S/.test(after[1]))) return null;
  let a = -1;
  for (let i = b - 1; i >= 0; i--) if (GEMINI_TOP.test(lines[i])) { a = i; break; }
  if (a < 0 || a === b - 1) return { unknown: true };
  // a bar typed into a draft is not the top: the first non-blank line above the real top is never box content
  let up = a - 1;
  while (up >= 0 && !lines[up].trim()) up--;
  if (up >= 0 && GEMINI_CONTENT.test(lines[up])) return { unknown: true };
  // and Gemini's own mode line (`Shift+Tab to accept edits`, `auto-accept edits Shift+Tab to plan`) sits just above
  if (!lines.slice(Math.max(0, a - 5), a).some((l) => GEMINI_MODE.test(l))) return { unknown: true };
  const box = lines.slice(a + 1, b);
  if (box.length === 1 && GEMINI_EMPTY.test(box[0])) return { empty: true };
  const m = box[0].match(GEMINI_INPUT);
  if (!m || box.slice(1).some((l) => l && !/^ {3}/.test(l))) return { unknown: true };
  const draft = [m[1], ...box.slice(1)].map((l) => l.trim()).filter(Boolean).join(' ');
  return draft ? { draft } : { unknown: true };
}

/** 'dialog' | 'busy' | 'draft' | 'ready' | 'shell' | 'unknown' — plus the draft text. */
export function classifyScreen(screen, { vendor } = {}) {
  const lines = String(screen || '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const tail = lines.slice(-14).join('\n');
  if (DIALOG.some((re) => re.test(tail))) return { state: 'dialog' };
  if (vendor === 'gemini') {
    // the composer first: a Gemini approval hides it, so a composer at the bottom means any approval words above are
    // quoted text (a turn's `esc to cancel` was read by DIALOG above)
    const g = geminiComposer(lines);
    const gBusy = BUSY.some((re) => re.test(tail));
    if (g?.draft) return { state: 'draft', draft: g.draft, busy: gBusy };
    if (g?.empty) return { state: gBusy ? 'busy' : 'ready' };
    if (GEMINI_DIALOG.some((re) => re.test(tail))) return { state: 'dialog' };
    if (lines.length && SHELL.test(lines[lines.length - 1])) return { state: 'shell' };
    return { state: 'unknown' };
  }

  // the input line: last "❯ " (Claude) or "› " / "» " (Codex) line
  let input = null;
  let inputAt = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    const m = lines[i].match(/^\s*[❯›»]\s?(.*)$/);
    if (m) { input = m[1].trim(); inputAt = i; break; }
  }
  const busy = BUSY.some((re) => re.test(tail));
  if (input !== null && input && !PLACEHOLDER.test(input)) return { state: 'draft', draft: input, busy };
  if (busy) return { state: 'busy' };
  const last = lines[lines.length - 1];
  if (input !== null && (READY_FOOTER.some((re) => re.test(tail)) || READY_LAST_LINE.some((re) => re.test(last))
    || (input === CODEX_EMPTY && !String(lines[inputAt + 1] ?? 'x').trim() && CODEX_AGENTS_HINT.test(last))))
    return { state: 'ready' };
  if (lines.length && SHELL.test(lines[lines.length - 1])) return { state: 'shell' };
  return { state: 'unknown' };
}

/**
 * Decide what to do with a message for a pane in `state`. Pure.
 * wake=true lets a message land in a BUSY Claude/Codex session (both queue
 * typed input for their next turn); dialogs and drafts always queue.
 */
export function deliveryDecision(state, { wake = false } = {}) {
  if (state === 'ready') return { deliver: true };
  if (state === 'busy') return wake ? { deliver: true } : { queue: 'target busy (will deliver when idle; --wake to queue it inside the session now)' };
  if (state === 'dialog') return { queue: 'target is showing a dialog/permission prompt — not typing into it' };
  if (state === 'draft') return { queue: 'target has a half-typed draft in its input box' };
  if (state === 'shell') return { queue: 'target pane is a bare shell (agent not running)' };
  return { queue: UNREAD_REASON };   // the drain's unread clock (#787 part 2) keys on this exact reason
}

export function formatWake({ from, text, taskId }) {
  const one = String(text).replace(/\s+/g, ' ').trim();
  const link = taskId ? ` (task #${taskId}: curl -s localhost:3210/api/tasks/${taskId})` : '';
  return `[mesh] from ${from}: ${one}${link}`.slice(0, MAX_MESSAGE + 120);
}

export function validateMessage(text) {
  const s = String(text || '').trim();
  if (!s) return 'message is empty';
  if (s.length > MAX_MESSAGE) return `message too long (${s.length} > ${MAX_MESSAGE}) — put details in the task/handoff and link it`;
  return null;
}

// ---- cmux plumbing -------------------------------------------------------------

let pwCache = null;
async function password() {
  if (pwCache) return pwCache;
  pwCache = (await readFile(PW_FILE, 'utf8')).trim();
  setTimeout(() => { pwCache = null; }, 60_000).unref?.();
  return pwCache;
}

export async function cmux(args, { timeout = 10000 } = {}) {
  const pw = await password().catch(() => '');
  return new Promise((resolve) => {
    execFile(process.env.CMUX_BIN || SETTINGS.cmuxBin, args,
      { timeout, killSignal: 'SIGKILL', maxBuffer: 4 << 20, env: { ...process.env, CMUX_QUIET: '1', CMUX_SOCKET_PASSWORD: pw } },
      (e, so, se) => resolve({ err: e ? (String(se || '').trim() || e.message) : null, out: String(so || '') }));
  });
}

// Listings span every window (src/cmux-windows.mjs, task #152).
// Workspaces of the cmux demo (`install.sh --demo --cmux`) live in their own
// window and must never join the mesh: titled "ZULU DEMO…" and recorded in
// data/demo-cmux-state.json.
export const DEMO_TITLE_PREFIX = 'ZULU DEMO';
export const isDemoWorkspace = (w, demoIds = new Set()) =>
  demoIds.has(String(w.id || '').toUpperCase()) || normTitle(w.title || w.name || '').startsWith(DEMO_TITLE_PREFIX.toLowerCase());
export async function demoWorkspaceIds(file = path.join(ROOT, 'data', 'demo-cmux-state.json')) {
  try {
    const s = JSON.parse(await readFile(file, 'utf8'));
    return new Set([...(s.workspaceIds || []), ...(s.panes || []).map((p) => p.wsId)].filter(Boolean).map((x) => String(x).toUpperCase()));
  } catch { return new Set(); }
}

export async function listWorkspaces(run = cmux) {
  const r = await acrossWindows(run, ['workspace', 'list', '--id-format', 'both']);
  if (r.err) return [];
  const rows = [];
  for (const line of r.out.split('\n')) {
    const m = line.match(/(workspace:\d+)\s+([0-9A-F-]{36})\s+(.*?)(\s+\[selected\])?\s*$/);
    if (m) rows.push({ ref: m[1], id: m[2], title: m[3].replace(/^[✳⠂*]\s*/, '').trim() });
  }
  return rows;
}

/**
 * The UUID of a workspace cmux just created, from `cmux --id-format both
 * new-workspace` output ("OK workspace:31 (UUID) …"). Null when absent. Pure.
 */
export function parseCreatedWorkspace(out) {
  const m = String(out || '').match(/workspace:\d+\s*\(([0-9A-Fa-f-]{36})\)/);
  return m ? m[1].toUpperCase() : null;
}

/** ref → UUID from a listing, else a UNIQUE exact title match. Pure. */
export function findWorkspace(list, ref, title) {
  const byRef = ref && list.find((w) => w.ref === ref);
  if (byRef) return byRef.id;
  if (title) {
    const byTitle = list.filter((w) => normTitle(w.title) === normTitle(title));
    if (byTitle.length === 1) return byTitle[0].id;
  }
  return null;
}

/**
 * Resolve a just-created workspace (a lookup right after
 * new-workspace twice missed the new ref and the worker was never registered or
 * briefed). Order: the UUID printed by new-workspace itself; else the listing
 * by ref, retried with backoff; else a unique title match.
 */
export async function resolveNewWorkspace({ out = '', ref = null, title = null, list = listWorkspaces, tries = 6, sleep = delay, waitMs = 500 } = {}) {
  const direct = parseCreatedWorkspace(out);
  if (direct) return { id: direct, via: 'new-workspace output' };
  for (let i = 0; i < tries; i++) {
    const ws = await list();
    const byRef = ref && ws.find((w) => w.ref === ref);
    if (byRef) return { id: byRef.id, via: `listing (try ${i + 1})` };
    if (i === tries - 1) {
      const id = findWorkspace(ws, null, title);
      if (id) return { id, via: 'unique title match' };
    }
    if (i < tries - 1) await sleep(waitMs);
  }
  return { id: null };
}

/**
 * Workspace UUIDs that are cmux-GENERATED group anchors (pure over the two
 * listings): `workspace-group list --json` gives refs, `listWorkspaces` maps
 * ref → UUID.
 */
export function generatedAnchorIds(groupsJson, workspaces) {
  const idByRef = new Map(workspaces.map((w) => [w.ref, w.id]));
  const out = new Set();
  for (const g of groupsJson?.groups || []) {
    if (g.anchor_workspace_is_generated || g.anchor_workspace_provenance === 'generated') {
      const id = idByRef.get(g.anchor_workspace_ref);
      if (id) out.add(id);
    }
  }
  return out;
}

export async function listGroups(run = cmux) {
  const r = await run(['workspace-group', 'list', '--json']);
  if (r.err) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

export async function liveDirectory({ run = cmux } = {}) {
  const [d, registry, sessionMap, workspaces] = await Promise.all([
    loadAgents(), readRegistry(), readSessionMap(), listWorkspaces(run)]);
  return buildDirectory({ agents: d.agents, registry, sessionMap, workspaces });
}

/**
 * Claude Code's prompt SUGGESTION (dim next-step text after a turn) reads as a
 * draft in plain screen text. Typing one character tells them apart:
 * a suggestion is replaced whole (input becomes just the character), a real
 * draft gets it appended. Backspace then restores either one. Pure verdict:
 * 'ghost' | 'draft' | 'unknown'.
 */
export const PROBE_CHAR = 'x';
export function ghostVerdict(draft, afterProbe) {
  if (afterProbe === null || afterProbe === undefined) return 'unknown';
  if (afterProbe === PROBE_CHAR) return 'ghost';
  if (afterProbe.startsWith(draft.slice(0, 20))) return 'draft';
  return 'unknown';
}

/** Probe an idle Claude pane whose input shows `draft`. Leaves the input as it was. */
export async function probeGhost(ws, draft, { run = cmux, sleep = delay } = {}) {
  const typed = await run(['send', '--workspace', ws, '--', PROBE_CHAR]);
  if (typed.err) return 'unknown';
  await sleep(500);
  const s = await run(['read-screen', '--workspace', ws]);
  await run(['send-key', '--workspace', ws, 'backspace']);   // always undo the probe
  const c = s.err ? null : classifyScreen(s.out);
  const now = c?.state === 'draft' ? c.draft : null;
  return ghostVerdict(draft, now);
}

/**
 * When may a pane's "draft" be probed? Only once the same text has sat unchanged
 * for PROBE_STABLE_MS (someone typing changes it — a probe must never interleave
 * with live keystrokes), and never again once that text proved to be a real draft.
 * `seen` maps workspaceId -> { text, since, verdict }. Pure apart from updating `seen`.
 */
export const PROBE_STABLE_MS = 45e3;
export function mayProbe(seen, ws, text, now) {
  const prev = seen.get(ws);
  if (!prev || prev.text !== text) { seen.set(ws, { text, since: now, verdict: null }); return false; }
  if (prev.verdict === 'draft') return false;
  return now - prev.since >= PROBE_STABLE_MS;
}
const draftSeen = new Map();

/**
 * Try to type one line into the agent's pane. Returns {delivered} or {queued}.
 * `run` is injectable for tests.
 */
export async function deliverNow(agent, line, { wake = false, run = cmux, sleep = delay, seen = draftSeen, now = Date.now() } = {}) {
  if (!agent.workspaceId) return { queued: `${agent.name} has no workspace (kind ${agent.kind})` };
  const ws = agent.workspaceId;
  const screen = await run(['read-screen', '--workspace', ws]);
  if (screen.err) return { queued: `read-screen failed: ${screen.err.slice(0, 100)}` };
  const cls = classifyScreen(screen.out, { vendor: agent.vendor });
  let { state } = cls;
  // an idle Claude pane's "draft" may be a prompt suggestion: typing replaces it, so it is ready
  if (state === 'draft' && !cls.busy && agent.vendor === 'claude' && mayProbe(seen, ws, cls.draft, now)) {
    const verdict = await probeGhost(ws, cls.draft, { run, sleep });
    if (verdict === 'unknown') seen.delete(ws);   // screen moved under us: wait for it to settle again
    else seen.get(ws).verdict = verdict;
    if (verdict === 'ghost') state = 'ready';
  }
  const d = deliveryDecision(state, { wake });
  if (!d.deliver) {
    const shown = state === 'draft' ? `: "${cls.draft.slice(0, 60)}"` : '';
    return { queued: d.queue + shown, state };
  }

  // #962 PR 2 (MC's A3): counted from the first keystroke to the last Enter, so the board never ends itself between
  // "text sent" and "Enter sent" (that would leave a draft in the agent's pane)
  typing += 1;
  try {
    const sent = await run(['send', '--workspace', ws, '--', line]);
    if (sent.err) return { queued: `send failed: ${sent.err.slice(0, 100)}` };
    await sleep(300);
    const key = await run(['send-key', '--workspace', ws, 'enter']);
    if (key.err) return { queued: `enter failed: ${key.err.slice(0, 100)}` };
    // if the line is still sitting in the input box (TUI swallowed the first
    // Enter), press Enter once more
    await sleep(1500);
    const after = await run(['read-screen', '--workspace', ws]);
    const c = classifyScreen(after.out, { vendor: agent.vendor });
    if (c.state === 'draft' && line.startsWith(c.draft.slice(0, 20))) {
      await run(['send-key', '--workspace', ws, 'enter']);
    }
    return { delivered: true, state };
  } finally { typing -= 1; }
}
let typing = 0;
/** #962 PR 2 (MC's A3): deliveries typing into a pane right now (deliverNow; the context autopilot's command uses it). */
export const typingInFlight = () => typing;

// ---- outbox --------------------------------------------------------------------

export async function readOutbox(file = OUTBOX_FILE) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return []; }
}

/** One pass over queued messages. Returns {delivered:[], expired:[], still:[]}. */
export const DONE_NOTICE_TTL_MS = 2 * 3600e3;
const TERMINAL_TASK = new Set(['done', 'cancelled']);

/**
 * Should a queued wake be dropped instead of retried? (pure)
 * - approval wakes are never dropped by task state (the owner must hear them);
 * - the task vanished → drop;
 * - the task reached done/cancelled SINCE the wake was queued (an "assigned"
 *   or "cc: blocked" wake about work that has ended) → drop;
 * - a completion/cancel notice (queued when the task was already terminal) is
 *   kept, but only for DONE_NOTICE_TTL_MS — a requester who has been busy that
 *   long has seen the ledger. (Without this, a stale "assigned" wake could arrive
 *   after its task was cancelled, and queued wakes retried for hours.)
 */
export function staleReason(m, currentStatus, now = Date.now()) {
  if (!m.taskId || m.kind === 'approval') return null;
  if (currentStatus == null) return `task #${m.taskId} no longer exists`;
  if (TERMINAL_TASK.has(currentStatus) && m.taskStatus !== currentStatus) return `task #${m.taskId} is ${currentStatus} since this was queued`;
  if (TERMINAL_TASK.has(currentStatus) && now - m.queuedAt > DONE_NOTICE_TTL_MS) return `task #${m.taskId} ${currentStatus} notice older than 2h`;
  return null;
}

// #787 part 2: a pane the board cannot read. A message queued with "target screen not recognised"
// carries `unreadSince` (when that reason began for it; any other reason clears it and `toldAt`).
// Once a target's oldest such message is UNREAD_TELL_MS old, the drain reports the target ONCE
// (`toldAt` on its messages marks the episode told). The episode ends when the pane reads as
// anything else, or its messages deliver, expire or are dropped; the next one is told again.
export const UNREAD_REASON = 'target screen not recognised';
export const UNREAD_TELL_MS = 5 * 60e3;

/** The message after a drain attempt, with its unread clock kept, started or cleared (pure). */
export function markUnread(m, now) {
  if (m.lastReason === UNREAD_REASON) return { ...m, unreadSince: m.unreadSince ?? now };
  if (m.unreadSince == null && m.toldAt == null) return m;
  const { unreadSince, toldAt, ...rest } = m;
  return rest;
}

/** Targets to tell about now (pure): unread for at least UNREAD_TELL_MS, not told this episode.
 *  → [{ to, minutes, count }] */
export function unreadableTargets(msgs, now) {
  const by = new Map();
  for (const m of msgs) {
    if (m.unreadSince == null) continue;
    const g = by.get(m.to) || { to: m.to, since: m.unreadSince, count: 0, told: false };
    g.since = Math.min(g.since, m.unreadSince);
    g.count += 1;
    if (m.toldAt != null) g.told = true;
    by.set(m.to, g);
  }
  return [...by.values()]
    .filter((g) => !g.told && now - g.since >= UNREAD_TELL_MS)
    .map((g) => ({ to: g.to, minutes: Math.floor((now - g.since) / 60e3), count: g.count }));
}

/** Who hears about an unreadable target (pure): the ticker always; Mission Control too, unless the
 *  target IS Mission Control (its notice would queue behind the very screen it is about).
 *  `nameOf(x)` resolves an address to its directory name (null = unknown, then the address counts). */
export function unreadableNotices(unreadable, { mcName, nameOf = () => null }) {
  return (unreadable || []).map((u) => ({ text: unreadableText(u), tellMc: (nameOf(u.to) || u.to) !== mcName }));
}

/** The words of the notice (pure; the board's own, no message text). */
export const unreadableText = (u) => `${u.to} has not been readable for ${u.minutes} min; ${u.count} message(s) waiting; check its pane`;

// Every read-modify-write of an outbox file goes through ONE promise chain per
// file (like the ledger's writer): a message queued while a drain is typing into
// panes must never be overwritten by that drain's final write (gate wakes included).
const outboxChains = new Map();
function withOutbox(file, fn) {
  const prev = outboxChains.get(file) || Promise.resolve();
  const next = prev.then(fn, fn);
  outboxChains.set(file, next.catch(() => {}));
  return next;
}
const outboxKey = (m) => `${m.to}\u0000${m.queuedAt}\u0000${m.line}`;
const draining = new Set();
/** #962 PR 2 (MC's A2, A3): outbox drains running now, and a promise for every outbox write queued so far. Reads only. */
export const drainsInFlight = () => draining.size;
export const outboxIdle = () => Promise.all([...outboxChains.values()]).then(() => {}, () => {});

/**
 * One pass over queued messages. Returns {delivered, expired, dropped, still}.
 * Delivery (screen reads + typing, seconds per message) runs OUTSIDE the lock on
 * a copy; the final write re-reads the file under the lock and only removes or
 * updates the entries this pass handled, so anything queued meanwhile survives.
 * A second drain of the same file while one runs returns at once (`busy`).
 */
export async function drainOutbox({ file = OUTBOX_FILE, now = Date.now(), resolve, deliver = deliverNow, taskStatus = async () => undefined, holdOpen = async () => undefined } = {}) {
  const empty = { delivered: [], expired: [], dropped: [], still: [] };
  if (draining.has(file)) return { ...empty, busy: true };
  draining.add(file);
  try {
    const box = await withOutbox(file, () => readOutbox(file));
    if (!box.length) return empty;
    const delivered = []; const expired = []; const dropped = []; const still = [];
    const gone = new Set(); const updated = new Map();
    for (const m of box) {
      if (now - m.queuedAt > OUTBOX_TTL_MS) { expired.push(m); gone.add(outboxKey(m)); continue; }
      if (m.taskId) {
        const cur = await taskStatus(m.taskId);
        const why = cur === undefined ? null : staleReason(m, cur, now);   // undefined = ledger not consulted
        if (why) { dropped.push({ ...m, dropReason: why }); gone.add(outboxKey(m)); continue; }
      }
      // a "not approved yet" notice is true only while its gate or request still waits: once that
      // was decided the agent has (or will get) the decision itself, and the old notice would
      // contradict it. `false` = no longer waiting; undefined = not consulted, so it is kept.
      if (m.kind === HOLD_KIND && (await holdOpen(m)) === false) { dropped.push({ ...m, dropReason: 'decided since this was queued' }); gone.add(outboxKey(m)); continue; }
      const agent = await resolve(m.to);
      let next;
      if (!agent) next = { ...m, lastReason: 'target not in directory' };
      else {
        const r = await deliver(agent, m.line, { wake: m.wake });
        if (r.delivered) { delivered.push(m); gone.add(outboxKey(m)); continue; }
        next = { ...m, attempts: (m.attempts || 0) + 1, lastReason: r.queued };
      }
      updated.set(outboxKey(m), markUnread(next, now));
    }
    const unreadable = unreadableTargets([...updated.values()], now);
    for (const u of unreadable) {
      for (const [k, m] of updated) if (m.to === u.to && m.unreadSince != null) updated.set(k, { ...m, toldAt: now });
    }
    const kept = await withOutbox(file, async () => {
      const cur = await readOutbox(file);
      const out = cur.filter((m) => !gone.has(outboxKey(m))).map((m) => updated.get(outboxKey(m)) || m);
      await writeJsonAtomic(file, out);
      return out;
    });
    for (const m of kept) still.push(m);
    return { delivered, expired, dropped, still, unreadable };
  } finally { draining.delete(file); }
}

// A "hold" is the board telling an agent that something is NOT approved yet (a pane answer or a
// typed approval that waits for the owner's confirm click, or one the owner rejected). A later
// comment must not swallow it: an agent that never hears it goes on waiting for nothing, or acts.
// It carries `ref` ({ gate } or { approval: true }) so the drain can drop it once that was decided.
export const HOLD_KIND = 'hold';
// 'duty' (#964): a reminder Mission Control set for itself, kept by the board; a later message must not replace it
// 'landing' (#962 PR 2): the landing chain's last word on a landing (live, stopped, superseded); never replaced
export const NEVER_SUPERSEDED = new Set(['approval', 'done', 'decision', 'gate', 'context', HOLD_KIND, 'duty', 'landing', 'parked']);
export function enqueue(msg, file = OUTBOX_FILE) {
  return withOutbox(file, async () => {
    let box = await readOutbox(file);
    // one pending wake per (target, text) — no storms; and a newer wake about
    // the same task SUPERSEDES the older one (only the latest state is useful)
    if (box.some((m) => m.to === msg.to && m.line === msg.line)) return box.length;
    // (a queued done notice, approval or decision — including a guardrails gate
    // decision — is never superseded: a later comment must not swallow "Task #N done"
    // or "GATE g8 APPROVED — run it" (#343: g8's wake was replaced by MC's next message);
    // nor a hold, "not approved yet": Mission Control's review of the pane-answer change)
    if (msg.taskId) box = box.filter((m) => !(m.to === msg.to && m.taskId === msg.taskId && !NEVER_SUPERSEDED.has(m.kind)));
    box.push(msg);
    await writeJsonAtomic(file, box);
    return box.length;
  });
}

/** Remove queued messages matching `pred` (serialised with drain + enqueue). Returns the removed ones. */
export function dropFromOutbox(pred, file = OUTBOX_FILE) {
  return withOutbox(file, async () => {
    const box = await readOutbox(file);
    const keep = box.filter((m) => !pred(m));
    if (keep.length !== box.length) await writeJsonAtomic(file, keep);
    return box.filter((m) => pred(m));
  });
}

// ---- launch kick (fixes the "prompt lands in the input box but never submits" race) ----

const READY_TIMEOUT_MS = 120_000;

/**
 * Wait for a freshly launched claude TUI to be ready, then submit a one-line
 * pointer to the brief and verify it started working. Never answers dialogs
 * (trust-folder etc.) — reports them instead.
 */
export async function kickSession({ workspace, line, name, vendor, run = cmux, sleep = delay, now = () => Date.now(), registry = readRegistry, timeoutMs = READY_TIMEOUT_MS }) {
  const t0 = now();
  let state = 'unknown';
  // the pane's engine (#812): a Gemini pane is read by the Gemini rules only (#811)
  const read = (out) => classifyScreen(out, { vendor });
  while (now() - t0 < timeoutMs) {
    const s = await run(['read-screen', '--workspace', workspace]);
    state = s.err ? 'unknown' : read(s.out).state;
    if (state === 'ready') break;
    if (state === 'dialog' && now() - t0 > 15_000) {
      return { ok: false, reason: 'dialog on screen at launch (trust-folder / permission prompt) — needs a human', state };
    }
    await sleep(2000);
  }
  if (state !== 'ready') return { ok: false, reason: `session never became ready (last state: ${state})`, state };

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt === 1) {
      await run(['send', '--workspace', workspace, '--', line]);
      await sleep(500);
    }
    await run(['send-key', '--workspace', workspace, 'enter']);
    await sleep(4000);
    const regs = name ? await registry() : [];
    const mine = regs.find((r) => r.name === name);
    const s = await run(['read-screen', '--workspace', workspace]);
    const c = read(s.out);
    if (mine?.status === 'busy' || c.state === 'busy' || (c.state === 'draft' && c.busy)) return { ok: true, attempt };
    if (c.state === 'dialog') return { ok: true, attempt, note: 'working (already at a permission prompt)' };
    if (c.state === 'ready' && attempt > 1) {
      // input empty and not busy: it ran and finished very fast, or it was eaten
      return { ok: true, attempt, note: 'input cleared (turn may have finished already)' };
    }
  }
  return { ok: false, reason: 'prompt typed but never submitted after 3 Enters' };
}

// ---- restore-name check -------------------------------------------------------

/**
 * The name a session comes back with after `cmux restore` / --resume. cmux
 * replays the CAPTURED launch arguments, so a `--name` given at launch wins
 * over a later /rename (verified: launch as alpha → /rename beta → restore →
 * alpha). Otherwise the transcript's last agent-name record wins;
 * with neither, Claude derives a fresh random one (cwd + hex).
 */
export function expectedRestoreName(launchArgs = [], transcriptName = null) {
  const i = launchArgs.findIndex((a) => a === '--name' || a === '-n');
  if (i >= 0 && launchArgs[i + 1]) return launchArgs[i + 1];
  const eq = launchArgs.find((a) => a.startsWith('--name='));
  if (eq) return eq.slice(7);
  return transcriptName || null;
}

/** The durable name a session will come back with after --resume / cmux restore. */
export async function persistedNameFor(transcriptPath) {
  try {
    const text = await readFile(transcriptPath, 'utf8');
    let name = null;
    for (const m of text.matchAll(/"type":"agent-name","agentName":"([^"]+)"/g)) name = m[1];
    return name;
  } catch { return null; }
}

// ---- session name ↔ workspace title --------------------------------------------

/** Claude agents whose live session name drifted from their title-derived name. */
export function nameDrift(entries) {
  return entries.filter((e) => e.vendor === 'claude' && e.status !== 'closed' && e.live && !e.live.nameOk && !e.nameCollision);
}

/**
 * Type `/rename <name>` into an idle Claude pane (never into a dialog, a busy
 * turn or someone's draft). /rename is a local slash command: no model turn.
 */
export async function ensureSessionName(agent, { run = cmux, sleep = delay, registry = readRegistry } = {}) {
  if (agent.vendor !== 'claude' || !agent.workspaceId) return { skipped: 'not a claude workspace' };
  if (agent.live?.nameOk) return { ok: true, unchanged: true };
  const s = await run(['read-screen', '--workspace', agent.workspaceId]);
  const { state } = classifyScreen(s.out);
  if (state !== 'ready') return { skipped: `pane not ready (${state})` };
  await run(['send', '--workspace', agent.workspaceId, '--', `/rename ${agent.name}`]);
  await sleep(400);
  await run(['send-key', '--workspace', agent.workspaceId, 'enter']);
  await sleep(1500);
  const regs = await registry();
  const mine = regs.find((r) => r.sessionId === agent.live?.sessionId);
  return mine?.name === agent.name ? { ok: true, from: agent.live?.liveName, to: agent.name } : { ok: false, reason: 'rename not confirmed in session registry' };
}
