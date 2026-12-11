// Mission Control's duties, kept by the board (#964, slice C of program #961). A duty is a REMINDER with a task id:
// at its time the board sends Mission Control one message (kind `duty`, never superseded, queued like any message when
// the pane is busy, compacting or holds a draft) that says who set it and that it is not an instruction or an approval.
// It grants nothing. Before this, Mission Control's dated duties were check-ins inside its own session and ended with it.
//
// Also two lapse checks the nightly reading only wrote down: the friction log with no dated entry for 3 days, and an
// approved pick (marked with `duty pick N`) with no comment for 48 h.
//
// SETTINGS.mcDuties = { mode: 'off'|'observe'|'on', frictionLog, overdueMinutes, ownerAfterHours, frictionDays, pickHours }.
// observe = the list, the CLI, the card and a ticker line at each due time and lapse; NO message (Mission Control's own
// check-ins stay in place). on = the messages and the owner notice. Mission Control flips it with the owner after three
// duties fired on time. State: data/mc-duties.json, the board the single writer.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { containsSecret } from './secret-text.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = path.join(ROOT, 'data', 'mc-duties.json');
export const MODES = Object.freeze(['off', 'observe', 'on']);
export const dutiesMode = (cfg) => (MODES.includes(cfg?.mode) ? cfg.mode : 'off');
/** Who a duty may wake. Only Mission Control in this PR; the field exists so the residents' loop can use the list later. */
export const DUTY_AGENTS = Object.freeze(['mission-control']);
const H = 3600e3; const MIN = 60e3; const DAY = 24 * H;
export const DEFAULTS = Object.freeze({ overdueMinutes: 60, ownerAfterHours: 6, frictionDays: 3, pickHours: 48, onTimeMinutes: 10, keepEnded: 50 });
const cfgOf = (cfg = {}) => ({ ...DEFAULTS, ...Object.fromEntries(Object.entries(cfg || {}).filter(([k, v]) => k in DEFAULTS && Number(v) > 0)) });
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export class DutyError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => { throw new DutyError(400, msg); };

/**
 * A duty's time, written plainly (no cron text):
 *   once 2026-12-07T09:00Z (any ISO time)  ·  daily 08:30  ·  weekly mon 08:30  ·  every 6h (1 to 168)
 * Daily and weekly times are the board's local time.
 */
export function parseWhen(s) {
  const t = String(s || '').trim().toLowerCase();
  let m;
  if ((m = /^once\s+(\S+)$/.exec(t))) { const at = Date.parse(m[1].toUpperCase()); if (!Number.isFinite(at)) bad(`not a time: ${m[1]}`); return { kind: 'once', at: new Date(at).toISOString() }; }
  if ((m = /^daily\s+([01]?\d|2[0-3]):([0-5]\d)$/.exec(t))) return { kind: 'daily', hh: Number(m[1]), mm: Number(m[2]) };
  if ((m = /^weekly\s+(sun|mon|tue|wed|thu|fri|sat)\s+([01]?\d|2[0-3]):([0-5]\d)$/.exec(t))) return { kind: 'weekly', dow: DOW.indexOf(m[1]), hh: Number(m[2]), mm: Number(m[3]) };
  if ((m = /^every\s+(\d{1,3})h$/.exec(t)) && Number(m[1]) >= 1 && Number(m[1]) <= 168) return { kind: 'every', hours: Number(m[1]) };
  bad('when: "once <ISO time>", "daily HH:MM", "weekly <sun..sat> HH:MM" or "every <N>h"');
}
export function whenText(w) {
  const p = (n) => String(n).padStart(2, '0');
  if (w.kind === 'once') return `once ${w.at.slice(0, 16)}Z`;
  if (w.kind === 'daily') return `daily ${p(w.hh)}:${p(w.mm)}`;
  if (w.kind === 'weekly') return `weekly ${DOW[w.dow]} ${p(w.hh)}:${p(w.mm)}`;
  return `every ${w.hours}h`;
}

/** The most recent due time at or before `now` (ms), or null. `from` = when the duty was added (every-N and once). */
export function lastSlot(w, now, from) {
  if (w.kind === 'once') { const at = Date.parse(w.at); return at <= now ? at : null; }
  if (w.kind === 'every') { if (now < from) return null; return from + Math.floor((now - from) / (w.hours * H)) * w.hours * H || null; }
  const d = new Date(now);
  d.setHours(w.hh, w.mm, 0, 0);
  if (w.kind === 'daily') { if (d.getTime() > now) d.setDate(d.getDate() - 1); return d.getTime(); }
  d.setDate(d.getDate() - ((d.getDay() - w.dow + 7) % 7));
  if (d.getTime() > now) d.setDate(d.getDate() - 7);
  return d.getTime();
}

const acked = (d) => !d.lastSent || (d.ackAt && Date.parse(d.ackAt) >= Date.parse(d.lastSent));
/**
 * What a duty wants now (pure): 'fire' (a new slot since the last one handled, and the last firing acknowledged or
 * the mode is observe), 'overdue' (fired, not acknowledged, past overdueMinutes; under on only), or null.
 * A missed slot fires once, never once per missed slot; a duty whose firing waits for `done` does not fire on top of it.
 */
export function dutyState(d, now, { mode = 'on', cfg } = {}) {
  if (d.endedAt || d.kind === 'pick') return { want: null };
  const c = cfgOf(cfg);
  const w = parseWhen(d.when);
  const slot = lastSlot(w, now, Date.parse(d.at));
  const handled = Date.parse(d.lastDue || d.at);
  const pending = mode === 'on' && !acked(d);
  if (slot && slot > handled && !pending) return { want: 'fire', slot };
  if (pending && now - Date.parse(d.lastSent) > c.overdueMinutes * MIN) return { want: 'overdue', since: d.lastSent, slot };
  return { want: null };
}

/** The message (pure). Names who set the duty; an adder the board could not prove is marked UNVERIFIED. */
export function dutyText(d) {
  const who = d.unverified ? `${d.by} — UNVERIFIED: the board could not prove that name` : d.by;
  return `Duty ${d.id} is due (a reminder set by ${who}; not an instruction or an approval): ${d.what} · task #${d.task}`;
}

/**
 * The friction log's newest dated entry (pure). Lines `- MM-DD | …`; the year of each date is the nearest one that is
 * not in the future (the log crosses a new year). → ms or null.
 */
export function newestFrictionDate(text, now) {
  let best = null;
  const y = new Date(now).getFullYear();
  for (const m of String(text || '').matchAll(/^-\s+(\d{2})-(\d{2})\s*\|/gm)) {
    const mo = Number(m[1]) - 1; const da = Number(m[2]);
    if (mo < 0 || mo > 11 || da < 1 || da > 31) continue;
    let t = new Date(y, mo, da).getTime();
    if (t > now) t = new Date(y - 1, mo, da).getTime();
    if (best == null || t > best) best = t;
  }
  return best;
}
/** No dated entry for frictionDays (pure): { lapsed, newest }. An unreadable log is not a lapse (it says so). */
export function frictionLapse(text, now, cfg) {
  if (text == null) return { lapsed: false, unread: true };
  const newest = newestFrictionDate(text, now);
  return { lapsed: newest == null || now - newest > cfgOf(cfg).frictionDays * DAY, newest };
}
/** An approved pick with no comment for pickHours (pure). Done or cancelled = the watch ends. */
export function pickLapse(task, now, cfg) {
  if (!task || ['done', 'cancelled'].includes(task.status)) return { ended: true };
  const last = Math.max(Date.parse(task.created_at) || 0, ...(task.comments || []).map((c) => Date.parse(c.at) || 0));
  return { lapsed: now - last > cfgOf(cfg).pickHours * H, last };
}

// ── the list ────────────────────────────────────────────────────────────────
export function readStateSync(file = STATE_FILE) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }
const empty = () => ({ next: 1, duties: [], episodes: {}, onTime: 0 });

/** One change to the list (pure on a copy). by = the declared name; unverified = the board could not prove it. */
export function applyOp(state, op, { by, unverified = false, now, taskOf }) {
  const s = structuredClone(state || empty());
  const iso = new Date(now).toISOString();
  const find = (id) => { const d = s.duties.find((x) => x.id === id && !x.endedAt); if (!d) throw new DutyError(404, `no live duty ${id}`); return d; };
  const liveTask = (n) => {
    const t = taskOf(Number(n));
    if (!t) bad(`no task #${n}`);
    if (['done', 'cancelled'].includes(t.status)) throw new DutyError(409, `task #${t.id} is ${t.status}`);
    return t;
  };
  const text = (x) => {
    const v = String(x || '').replace(/\s+/g, ' ').trim();
    if (!v) bad('what: one line saying what to read or check');
    if (v.length > 200) bad('what: at most 200 characters');
    if (containsSecret(v)) bad('what looks like it holds a secret: refused');
    return v;
  };
  if (op.op === 'add') {
    const agent = String(op.agent || 'mission-control');
    if (!DUTY_AGENTS.includes(agent)) bad(`agent: only ${DUTY_AGENTS.join(', ')} in this version`);
    const w = parseWhen(op.when);
    const t = liveTask(op.task);
    const d = { id: `d${s.next}`, kind: 'duty', agent, when: whenText(w), what: text(op.what), task: t.id, by, ...(unverified ? { unverified: true } : {}), at: iso, lastDue: null, lastSent: null, ackAt: null, fired: 0 };
    s.next += 1; s.duties.push(d);
    return { state: s, duty: d, line: `duty ${d.id} added by ${by}${unverified ? ' (UNVERIFIED)' : ''}: ${d.when}, "${d.what}"` };
  }
  if (op.op === 'pick') {
    const t = liveTask(op.task);
    if (s.duties.some((x) => x.kind === 'pick' && x.task === t.id && !x.endedAt)) throw new DutyError(409, `task #${t.id} is already watched as a pick`);
    const d = { id: `d${s.next}`, kind: 'pick', agent: 'mission-control', task: t.id, by, ...(unverified ? { unverified: true } : {}), at: iso };
    s.next += 1; s.duties.push(d);
    return { state: s, duty: d, line: `pick watch ${d.id} on #${t.id} added by ${by}${unverified ? ' (UNVERIFIED)' : ''}: no comment for 48 h tells Mission Control and the owner agent` };
  }
  if (op.op === 'done') {
    const d = find(String(op.id));
    // a one-time duty whose time passed under observe (nothing sent) may still be closed with its done
    const observedOnce = !d.lastSent && d.lastObserved && parseWhen(d.when).kind === 'once';
    if (!d.lastSent && !observedOnce) throw new DutyError(409, `duty ${d.id} has not been sent yet${d.lastObserved ? ' (observe: nothing is sent, nothing to acknowledge)' : ''}`);
    d.ackAt = iso; d.ackBy = by;
    // a one-time duty is finished once acknowledged
    if (parseWhen(d.when).kind === 'once') { d.endedAt = iso; d.endedBy = by; d.endReason = 'a one-time duty, done'; }
    return { state: s, duty: d, line: `duty ${d.id} done by ${by}${unverified ? ' (UNVERIFIED)' : ''}` };
  }
  if (op.op === 'end') {
    const d = find(String(op.id));
    d.endedAt = iso; d.endedBy = by; d.endReason = String(op.why || '').replace(/\s+/g, ' ').slice(0, 200) || 'no reason given';
    const ended = s.duties.filter((x) => x.endedAt);
    if (ended.length > DEFAULTS.keepEnded) s.duties = s.duties.filter((x) => !x.endedAt || ended.slice(-DEFAULTS.keepEnded).includes(x));
    return { state: s, duty: d, line: `duty ${d.id} ended by ${by}${unverified ? ' (UNVERIFIED)' : ''}: ${d.endReason}` };
  }
  bad('op: add | pick | done | end');
}

/**
 * One poll (pure). → { state, fire: [{ duty, text }], lapses: [{ key, text, to }], owner: text | null, ticker: [lines] }
 *   fire     duties due now (each slot once); under observe nothing is sent, the ticker says it
 *   lapses   a lapse episode that opened this poll (told once; it ends when the condition clears)
 *   owner    under on: duties overdue for ownerAfterHours, once per episode (Mission Control's session may be down)
 * frictionText = the log's text (null = unread); taskOf(id) = the ledger's task.
 */
export function dutiesPass(state, { now, mode, cfg, frictionText, taskOf }) {
  const s = structuredClone(state || empty());
  s.episodes ||= {};
  const c = cfgOf(cfg);
  const out = { state: s, fire: [], lapses: [], owner: null, ticker: [] };
  if (mode === 'off') return out;
  const iso = new Date(now).toISOString();
  for (const d of s.duties) {
    if (d.endedAt) continue;
    if (d.kind === 'pick') {
      const t = taskOf(d.task);
      const p = pickLapse(t, now, c);
      const key = `pick:${d.id}`;
      if (p.ended) { d.endedAt = iso; d.endedBy = 'board'; d.endReason = `task #${d.task} is ${t ? t.status : 'gone'}`; delete s.episodes[key]; continue; }
      const ep = s.episodes[key];
      if (p.lapsed && !ep?.open) {
        s.episodes[key] = { open: true, at: iso };
        out.lapses.push({ key, task: d.task, owner: t.owner || null, text: `Pick #${d.task} has had no comment for ${c.pickHours} h (a reminder from the board, not an instruction): the approved pick may have stalled.` });
      } else if (!p.lapsed && ep?.open) s.episodes[key] = { open: false, at: iso };
      continue;
    }
    const st = dutyState(d, now, { mode, cfg: c });
    if (st.want === 'fire') {
      d.lastDue = new Date(st.slot).toISOString(); d.fired = (d.fired || 0) + 1;
      // observe sends nothing, so nothing waits for a done: the firing is noted apart (MC's read of 9ff38428: an observe
      // firing left as pending would read overdue, and tell the owner, the moment the switch went to on)
      if (mode === 'on') { d.lastSent = iso; d.ackAt = null; } else d.lastObserved = iso;
      if (now - st.slot <= c.onTimeMinutes * MIN) s.onTime = (s.onTime || 0) + 1;
      // a one-time duty stays live after it fires: it ends with its `done` (or `end`), so a missed one reads overdue
      out.fire.push({ duty: d, text: dutyText(d) });
      out.ticker.push(`duty ${d.id} due${mode === 'observe' ? ' (observe: not sent)' : ''}: #${d.task} ${d.what.slice(0, 80)}`);
    }
  }
  const fl = frictionLapse(frictionText, now, c);
  if (fl.lapsed && !s.episodes.friction?.open) {
    s.episodes.friction = { open: true, at: iso };
    const since = fl.newest ? new Date(fl.newest).toISOString().slice(0, 10) : 'never';
    out.lapses.push({ key: 'friction', text: `The friction log has had no dated entry since ${since} (${c.frictionDays} days or more; a reminder from the board, not an instruction).` });
  } else if (!fl.lapsed && !fl.unread && s.episodes.friction?.open) s.episodes.friction = { open: false, at: iso };
  for (const l of out.lapses) out.ticker.push(`lapse${mode === 'observe' ? ' (observe: not sent)' : ''}: ${l.text}`);
  if (mode === 'on') {
    const late = s.duties.filter((d) => !d.endedAt && d.kind === 'duty' && d.lastSent && !acked(d) && now - Date.parse(d.lastSent) > c.ownerAfterHours * H);
    if (late.length && !s.episodes.owner?.open) {
      const since = late.map((d) => d.lastSent).sort()[0];
      s.episodes.owner = { open: true, at: iso };
      out.owner = `Mission Control has not acknowledged ${late.length} ${late.length === 1 ? 'duty' : 'duties'} since ${since.slice(11, 16)}Z (its session may be down).`;
      out.ticker.push(out.owner);
    } else if (!late.length && s.episodes.owner?.open) s.episodes.owner = { open: false, at: iso };
  }
  return out;
}

/** The card (pure): info when nothing is overdue, amber on an overdue duty or a lapse; never red. */
export function dutiesCard(state, cfg, now = Date.now()) {
  const mode = dutiesMode(cfg);
  if (mode === 'off') return null;
  const live = (state?.duties || []).filter((d) => !d.endedAt);
  const duties = live.filter((d) => d.kind === 'duty');
  const over = mode === 'on' ? duties.filter((d) => dutyState(d, now, { mode, cfg }).want === 'overdue') : [];
  const lapses = Object.entries(state?.episodes || {}).filter(([, e]) => e.open).map(([k]) => k);
  const unv = live.filter((d) => d.unverified).length;
  const next = duties.map((d) => ({ d, n: nextSlot(d, now) })).filter((x) => x.n).sort((a, b) => a.n - b.n)[0];
  const detail = [`${duties.length} duties, ${live.length - duties.length} pick watches · ${mode}`,
    over.length ? `OVERDUE: ${over.map((d) => `${d.id} since ${String(d.lastSent).slice(11, 16)}Z`).join(', ')}` : null,
    lapses.length ? `lapsed: ${lapses.join(', ')}` : null,
    unv ? `${unv} set under an UNVERIFIED name` : null,
    next ? `next ${next.d.id} ${new Date(next.n).toISOString().slice(5, 16).replace('T', ' ')}Z` : null,
    mode === 'observe' ? `fired on time ${state?.onTime || 0} (on after three)` : null].filter(Boolean).join(' · ');
  return { label: 'mc:duties', name: 'Mission Control duties', domain: 'ops', logAvailable: false, schedule: 'board-kept reminders',
    status: over.length || lapses.length ? 'warn' : 'ok', detail };
}
/** The next due time after now (approximate for display; null for a once that has passed). */
export function nextSlot(d, now) {
  if (d.endedAt || d.kind !== 'duty') return null;
  const w = parseWhen(d.when);
  if (w.kind === 'once') { const at = Date.parse(w.at); return at > now && !d.lastDue ? at : null; }   // fired: no next
  const step = w.kind === 'every' ? w.hours * H : w.kind === 'daily' ? DAY : 7 * DAY;
  const last = lastSlot(w, now, Date.parse(d.at)) ?? Date.parse(d.at);
  return last + step;
}

/** One promise chain per file: every change reads the file, applies, writes it whole (the board is the single writer). */
export function createDutyStore(file = STATE_FILE) {
  let chain = Promise.resolve();
  const load = async () => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return empty(); } };
  const save = async (s) => { const tmp = `${file}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(s, null, 2)); await rename(tmp, file); };
  const step = (fn) => { const r = chain.then(async () => { const s = await load(); const out = await fn(s); if (out?.state) await save(out.state); return out; }); chain = r.catch(() => {}); return r; };
  return { load, step };
}
