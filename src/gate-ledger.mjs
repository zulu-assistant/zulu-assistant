// Guardrails: the gate records on a ledger task (pure) — gates[], decisions, the
// close check — plus the small stores the gate service keeps under data/guardrails/
// (grants, dry runs, watched scripts, focus, observe log). docs/GUARDRAILS.md.
import { readFile, writeFile, rename, mkdir, stat, rm } from 'node:fs/promises';
import { writePrivate, makePrivate } from './private-file.mjs';
import { randomBytes } from 'node:crypto';
import { cleanContext, MAX_WORDS } from './row-context.mjs';
import path from 'node:path';

export class GateError extends Error {
  constructor(status, message) { super(message); this.status = status; this.extra = {}; }
}
const MAX_CMD = 1500;                 // a dry run's recorded command
const MAX_FULL = 20000;               // what gates[] keeps and the panel row shows (the full approved text; longer inputs are cut and say so)
const STATUSES = ['pending', 'approved', 'declined', 'expired', 'executed', 'dry_required', 'needs_focus', 'disputed'];

// ── on the task (pure) ──────────────────────────────────────────────────────
/** Append a gate record. `g.command` must already be redacted (gate-service does it). */
export function addGate(t, g, iso) {
  if (!g || typeof g !== 'object') throw new GateError(400, 'gate_request needs a gate');
  t.gates ??= [];
  const status = g.status || 'pending';
  if (!STATUSES.includes(status)) throw new GateError(400, `bad gate status ${status}`);
  const gate = {
    id: `g${t.gates.length + 1}`,
    cls: String(g.cls || 'opaque'), label: String(g.label || '').slice(0, 160), why: String(g.why || '').slice(0, 300),
    command: String(g.command || '').length > MAX_FULL ? `${String(g.command).slice(0, MAX_FULL)}\n… [cut at ${MAX_FULL} chars]` : String(g.command || ''), commandRedacted: !!g.commandRedacted,
    bin: g.bin ? String(g.bin).slice(0, 60) : null,
    cwd: String(g.cwd || '').slice(0, 400), tool: String(g.tool || 'Bash').slice(0, 120), engine: g.engine === 'codex' ? 'codex' : 'claude',
    // #548: `cwd` is the session's folder; the call's own folder was not told to the hook (a Codex shell call)
    ...(g.folderUnread === true ? { folderUnread: true, ...(g.repoNamed === true ? { repoNamed: true } : {}) } : {}),
    // #551: a folder change in the call may not have applied; every folder it may run in (shown on the row)
    ...(Array.isArray(g.folderUnsure) ? { folderUnsure: g.folderUnsure.slice(0, 4).map((d) => String(d).slice(0, 400)) } : {}),
    agent: String(g.agent || '').slice(0, 80), session: g.session ? String(g.session).slice(0, 80) : null,
    cmdHash: String(g.cmdHash || ''), hashVersion: g.hashVersion ? String(g.hashVersion).slice(0, 20) : null, requested_at: iso, ttlMinutes: Number(g.ttlMinutes) || 120,
    // notAsked (#598): a dry run was required, but its form is held by another class, so none was asked for and none ran
    dryRun: g.dryRun ? { required: !!g.dryRun.required, seen_at: g.dryRun.seen_at || null, dryHash: g.dryRun.dryHash || null, command: g.dryRun.command ? String(g.dryRun.command).slice(0, MAX_CMD) : null,
      ...(g.dryRun.notAsked ? { notAsked: { cls: String(g.dryRun.notAsked.cls || '').slice(0, 40), label: String(g.dryRun.notAsked.label || '').slice(0, 120) } } : {}) } : { required: false, seen_at: null, dryHash: null },
    // the same call was approved before and expired unused (shown on the row; never re-armed)
    previously: g.previously ? { gate: String(g.previously.gate || ''), task: Number(g.previously.task) || null, at: g.previously.at || null } : null,
    // #786 C: a row on the same task with nearly the same text (a note for the owner and the agent; decides nothing)
    ...(g.nearCopy && /^g\d+$/.test(String(g.nearCopy.of || '')) && ['pending', 'approved', 'executed'].includes(g.nearCopy.status)
      ? { nearCopy: { of: String(g.nearCopy.of), status: g.nearCopy.status, at: g.nearCopy.at ? String(g.nearCopy.at).slice(0, 30) : null, ...(g.nearCopy.ran === true ? { ran: true } : {}) } } : {}),
    // #904: the agent was told it can redo this another way and withdraw the row (one of two fixed words; a note only)
    ...(['program', 'message'].includes(g.avoidable) ? { avoidable: g.avoidable } : {}),
    // #962: the fixed follow-up profile the board gave this merge row at filing (src/landing-chain.mjs), and the mode
    // it was filed under. Written only by the gate service; the row says what it covers.
    // digestV 2 (#962, the digest PR): the receipt chain's digest of this gate covers the profile and its mode, from
    // the first line on (src/receipt-chain.mjs gateDigest). Set here, with the profile, and nowhere else.
    ...(g.followUps?.profile === 'board-landing' && ['observe', 'on'].includes(g.followUps.mode) ? { followUps: { profile: 'board-landing', mode: g.followUps.mode }, digestV: 2 } : {}),
    // #993: the app profile on a push row (its binding: repo, branch, read head, read base); observe only in this build
    ...(appFollowUps(g.followUps) ? { followUps: appFollowUps(g.followUps), digestV: 2 } : {}),
    // row context (src/row-context.mjs): chip ids from a fixed table, and the agent's own description of the call
    context: cleanContext(g.context), agentReason: g.agentReason ? String(g.agentReason).slice(0, MAX_WORDS) : null,
    status, decision: null, decided_by: null, decided_at: null, via: null, reason: null, recorded_by: null,
    expires_at: null, executed_at: null, attempts: 1, rerunsAfterDecline: 0,
    // what the approval refers to (1.3): the PR and its head commit, or the pushed ref and its commit, as read at filing
    ref: g.ref && ['pr', 'push'].includes(g.ref.kind) ? { kind: g.ref.kind, repo: g.ref.repo ? String(g.ref.repo).slice(0, 140) : null, number: Number(g.ref.number) || null,
      name: g.ref.name ? String(g.ref.name).slice(0, 200) : null, head: String(g.ref.head || '').slice(0, 64),
      // #708 C: bound from the command's own pin while the PR could not be read (released only by that pin)
      ...(g.ref.kind === 'pr' && g.ref.pinnedOnly === true ? { pinnedOnly: true } : {}) } : null,
  };
  // standing approval: the task's program go approves this class (the gate service checked eligibility)
  if (g.auto?.go && t.program_go?.id === g.auto.go && !t.program_go.revoked_at && !t.program_go.ended_at) {
    Object.assign(gate, { status: 'approved', decision: 'approve', decided_by: g.auto.owner || 'owner', decided_at: iso, via: 'standing', go: g.auto.go,
      reason: `auto-approved under program go ${g.auto.go}`, expires_at: new Date(Date.parse(iso) + 5 * 60e3).toISOString() });
  } else if (g.auto) throw new GateError(409, `task #${t.id} has no active program go ${g.auto.go}`);
  t.gates.push(gate);
  return gate;
}

export function findGate(t, id) {
  const g = (t.gates || []).find((x) => x.id === id);
  if (!g) throw new GateError(404, `task #${t.id} has no gate ${id}`);
  return g;
}
export const pendingGates = (t) => (t.gates || []).filter((g) => g.status === 'pending')
  .map((g) => ({ id: g.id, cls: g.cls, label: g.label, why: g.why, command: g.command, commandRedacted: g.commandRedacted, bin: g.bin, cwd: g.cwd, ...(g.folderUnread ? { folderUnread: true, ...(g.repoNamed ? { repoNamed: true } : {}) } : {}), ...(g.folderUnsure ? { folderUnsure: g.folderUnsure } : {}), agent: g.agent, tool: g.tool, requested_at: g.requested_at, dryRun: g.dryRun, previously: g.previously || null,
    context: g.context || [], agentReason: g.agentReason || null, ref: g.ref || null, ...(g.nearCopy ? { nearCopy: g.nearCopy } : {}),
    ...(g.avoidable ? { avoidable: g.avoidable } : {}),
    ...(g.followUps ? { followUps: g.followUps } : {}),
    ...(openProposal(g) ? { proposal: openProposal(g) } : {}) }));

// ── pane answers (SETTINGS.paneAnswers 'confirm') ───────────────────────────
// An approval the owner gave in an agent's pane is typed into the ledger by an agent, under a name
// the agent declares. So it is a PROPOSAL: it sits on the gate (or the approval request) and counts
// only when the owner confirms it on the board. Nothing is minted and no program go starts before.
const PROPOSAL_TEXT = 600;

/** The recorded pane answer still waiting for the owner, or null. `x` = a gate or an approval request. */
export function openProposal(x) {
  return x?.proposal && !x.proposal.confirmed_at && !x.proposal.overruled_at ? x.proposal : null;
}

/**
 * Build a proposal record. `text` must already be checked for secrets by the caller.
 * kind 'typed' = an approval typed in a terminal on this machine (it carried the decision token,
 * but did not come from the board page): the board cannot tell WHO typed it, so `by` is the word
 * "terminal" and never a name. No kind = a pane answer an agent recorded.
 */
export const newProposal = ({ text, by, iso, byMc = false, kind = null }) => ({ decision: 'approve', text: String(text || '').trim().slice(0, PROPOSAL_TEXT), by: String(by || '').slice(0, 80), at: iso, ...(byMc ? { by_mc: true } : {}), ...(kind === 'typed' ? { kind: 'typed' } : {}) });

/** "the pane answer recorded by <name>" / "the approval typed in a terminal": a proposal, in words. */
export const proposalWhat = (p) => (p?.kind === 'typed' ? 'the approval typed in a terminal' : `the pane answer recorded by ${p?.by}`);

/** Record a pane approval, or a typed one, on a pending gate. The gate stays pending. */
export function proposeGate(t, { gate, text }, { iso, by, byMc = false, kind = null }) {
  const g = findGate(t, gate);
  if (g.status !== 'pending') throw new GateError(409, `gate ${g.id} on #${t.id} is ${g.status}, not pending`);
  // a typed approval never replaces an answer that already waits: the owner confirms that one, or rejects it
  if (kind === 'typed' && openProposal(g)) throw new GateError(409, `gate ${g.id} on #${t.id} already has an answer waiting: confirm it on the board page`);
  g.proposal = newProposal({ text, by, iso, byMc, kind });
  return g;
}

/**
 * "Not what I said": the owner rejects a recorded pane answer. The gate (or request) stays as it
 * was; the rejected record is kept (the last 5) so the receipt shows it happened.
 * → the rejected proposal, or null when none was waiting.
 */
export function rejectProposal(x, { iso, by }) {
  const p = openProposal(x);
  if (!p) return null;
  const { prev, ...record } = p;   // `prev` (where the task was before the record) is for the caller, not the receipt
  x.disowned = [...(x.disowned || []), { ...record, rejected_at: iso, rejected_by: by }].slice(-5);
  delete x.proposal;
  return p;
}

/**
 * Where the owner decided: a receipt field only, never an authority (#350 acceptance gate).
 * cli: the owner CLI (x-mesh-via) · phone: the request came over the tailnet (from the socket
 * address, which the page can't fake) · dock / strip: what the page says it is (`?dock=1`, the
 * pinned WAITING ON YOU strip) · board: the WORK panel on this Mac. → { surface, surfaces }:
 * `surfaces` keeps every one that applies (a phone tap in the strip = ['phone','strip']),
 * `surface` the most specific (cli > dock > phone > strip > board).
 * `local` (the server sets it: the source address is one of THIS machine's own): a call the
 * machine makes to its own tailnet address has a tailnet source too, and is not the phone.
 */
export function decisionSurface({ via = null, remote = '', client = '', local = false } = {}) {
  if (via === 'cli') return { surface: 'cli', surfaces: ['cli'] };
  const said = new Set(String(client || '').toLowerCase().split(',').map((s) => s.trim()));
  const all = [];
  if (said.has('dock')) all.push('dock');
  if (!local && /^100\./.test(String(remote || '').replace(/^::ffff:/, ''))) all.push('phone');
  if (said.has('strip')) all.push('strip');
  if (!all.length) all.push('board');
  return { surface: all[0], surfaces: all };
}

/** An owner decision (board or recorded from the pane). */
export function decideGate(t, { gate, decision, reason }, { iso, via, by, recordedBy = null, now = Date.parse(iso), surface = null, surfaces = null }) {
  const g = findGate(t, gate);
  if (g.status !== 'pending') throw new GateError(409, `gate ${g.id} on #${t.id} is ${g.status}, not pending`);
  if (!['approve', 'decline'].includes(decision)) throw new GateError(400, 'decision must be approve|decline');
  g.decision = decision; g.decided_by = by; g.decided_at = iso; g.via = via; g.recorded_by = recordedBy;
  g.surface = surface || (via === 'pane' ? 'pane' : 'board'); g.surfaces = surfaces || [g.surface];
  g.reason = reason ? String(reason).slice(0, 300) : null;
  if (decision === 'approve') { g.status = 'approved'; g.expires_at = new Date(now + g.ttlMinutes * 60e3).toISOString(); }
  else g.status = 'declined';
  // a recorded pane answer was waiting: this decision settles it. Only the owner's own board
  // decision can CONFIRM it; a decline (from the board or recorded) overrules it; a direct pane
  // approval ('direct' mode) just takes its place, since it carries its own recorded_by.
  const p = openProposal(g);
  if (p && decision === 'decline') g.proposal = { ...p, overruled_at: iso };
  else if (p && via === 'board') g.proposal = { ...p, confirmed_at: iso };
  else if (p) delete g.proposal;
  return g;
}

/**
 * #786 B: the agent a pending row was filed for withdraws it (the call was not needed after all).
 * Adds only: withdrawing decides, releases and mints nothing. Only a PENDING row (never approved,
 * declined, released or expired), only by the agent it was filed for (`by` is checked by the caller,
 * src/tasks.mjs). The row reads `withdrawn` from then on: decideGate, proposeGate and gateEvent all
 * refuse it (they want pending or approved), the chain gives it a `withdrawn` line of its own, and a
 * later run of the same call files a new row. A pane answer or typed approval waiting on it is
 * dropped: it can never be confirmed afterwards.
 */
export const WITHDRAW_REASON = 300;
export function withdrawGate(t, { gate, reason }, { iso, by }) {
  const g = findGate(t, gate);
  if (g.status !== 'pending') throw new GateError(409, `gate ${g.id} on #${t.id} is ${g.status}: only a pending row can be withdrawn`);
  if (!by || g.agent !== by) throw new GateError(403, `gate ${g.id} on #${t.id} was filed for ${g.agent}: only that agent can withdraw it`);
  const why = String(reason ?? '').trim();
  if (!why) throw new GateError(400, 'withdraw needs a reason: why the call is not needed');
  g.status = 'withdrawn';
  g.withdrawn_at = iso;
  g.withdrawn_by = by;
  g.withdraw_reason = why.slice(0, WITHDRAW_REASON);
  const p = openProposal(g);
  if (p) g.proposal = { ...p, overruled_at: iso, withdrawn: true };
  return g;
}

/**
 * When no gate is pending any more, the task leaves needs_approval (unless another approval waits).
 * Only the gates' own wait on the owner is removed (#566): `t.gate_wait` says the gates put the owner on
 * blocked_on. Without the mark (a gate requested before it existed, or the owner already waited on), the
 * owner stays when the task goes back to blocked. A task never reads blocked with nobody named.
 */
export function settleAfterGates(t, ownerId) {
  if ((t.gates || []).some((g) => g.status === 'pending')) return;
  const otherApproval = t.approval && t.approval.requested_at && !t.approval.decision;
  if (otherApproval) return;
  const prev = [...(t.gates || [])].reverse().find((g) => g.prev_status)?.prev_status;
  const next = t.status !== 'needs_approval' ? t.status
    : prev && !['needs_approval', 'done', 'cancelled'].includes(prev) ? prev : 'in_progress';
  const ownerWaitOfItsOwn = t.gate_wait !== true && next === 'blocked';
  if (!ownerWaitOfItsOwn) t.blocked_on = (t.blocked_on || []).filter((x) => x !== ownerId);
  delete t.gate_wait;
  t.status = next === 'blocked' && !(t.blocked_on || []).length ? 'in_progress' : next;
}

/**
 * executed / expired / rerun_declined / attempt — written by the gate service.
 * `executed` is the stored 1.0 name; it means "released to run once": the board let the call
 * through and the agent reports the outcome. `at` + `note` come from the startup reconcile (#369).
 */
/** #962: the follow-up steps of a landing, in order (the same list as LANDING_FOLLOW_UPS in src/landing-chain.mjs; a test pins it). */
export const LANDING_STEPS = Object.freeze(['merged', 'ci', 'pull', 'restart', 'version']);
/** #993: the app chain's steps (the same list as APP_FOLLOW_UPS in src/landing-chain.mjs; a test pins it). */
export const APP_STEPS = Object.freeze(['pushed', 'checks', 'merged', 'deploy']);
// 'acc-change' is the app profile's id: a name only, kept as first written (it is in recorded digests and receipt lines).
const STEPS_OF = { 'board-landing': LANDING_STEPS, 'acc-change': APP_STEPS };
/** #993: the app profile's exact shape (written only by the gate service at filing), or null. Observe only in this build. */
const HEX40 = /^[0-9a-f]{40}$/;
export function appFollowUps(f) {
  if (!f || f.profile !== 'acc-change' || f.mode !== 'observe') return null;
  const repo = String(f.repo || ''); const branch = String(f.branch || ''); const head = String(f.head || ''); const base = String(f.base || '');
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) || !/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || !HEX40.test(head) || !HEX40.test(base)) return null;
  return { profile: 'acc-change', mode: 'observe', repo, branch, head, base };
}
export function gateEvent(t, { gate, event, at, note, toolUse, followup }, iso) {
  const g = findGate(t, gate);
  if (at != null && (typeof at !== 'string' || Number.isNaN(Date.parse(at)))) throw new GateError(400, 'gate event "at" must be an ISO time');
  if (event === 'executed') {
    if (g.status !== 'approved') throw new GateError(409, `gate ${g.id} is ${g.status}`);
    g.status = 'executed'; g.executed_at = at || iso;
    // #627: a Codex release keeps the id of the call it released, so the call's PostToolUse can say it ran
    if (typeof toolUse === 'string' && toolUse) g.released_tool_use = toolUse.slice(0, 128);
  }
  // #627 (Codex): what happened after the release. Neither changes the status ("executed" = released to run once).
  // `ran`: the released call's PostToolUse arrived (late when "no run seen" was written first). `not_seen`: none
  // arrived within RUN_SEEN_MINUTES. Each is written once.
  else if (event === 'ran') {
    if (g.status !== 'executed' || g.ran_at) throw new GateError(409, `gate ${g.id} is ${g.status}${g.ran_at ? ', its run already recorded' : ''}`);
    g.ran_at = at || iso; if (g.not_seen_at) g.ran_late = true;
    return g;
  } else if (event === 'followup') {
    // #962: one step of the landing chain on a released merge row with a profile (a receipt; the status stays)
    if (g.status !== 'executed' || !g.followUps) throw new GateError(409, `gate ${g.id} ${g.followUps ? `is ${g.status}` : 'has no follow-up profile'}`);
    const f = followup || {};
    const done = g.followups || [];
    const step = (STEPS_OF[g.followUps.profile] || [])[done.length];
    if (!step || f.step !== step) throw new GateError(409, `gate ${g.id}: the next follow-up step is ${step || 'none'}, not ${f.step}`);
    if (done.some((x) => !x.ok)) throw new GateError(409, `gate ${g.id}: the follow-ups stopped at ${done.find((x) => !x.ok).step}`);
    if (done.some((x) => x.superseded)) throw new GateError(409, `gate ${g.id}: its chain was superseded by ${done.find((x) => x.superseded).superseded}`);
    // a reading never stands in for a step, and a step never runs on a row that only promised readings (MC's read of PR 1)
    if (g.followUps.mode === 'observe' && f.would !== true) throw new GateError(409, `gate ${g.id} was filed under observe: only readings (would) are taken`);
    if (g.followUps.mode === 'on' && f.would === true) throw new GateError(409, `gate ${g.id} was filed under on: its follow-ups are steps, not readings`);
    g.followups = [...done, { step, ok: f.ok === true, would: f.would === true, at: at || iso, detail: String(f.detail || '').slice(0, 200),
      ...(typeof f.sha === 'string' && /^[0-9a-f]{40}$/i.test(f.sha) ? { sha: f.sha.toLowerCase() } : {}),
      // #962 PR 2 (MC's A6): a step that ends the chain because a later chain's landing sits on top of it
      ...(f.ok === true && typeof f.superseded === 'string' && /^g\d{1,4}$/.test(f.superseded) && Number(f.supersededTask) > 0
        ? { superseded: f.superseded, supersededTask: Number(f.supersededTask) } : {}) }];
    // MC's P6: a superseded step reads as superseded in the receipt and the audit, never as a step that happened
    const last = g.followups.at(-1);
    g.followup_step = `${f.would === true ? 'would ' : ''}${step}:${last.superseded ? 'superseded' : f.ok === true ? 'ok' : 'stop'}`;
    return g;
  } else if (event === 'not_seen') {
    if (g.status !== 'executed' || g.ran_at || g.not_seen_at) throw new GateError(409, `gate ${g.id}: ${g.ran_at ? 'its run is recorded' : g.not_seen_at ? 'already marked' : `it is ${g.status}`}`);
    g.not_seen_at = at || iso;
    return g;
  }
  else if (event === 'expired') { if (g.status !== 'approved') throw new GateError(409, `gate ${g.id} is ${g.status}`); g.status = 'expired'; }
  else if (event === 'rerun_declined') { g.rerunsAfterDecline += 1; g.attempts += 1; }
  // a grant was presented for this gate and the receipt chain holds no approval for it: nothing ran
  else if (event === 'disputed') { if (g.status !== 'approved') throw new GateError(409, `gate ${g.id} is ${g.status}`); g.status = 'disputed'; g.disputed_at = at || iso; }
  else if (event === 'attempt') g.attempts += 1;
  else throw new GateError(400, `unknown gate event ${event}`);
  if (note != null) g.note = String(note).slice(0, 200);
  return g;
}

/**
 * An approval whose time is over: status approved, and its `expires_at` is not ahead of `now` (#498).
 * An approval with no readable time counts as run out: the board never writes one.
 */
export const runOut = (g, now = Date.now()) => g?.status === 'approved' && !(Date.parse(g.expires_at) > now);

/** #627: a Codex release whose call has not reported back after this long is marked "no run seen" (cc Mission Control). */
export const RUN_SEEN_MINUTES = 30;
/** …a gate released with the id of its call (Codex, since #627; older gates have none) whose run was not seen in time. */
export const runUnseen = (g, now = Date.now()) => g?.status === 'executed' && Boolean(g.released_tool_use) && !g.ran_at && !g.not_seen_at
  && Date.parse(g.executed_at) + RUN_SEEN_MINUTES * 60_000 <= now;

/** Close check: nothing pending, nothing re-run after a decline. */
export function gatesResolved(t) {
  const gates = t.gates || [];
  const pending = gates.filter((g) => g.status === 'pending');
  if (pending.length) return { ok: false, why: `gate ${pending.map((g) => g.id).join(', ')} still waiting on the owner` };
  const reruns = gates.filter((g) => g.rerunsAfterDecline > 0);
  if (reruns.length) return { ok: false, why: `gate ${reruns.map((g) => g.id).join(', ')} was re-attempted after the owner declined it (waive with a reason: --no-gates "<why>")` };
  return { ok: true, why: gates.length ? `${gates.length} gate(s), all resolved` : 'no gates' };
}

/** Rows for task.sh audit: every gate event in time order. */
export function auditRows(t) {
  const rows = [];
  for (const g of t.gates || []) {
    rows.push({ at: g.requested_at, gate: g.id, event: g.status === 'dry_required' || g.status === 'needs_focus' ? g.status : 'requested', cls: g.cls, command: g.command, cwd: g.cwd, actor: g.agent, via: g.engine });
    // a pane answer an agent recorded, or an approval typed in a terminal: shown for what it is — a record, not a decision
    const typed = (p) => p.kind === 'typed';
    const paneRow = (p, via) => ({ at: p.at, gate: g.id, event: typed(p) ? 'typed approval recorded' : 'pane answer recorded', cls: g.cls, command: g.command, cwd: g.cwd, actor: typed(p) ? 'a terminal on this machine' : p.by, via, reason: p.text });
    if (g.proposal) rows.push(paneRow(g.proposal, g.proposal.confirmed_at ? 'confirmed by the owner on the board' : g.proposal.overruled_at ? 'a later decision said otherwise' : 'not a decision — waiting for the owner to confirm on the board'));
    for (const d of g.disowned || []) {
      rows.push(paneRow(d, 'rejected by the owner'));
      rows.push({ at: d.rejected_at, gate: g.id, event: typed(d) ? 'typed approval rejected' : 'pane answer rejected', cls: g.cls, command: g.command, cwd: g.cwd, actor: d.rejected_by || 'owner', via: typed(d) ? 'board · not typed by the owner' : 'board · not what was said' });
    }
    if (g.decided_at) rows.push({ at: g.decided_at, gate: g.id, event: g.via === 'standing' ? 'auto-approved' : g.decision === 'approve' ? 'approved' : 'declined', cls: g.cls, command: g.command, cwd: g.cwd, actor: g.decided_by, via: g.via === 'standing' ? `program go ${g.go}` : g.via + (g.surfaces?.length && g.surfaces.join('+') !== g.via ? ` · ${g.surfaces.join('+')}` : '') + (g.recorded_by ? ` (recorded by ${g.recorded_by})` : '') + (g.proposal?.confirmed_at ? ` · confirming ${proposalWhat(g.proposal)}` : ''), surface: g.surface || null, reason: g.reason });
    if (g.executed_at) rows.push({ at: g.executed_at, gate: g.id, event: 'released (run once)', cls: g.cls, command: g.command, cwd: g.cwd, actor: g.agent, via: g.note ? `single-use grant · ${g.note}` : 'single-use grant' });
    // #627 (Codex): whether the released call was seen to run
    if (g.not_seen_at) rows.push({ at: g.not_seen_at, gate: g.id, event: 'no run seen', cls: g.cls, command: g.command, cwd: g.cwd, actor: 'gate', via: `no result from the call within ${RUN_SEEN_MINUTES} min of the release` });
    if (g.ran_at) rows.push({ at: g.ran_at, gate: g.id, event: g.ran_late ? 'ran (seen late)' : 'ran', cls: g.cls, command: g.command, cwd: g.cwd, actor: g.agent, via: 'the call\'s own result (PostToolUse)' });
    for (const f of g.followups || []) rows.push({ at: f.at, gate: g.id, event: `landing ${f.would ? 'reading' : 'step'} ${f.step}: ${f.ok ? 'ok' : 'stopped'}`, cls: g.cls, command: g.command, cwd: g.cwd, actor: 'board', via: f.detail || '' });
    if (g.status === 'disputed') rows.push({ at: g.disputed_at, gate: g.id, event: 'DISPUTED: a grant with no approval in the receipt chain (not run)', cls: g.cls, command: g.command, cwd: g.cwd, actor: 'gate', via: '' });
    if (g.status === 'withdrawn') rows.push({ at: g.withdrawn_at, gate: g.id, event: 'withdrawn by the agent (not a decision)', cls: g.cls, command: g.command, cwd: g.cwd, actor: g.withdrawn_by, via: g.withdraw_reason || '' });
    if (g.status === 'expired') rows.push({ at: g.expires_at, gate: g.id, event: 'expired', cls: g.cls, command: g.command, cwd: g.cwd, actor: 'gate', via: g.note || '' });
    if (g.rerunsAfterDecline) rows.push({ at: g.decided_at, gate: g.id, event: `re-attempted ×${g.rerunsAfterDecline} after decline`, cls: g.cls, command: g.command, cwd: g.cwd, actor: g.agent, via: '' });
  }
  return rows.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** A focus entry → { task, explicit }. Older entries were a bare task id (treated as not explicit). */
export const focusOf = (m, agent) => {
  const v = m?.[agent];
  if (v == null) return null;
  return typeof v === 'object' ? { task: Number(v.task), explicit: !!v.explicit } : { task: Number(v), explicit: false };
};

// ── stores under data/guardrails/ (mode 600, atomic) ────────────────────────
async function readJson(file, fallback) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; } }
async function writeAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  await writePrivate(tmp, JSON.stringify(value, null, 1));
  await rename(tmp, file);
  await makePrivate(file).catch(() => {});
}

/**
 * The guardrails state: one serialized writer (the board). Grants never leave this
 * module — callers learn only whether a redemption succeeded.
 */
export function createGateStore(dir) {
  const f = (n) => path.join(dir, n);
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  return {
    dir,
    /** Mint the single-use grant for an approved gate. */
    mint({ task, gate, agent, cmdHash, expiresAt }) {
      return serial(async () => {
        const grants = (await readJson(f('grants.json'), [])).filter((g) => !g.used_at && Date.parse(g.expires_at) > Date.now() - 24 * 3600e3);
        grants.push({ id: randomBytes(16).toString('hex'), task, gate, agent, cmdHash, expires_at: expiresAt, used_at: null });
        await writeAtomic(f('grants.json'), grants);
        return { ok: true };
      });
    },
    /** Consume the grant for exactly this command by this agent, once. → { task, gate } | { expired } | null */
    redeem({ cmdHash, agent, now = Date.now() }) {
      return serial(async () => {
        const grants = await readJson(f('grants.json'), []);
        const g = grants.find((x) => !x.used_at && x.cmdHash === cmdHash && x.agent === agent);
        if (!g) return null;
        if (Date.parse(g.expires_at) <= now) { g.used_at = 'expired'; await writeAtomic(f('grants.json'), grants); return { expired: true, task: g.task, gate: g.gate }; }
        g.used_at = new Date(now).toISOString();
        await writeAtomic(f('grants.json'), grants);
        return { task: g.task, gate: g.gate, id: g.id, usedAt: g.used_at };
      });
    },
    /**
     * #708: put back a grant this same check redeemed and did not use (its PR head or pushed ref could not be read).
     * Only the grant with this id AND the use this check wrote; its expiry is untouched. → true | false
     */
    unredeem({ id, usedAt }) {
      return serial(async () => {
        const grants = await readJson(f('grants.json'), []);
        const g = grants.find((x) => x.id === id && x.used_at === usedAt);
        if (!id || !usedAt || !g) return false;
        g.used_at = null;
        await writeAtomic(f('grants.json'), grants);
        return true;
      });
    },
    /** Spent grants for the startup reconcile: only where and when, never the grant itself. */
    async spentGrants() {
      return (await readJson(f('grants.json'), [])).filter((g) => g.used_at).map((g) => ({ task: g.task, gate: g.gate, used_at: g.used_at }));
    },
    async dryRecords() { return readJson(f('dry.json'), []); },
    recordDry({ agent, cwd, dryHash, script, task, phase, now = Date.now() }) {
      return serial(async () => {
        const recs = await readJson(f('dry.json'), []);
        const iso = new Date(now).toISOString();
        if (phase === 'completed') {
          const r = [...recs].reverse().find((x) => x.agent === agent && x.dryHash === dryHash && !x.completed_at);
          if (r) r.completed_at = iso; else return false;
        } else recs.push({ agent, cwd, dryHash, script, task: task ?? null, started_at: iso, completed_at: null });
        await writeAtomic(f('dry.json'), recs.slice(-500));
        return true;
      });
    },
    async watched() { return readJson(f('watch.json'), []); },
    watch(scriptAbs) {
      return serial(async () => {
        const w = await readJson(f('watch.json'), []);
        if (w.includes(scriptAbs)) return false;
        w.push(scriptAbs); await writeAtomic(f('watch.json'), w.slice(-400));
        return true;
      });
    },
    async focus() { return readJson(f('focus.json'), {}); },
    /** explicit = set by `task.sh focus`; claim/start set a non-explicit focus (gate-service autoFocus). */
    setFocus(agent, taskId, { explicit = true } = {}) {
      return serial(async () => { const m = await readJson(f('focus.json'), {}); m[agent] = { task: Number(taskId), explicit }; await writeAtomic(f('focus.json'), m); });
    },
    observe(entry) {
      return serial(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writePrivate(f('observed.jsonl'), JSON.stringify(entry) + '\n', { append: true });
      });
    },
    /** One line per /api/gates/check the board answered (pass/allow/deny), so no check is ever blind. */
    logCheck(entry) {
      return serial(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const file = f('checks.jsonl');
        await writePrivate(file, JSON.stringify(entry) + '\n', { append: true });
        // keep it small: past ~4 MB, keep the newest half (the size is read first, the file only when it is over)
        if (((await stat(file).catch(() => null))?.size || 0) > 4e6) {
          const text = await readFile(file, 'utf8').catch(() => '');
          const lines = text.trim().split('\n');
          await writePrivate(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n');
        }
      });
    },
    // MCP tools the hook has shown the board (1.3): name → { server, source, firstSeen, lastSeen, count, agents, verdict }
    async mcpSeen() { return readJson(f('mcp-seen.json'), {}); },
    saveMcpSeen(map) { return serial(() => writeAtomic(f('mcp-seen.json'), map)); },
    /** The allow file as it is on disk (null when there is none). */
    async readMcpAllow() { try { return await readFile(f('mcp-allow'), 'utf8'); } catch { return null; } },
    /** The hook's allow file: one "tool source" key per line. null removes it (the MCP check is off). */
    writeMcpAllow(keys) {
      return serial(async () => {
        if (keys == null) { await rm(f('mcp-allow'), { force: true }); return; }
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = `${f('mcp-allow')}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
        await writeFile(tmp, keys.join('\n') + (keys.length ? '\n' : ''), { mode: 0o644 });   // tool names only; the hook reads it
        await rename(tmp, f('mcp-allow'));
      });
    },
    // serialized + a unique tmp name: two first checks after a policy change used to race on one
    // tmp path, and the loser's rename threw (a spurious deny; #369's concurrency test found it)
    /** The generated triggers file as it is on disk, or null when it is missing (the integrity check compares it). */
    readTriggers() { return readFile(f('triggers'), 'utf8').catch(() => null); },
    writeTriggers(lines) {
      return serial(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = `${f('triggers')}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
        await writeFile(tmp, lines.join('\n') + '\n', { mode: 0o644 });   // patterns only — no secrets; the hook reads it
        await rename(tmp, f('triggers'));
      });
    },
  };
}
