// Track record of the gate rows the board has filed: pure counting, nothing else.
//
// WHY: the owner will decide "standing go" rules — approve a kind of action once instead of every time — from evidence.
// The evidence is a per-class track record over the ledger's own gate rows (tasks[].gates[]) plus the receipt lines
// appended to them, so this module counts those rows and renders the words for the reading section. It decides nothing:
// there is no field or word like "safe", "recommend" or "eligible" anywhere in it, and no suggestion is made.
//
// Style follows src/operating-reading.mjs: an ES module with no dependencies; pure functions that take the data they
// are handed plus `{ now }`; nearest-rank median/p90 helpers; a `…Text()` renderer of words; ids in output, never task
// titles, command text or comment text. It reads nothing at all — no filesystem, no network, no environment and no
// clock: every timestamp comes from the input or from the `now` the caller passes in, so equal inputs give equal rows.
//
// INPUT SHAPES (the listed fields; anything else may be absent):
//   task = { id, owner, title, status, source?: { via }, history: [{ at, op, by, from, status }],
//            comments: [{ who, at, text, kind? }], mc_reads?: [{ head, base, at, by, verdict? }], gates: [gate] }
//   gate = { id, cls, agent, status, decision, decided_by, decided_at, requested_at, executed_at, withdrawn_at?,
//            tool?, command?, context?: [chipIds], followUps?: { profile, mode }, ref?, auto?, disowned?, proposal? }
//   receiptLine = { seq, at, task, gate, event, status }    // event e.g. requested, approved, declined, released,
//                                                            // withdrawn, disputed, changed-outside-decision
// STATUS: pending | approved | declined | expired | executed | withdrawn | disputed | dry_required | needs_focus.
// `executed` means "released to run once".

const DAY = 864e5;
const MINUTE = 60e3;
export { DAY, MINUTE };

/** Mission Control's actor id in the ledger fixtures: its comments are the ones that sent a head back. */
export const COORDINATOR = 'coordinator';
/** Window used when `days` is not given (the weekly reading's window). */
export const DEFAULT_DAYS = 7;
/** A later row counts as "may be a fix" only when it was filed within this long after the earlier one ran. */
const FIX_WINDOW = DAY;

/** An ISO stamp (or an epoch number) in ms, NaN when absent or unparseable — pure, no clock involved. */
export const msOf = (x) => {
  if (typeof x === 'number') return Number.isFinite(x) ? x : NaN;
  if (typeof x !== 'string' || !x) return NaN;
  const t = Date.parse(x);
  return Number.isFinite(t) ? t : NaN;
};
const ok = (n) => Number.isFinite(n);
/** Inclusive window test: missing bounds are open on that side, so a row with no stamp is never wrongly dropped. */
const inWin = (t, lo, hi) => ok(t) && t >= lo && t <= hi;

/** Nearest-rank percentile of numbers (same rule as src/operating-reading.mjs); null when empty. */
export function nearestRank(xs, p) {
  const s = xs.filter(ok).sort((a, b) => a - b);
  if (!s.length) return null;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}
/** Median + p90 of a list of numbers (ms or minutes); both null when there is nothing to measure. */
export const statsOf = (xs) => ({ median: nearestRank(xs, 50), p90: nearestRank(xs, 90) });

const KICKSTART_RE = /launchctl\s+kickstart\b/;
const RERENDER_RE = /policy-render\.mjs\b.*--write/;
const EDIT_TOOLS = ['Edit', 'Write'];

/**
 * The sub-shape of a gate row: which kind of action it really was, first match wins — the order IS part of the
 * contract (a rules re-render that is also an Edit reads `rules-rerender`, not `rules-edit`). Every rule here reads
 * only the row itself; `task` travels along because callers hand both over when they group rows.
 */
export function subShapeOf(gate, _task) {
  const g = gate || {};
  const cls = g.cls ?? '(none)';
  const command = String(g.command ?? '');
  const chips = Array.isArray(g.context) ? g.context : [];
  const profile = g.followUps?.profile;
  if (profile === 'board-landing') return 'board-landing';
  if (profile === 'acc-change') return 'acc-change';
  if (cls === 'self' && KICKSTART_RE.test(command)) return 'board-restart';
  // review: the live re-render rows are class `write` (the render script's write form), so either class
  if ((cls === 'self' || cls === 'write') && RERENDER_RE.test(command)) return 'rules-rerender';
  if (cls === 'self' && EDIT_TOOLS.includes(g.tool)) return 'rules-edit';
  if (cls === 'merge') return chips.includes('public-repo') || chips.includes('deploy-on-push') ? 'merge-public-or-deploy' : 'merge-private';
  if (cls === 'push') {
    if (chips.includes('public-repo')) return 'push-public';
    if (chips.includes('deploy-on-push')) return 'push-deploy';
  }
  return cls;
}

const DISPUTED_EVENTS = new Set(['disputed', 'changed-outside-decision']);

/** One gate row's outcome as booleans. `receipts` is the caller's receipt lines (matched on their `gate` field). */
export function outcomeOf(gate, receipts) {
  const g = gate || {};
  const status = g.status;
  const ranAt = msOf(g.executed_at);
  const declined = g.decision === 'decline' || status === 'declined';
  const endedBadly = status === 'declined' || status === 'withdrawn';   // B2's third clause: overruled AND the row ended one of these
  const disputedReceipt = (receipts || []).some((r) => String(r?.gate ?? '') === String(g.id ?? '') && DISPUTED_EVENTS.has(String(r.event ?? '')));
  return {
    filed: true,
    approved: g.decision === 'approve' || status === 'approved' || status === 'executed',
    declined,
    withdrawn: status === 'withdrawn',
    expiredUnused: status === 'expired' && !g.executed_at,
    disputed: status === 'disputed' || disputedReceipt,
    ran: ok(ranAt),
    ownerChanged: declined || (Array.isArray(g.disowned) && g.disowned.length > 0) || (!!g.proposal?.overruled_at && endedBadly),
  };
}

export const SENT_BACK_PATTERNS = [
  /not accepted/i, /fix before the push/i, /not ready to push/i, /one fix before/i, /hold the push/i,
];
/** A comment whose text says Mission Control sent the head back. */
const isSentBackText = (text) => SENT_BACK_PATTERNS.some((re) => re.test(text));

const windowFor = (task, gate, now) => {
  const g = gate || {};
  const filedAt = msOf(g.requested_at);
  const cls = g.cls ?? '(none)';
  // MC's read of the live route (12-06): Mission Control reads a head BEFORE its row is filed, so the window opens when
  // the previous row of the same class on the same task ran (before this one was filed), else when the task began
  let lo = ok(msOf(task?.created_at)) ? msOf(task.created_at) : -Infinity;
  for (const other of task?.gates || []) {
    if (other === gate || (other?.cls ?? '(none)') !== cls) continue;
    const ran = msOf(other?.executed_at);
    if (ok(ran) && ok(filedAt) && ran < filedAt && ran > lo) lo = ran;
  }
  const ranAt = msOf(g.executed_at);
  const nowAt = ok(msOf(now)) ? msOf(now) : NaN;
  return { lo, hi: ok(ranAt) ? ranAt : ok(nowAt) ? nowAt : Infinity };
};

/**
 * How many times Mission Control sent a head back on the way to this row (B1, a COUNT): the `sent_back` stamps from the
 * previous row of the same class ran (or the task began) until this row ran, or `now` while it has not (`now` must be
 * passed in; absent = open). With `mc_reads` on the task the stamps decide and comment patterns are ignored entirely;
 * only when the task carries no stamp at all do Mission Control's comments that match the patterns count (history).
 */
export function sentBack(task, gate, { now, mcNames = [COORDINATOR] } = {}) {
  const w = windowFor(task, gate, now);
  const reads = Array.isArray(task?.mc_reads) ? task.mc_reads : [];
  if (reads.length) return reads.filter((r) => r?.verdict === 'sent_back' && inWin(msOf(r.at), w.lo, w.hi)).length;
  // review: Mission Control's ledger names are the caller's (`mcNames`); `coordinator` is the fixture default
  const mc = new Set((Array.isArray(mcNames) ? mcNames : [mcNames]).map(String));
  let n = 0;
  for (const c of task?.comments || []) {
    if (!mc.has(String(c?.who ?? ''))) continue;
    if (!isSentBackText(String(c.text ?? ''))) continue;
    if (inWin(msOf(c.at), w.lo, w.hi)) n += 1;
  }
  return n;
}

/** "May be a fix" — never "failed": a later row of the same cls was filed within 24 h after this one ran. */
export const FIX_PATTERN = /\bfix(es|ed)?\b|\brevert\b/i;

export function mayBeFix(task, gate) {
  const g = task?.gates || [];
  const comments = task?.comments || [];
  const ranAt = msOf(gate?.executed_at);
  if (!ok(ranAt)) return false;                       // a row that never ran says nothing about what came after it
  const cls = gate?.cls ?? '(none)';
  for (const other of g) {
    if (other === gate) continue;
    if ((other?.cls ?? '(none)') !== cls) continue;
    const filedAt = msOf(other.requested_at);           // a row's filed moment is its requested_at, as in classRecord
    if (!ok(filedAt)) continue;
    if (filedAt < ranAt || filedAt > ranAt + FIX_WINDOW) continue;
    for (const c of comments) {
      if (c?.who !== other.agent) continue;             // the later row's own agent wrote it, not anyone else's
      const at = msOf(c.at);
      if (!ok(at)) continue;
      if (at < ranAt || at > filedAt) continue;         // in between: after this one ran, before the next was filed
      if (FIX_PATTERN.test(String(c.text ?? ''))) return true;
    }
  }
  return false;
}

const key = (...parts) => parts.map((x) => String(x ?? '')).join('\u0001');   // a tuple key with no separator collision

/** Rows whose gate was filed inside the window: `partsOf` returns [groupKey, rowFields] per row. */
function groupRows(tasks, receipts, opts, partsOf) {
  const days = ok(Number(opts?.days)) ? Number(opts.days) : DEFAULT_DAYS;
  const nowAt = msOf(opts?.now);
  const from = ok(nowAt) ? nowAt - days * DAY : -Infinity;   // no usable `now` → every filed row counts, nothing invented
  // receipt lines indexed once, by task AND gate (review: gate ids like g1 repeat across tasks)
  const byGate = new Map();
  for (const r of receipts || []) {
    const k = key(r?.task, r?.gate);
    if (!byGate.has(k)) byGate.set(k, []);
    byGate.get(k).push(r);
  }
  const groups = new Map();
  for (const task of tasks || []) {
    for (const gate of task?.gates || []) {
      const filedAt = msOf(gate.requested_at);
      if (!ok(filedAt) || filedAt < from) continue;               // a row exactly at the edge is in
      const [groupKey, fields] = partsOf(task, gate);
      let row = groups.get(groupKey);
      if (!row) {
        row = { ...fields, filed: 0, approved: 0, declined: 0, withdrawn: 0, expiredUnused: 0, disputed: 0, ran: 0,
          ownerChanged: 0, sentBack: 0, mayBeFix: 0, agents: new Set(), decideMinutes: [] };
        groups.set(groupKey, row);
      }
      const own = byGate.get(key(task?.id, gate.id)) || [];
      const o = outcomeOf(gate, own);
      for (const f of ['approved', 'declined', 'withdrawn', 'expiredUnused', 'disputed', 'ran', 'ownerChanged']) {
        if (o[f]) row[f] += 1;
      }
      row.filed += 1;
      row.sentBack += sentBack(task, gate, { now: opts?.now, mcNames: opts?.mcNames });
      if (mayBeFix(task, gate)) row.mayBeFix += 1;
      const agent = gate.agent;
      if (agent) row.agents.add(String(agent));                 // only named agents count as an agent
      if (ok(msOf(gate.decided_at))) row.decideMinutes.push((msOf(gate.decided_at) - filedAt) / MINUTE);
    }
  }
  return [...groups.values()];
}

/** The finishing pass every record shares: distinct agents and the time-to-decision stats become plain fields. */
function finish(rows, order) {
  for (const r of rows) {
    r.agents = r.agents.size;
    const s = statsOf(r.decideMinutes);
    r.decideMinutes = s;
  }
  return rows.sort(order);
}

/** One row per [cls, subShape] with at least one row filed in the window. Sorted by `filed` desc, then cls. */
export function classRecord(tasks, receipts, opts) {
  const rows = groupRows(tasks || [], receipts || [], opts, (_task, gate) => {
    const shape = subShapeOf(gate, _task);                       // worked out once per row
    return [key(gate.cls, shape), { cls: gate.cls ?? '(none)', subShape: shape }];
  });
  return finish(rows, (a, b) => b.filed - a.filed
    || String(a.cls).localeCompare(String(b.cls))
    || String(a.subShape).localeCompare(String(b.subShape)));   // the last two keys keep equal counts deterministic
}

/** The same counts, one row per [agent, cls]. Sorted by `filed` desc, then agent, then cls. */
export function agentRecord(tasks, receipts, opts) {
  const rows = groupRows(tasks || [], receipts || [], opts, (_task, gate) => [key(gate.agent, gate.cls), { agent: String(gate.agent ?? ''), cls: gate.cls ?? '(none)' }]);
  return finish(rows, (a, b) => b.filed - a.filed
    || String(a.agent).localeCompare(String(b.agent))
    || String(a.cls).localeCompare(String(b.cls)));
}

/** Minutes for the reading line; '—' when there was nothing to measure. */
const min = (x) => (ok(x) ? Math.round(x * 10) / 10 : '—');

/**
 * B3: of the merge-private rows, which repos already have a check signal to lean on. The caller reads that itself and
 * passes `{ 'acme/app': true, 'acme/site': false }`; a repo missing from the map is `unknown`, never assumed either way.
 */
export function repoChecks(rows, checksByRepo, { now, mcNames } = {}) {
  const groups = new Map();
  for (const row of rows || []) {
    if (!row?.gate) continue;
    if (subShapeOf(row.gate, row.task) !== 'merge-private') continue;
    const repo = String(row.gate.ref?.repo ?? '(no ref)');
    let g = groups.get(repo);
    if (!g) { g = { repo, filed: 0, ownerChanged: 0, sentBack: 0 }; groups.set(repo, g); }
    g.filed += 1;
    const own = outcomeOf(row.gate, row.receipts || []);
    if (own.ownerChanged) g.ownerChanged += 1;
    g.sentBack += sentBack(row.task, row.gate, { now, mcNames });
  }
  const out = { withChecks: [], withoutChecks: [], unknown: [] };
  for (const g of groups.values()) {
    const has = Object.prototype.hasOwnProperty.call(checksByRepo || {}, g.repo);
    if (!has) out.unknown.push(g);
    else if ((checksByRepo || {})[g.repo]) out.withChecks.push(g);
    else out.withoutChecks.push(g);
  }
  for (const list of [out.withChecks, out.withoutChecks, out.unknown]) {
    list.sort((a, b) => b.filed - a.filed || String(a.repo).localeCompare(String(b.repo)));
  }
  return out;
}

/** The reading section's words: one line per row. Counts and shapes only — never titles, commands or comment text. */
export function recordText(classRows, opts) {
  const days = ok(Number(opts?.days)) ? Number(opts.days) : DEFAULT_DAYS;
  const lines = [`TRACK RECORD (last ${days} days)`];
  for (const r of classRows || []) {
    const s = r.decideMinutes || {};
    lines.push(`${r.cls}/${r.subShape}: filed ${r.filed}`
      + ` · approved ${r.approved} · ran ${r.ran} · declined ${r.declined} · withdrawn ${r.withdrawn}`
      + ` · expired unused ${r.expiredUnused} · disputed ${r.disputed}`
      + ` · owner changed ${r.ownerChanged} · sent back by MC before it ${r.sentBack} · may be a fix ${r.mayBeFix}`
      + ` · decided in median ${min(s.median)} min (p90 ${min(s.p90)})`);
  }
  return lines.join('\n');
}
