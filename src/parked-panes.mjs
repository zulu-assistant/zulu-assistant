// Codex panes: who approves, and when one is parked (#989). Pure helpers; the board's poll stage (server.mjs) does the reads.
//
// A. The mode: the newest `turn_context` of a Codex rollout (the tail the context gauge already reads) gives the
//    approval policy, the reviewer and the sandbox. A reviewer that is not the owner, or a full-access sandbox, is amber.
// B. Parked: a Codex pane whose screen reads `dialog` or `unknown` (a Codex screen the board cannot read), or a Gemini
//    pane at `dialog` (MC's add: a Gemini resident sat 40 min at its own prompt), for PARKED_MS. Every non-closed pane is read, a live task or not (paneTargets).
//    Never busy, draft, ready or shell. Nothing is ever typed into the pane.

export const PARKED_MS = 10 * 60e3;
export const parkedMode = (cfg) => (cfg && ['observe', 'on'].includes(cfg.mode) ? cfg.mode : 'off');

/** The newest turn_context in a Codex rollout tail → { approval, reviewer, sandbox, network, at } or null (pure). */
export function codexModeOf(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes('"turn_context"')) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    if (j.type !== 'turn_context') continue;
    const p = j.payload || {};
    const sp = p.sandbox_policy || {};
    return {
      approval: typeof p.approval_policy === 'string' ? p.approval_policy : null,
      reviewer: typeof (p.approvals_reviewer ?? p.approval_reviewer) === 'string' ? (p.approvals_reviewer ?? p.approval_reviewer) : null,
      sandbox: typeof sp.type === 'string' ? sp.type : typeof sp === 'string' ? sp : null,
      network: typeof sp.network_access === 'boolean' ? sp.network_access : null,
      at: j.timestamp ? Date.parse(j.timestamp) || null : null,
    };
  }
  return null;
}

const FULL = new Set(['danger-full-access', 'full-access']);
/** Why a Codex mode is amber, or null (pure). An unread field is never a reason. */
export function modeWarning(m) {
  if (!m) return null;
  if (m.reviewer && m.reviewer !== 'user') return `reviewer ${m.reviewer} (not the owner)`;
  if (m.sandbox && FULL.has(m.sandbox)) return `sandbox ${m.sandbox}`;
  return null;
}
/** The tile's short words (pure). */
export const modeText = (m) => (m ? [m.approval && `approval ${m.approval}`, m.reviewer && `reviewer ${m.reviewer}`, m.sandbox && `${m.sandbox}${m.network ? '+net' : ''}`].filter(Boolean).join(' · ') : '');

/** Is this screen state parked for this vendor? (pure) */
export function isParked(state, vendor) {
  if (vendor === 'codex') return state === 'dialog' || state === 'unknown';
  if (vendor === 'gemini') return state === 'dialog';
  return false;
}
/** A screen state that ends an episode (the pane answers again). `unreadable` (the read failed) neither starts nor ends one. */
const CLEARS = new Set(['ready', 'busy', 'draft', 'shell']);

/**
 * One pass (pure). panes: [{ agent, vendor, state, task }] for the agents read this poll (task = the task an ask goes
 * on: its focus, else its newest live task, else null). state: { episodes: { agent: { since, state, told, task, blocked } } }.
 * → { state, notices: [{ agent, vendor, state, since, minutes, task }], ends: [{ agent, episode, minutes }] }
 */
export function parkedPass(panes, state, { now = Date.now(), parkedMs = PARKED_MS } = {}) {
  const episodes = { ...(state?.episodes || {}) };
  const notices = []; const ends = [];
  for (const p of panes || []) {
    const ep = episodes[p.agent];
    if (isParked(p.state, p.vendor)) {
      if (!ep) { episodes[p.agent] = { since: now, state: p.state, told: false, task: null, blocked: false }; continue; }
      if (!ep.told && now - ep.since >= parkedMs) {
        episodes[p.agent] = { ...ep, state: p.state, told: true, task: p.task ?? null };
        notices.push({ agent: p.agent, vendor: p.vendor, state: p.state, since: ep.since, minutes: Math.round((now - ep.since) / 60e3), task: p.task ?? null });
      }
    } else if (ep && CLEARS.has(p.state)) {
      delete episodes[p.agent];
      if (ep.told) ends.push({ agent: p.agent, episode: ep, minutes: Math.round((now - ep.since) / 60e3) });
    }
  }
  return { state: { episodes }, notices, ends };
}

/**
 * MC's read of 8e09b66: the panes to read are EVERY non-closed Codex and Gemini agent with a workspace, a live task or
 * not (three agents with no live task were never read). Pure.
 */
export const paneTargets = (dir) => (dir || []).filter((a) => a && a.workspaceId && a.status !== 'closed' && ['codex', 'gemini'].includes(a.vendor));
/** What one notice does under a mode (pure): a ticker line always; under on the MC message; a block only with a task. */
export const noticePlan = (n, mode) => ({ ticker: true, message: mode === 'on', block: mode === 'on' && n.task != null });

/** The words (the board's own; no screen text). */
export const parkedText = (n) => `the ${n.agent} pane has shown a ${n.vendor === 'gemini' ? 'Gemini' : 'Codex'} ${n.state === 'dialog' ? 'prompt waiting for an answer' : 'screen the board cannot read'} for ${n.minutes} min; open it (OPEN WORKSPACE) and answer it there`;
export const endText = (e) => `the ${e.agent} pane answers again after ${e.minutes} min (parked since ${new Date(e.episode.since).toISOString().slice(11, 16)}Z)`;
