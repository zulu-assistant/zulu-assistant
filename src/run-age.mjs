// Run age (#953): a scheduled launchd job whose ONE run has been alive far longer than its schedule
// allows. launchd starts no new run of a label while one is alive, so a run stuck on a read with no
// timeout silences the job for good, while its card read ok (seen once: a 15-minute poller with one
// run alive 19 h, card "ok · loaded").
//
// Who is judged: decided by the SCHEDULE, never by RunAtLoad. A job with StartInterval or
// StartCalendarInterval (or a selfheal wrapper) is judged, also when it has RunAtLoad too. A KeepAlive
// job (true, or any condition dict) is an always-on service and is never judged; neither is a job with
// no schedule at all.
//
// The age is that of the pid launchd reports (`launchctl list`): for a wrapper script it is the
// wrapper's age, and the card names that pid.
//
// Adds only: a card that already reads failed / stale / overdue / down keeps its colour and gets the
// age in its detail; only ok or due become `warn` (amber, off the alert ladder). An unread ps never
// changes anything but a note. Reads only: the board never kills, signals or kickstarts the run.
//
// Switch: SETTINGS.runAge { mode: 'off' | 'observe' | 'on', calendarMinutes?: 120, intervalFloorMinutes?: 30 }.
// observe = the reading on /api/status (`runAge`) and one ticker line per episode, the card and the
// digest untouched. on = the amber card, and Mission Control told once per episode.

export const DEFAULT_CALENDAR_MINUTES = 120;
export const DEFAULT_INTERVAL_FLOOR_MINUTES = 30;
const DEFAULT_STALE_FACTOR = 3;

export function runAgeMode(cfg) {
  const m = cfg && typeof cfg === 'object' ? cfg.mode : cfg;
  return m === 'on' || m === 'observe' ? m : 'off';
}

function keptAlive(plist) {
  const k = plist?.keepAliveRaw;
  if (k === undefined) return Boolean(plist?.keepAlive);
  return k === true || (k !== null && typeof k === 'object');
}

// 'interval' | 'calendar' | null (not judged)
export function scheduleKind(plist) {
  if (!plist || keptAlive(plist)) return null;
  if (plist.selfheal || plist.calendar) return 'calendar';
  if (Number(plist.interval) > 0) return 'interval';
  return null;
}

export function runLimitMs(job, plist, { cfg = {}, staleFactor = DEFAULT_STALE_FACTOR } = {}) {
  const kind = scheduleKind(plist);
  if (!kind) return null;
  const own = Number(job?.maxRunMinutes);
  if (own > 0) return own * 60000;
  if (kind === 'calendar') return (Number(cfg.calendarMinutes) > 0 ? Number(cfg.calendarMinutes) : DEFAULT_CALENDAR_MINUTES) * 60000;
  const floor = (Number(cfg.intervalFloorMinutes) > 0 ? Number(cfg.intervalFloorMinutes) : DEFAULT_INTERVAL_FLOOR_MINUTES) * 60000;
  const factor = Number(staleFactor) > 0 ? Number(staleFactor) : DEFAULT_STALE_FACTOR;
  return Math.max(Number(plist.interval) * 1000 * factor, floor);
}

// ps etime: [[dd-]hh:]mm:ss → ms; anything else → null
export function parseEtime(s) {
  const m = /^(?:(?:(\d+)-)?(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const [, d = 0, h = 0, mi, se] = m;
  return ((((+d * 24) + +h) * 60 + +mi) * 60 + +se) * 1000;
}

// `ps -o pid=,etime= -p a,b` output → Map(pid → ms). A pid absent from the output is absent here.
export function parsePsAges(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    const [pid, etime] = line.trim().split(/\s+/);
    const ms = parseEtime(etime);
    if (/^\d+$/.test(pid || '') && ms != null) out.set(Number(pid), ms);
  }
  return out;
}

export function fmtAge(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function overLine(r) {
  return `${r.name || r.label}: one run alive ${fmtAge(r.ageMs)} (limit ${fmtAge(r.limitMs)}), pid ${r.pid}; launchd starts no new run while it lives`;
}

const KEEP_COLOUR = new Set(['failed', 'stale', 'overdue', 'down']);

// candidates: [{ job (the card object), pid, limitMs }]; ages: Map from parsePsAges, or null = ps unread.
// Changes the cards only when mode is 'on'. Returns the reading for /api/status.
export function applyRunAges(candidates, ages, { mode = 'off', at = Date.now() } = {}) {
  const reading = { mode, at, judged: candidates.length, read: ages != null, over: [] };
  if (mode === 'off') return reading;
  for (const c of candidates) {
    const j = c.job;
    if (ages == null) {
      if (mode === 'on') j.detail = j.detail ? `${j.detail} · run age not read` : 'run age not read';
      continue;
    }
    const ageMs = ages.get(c.pid);
    if (ageMs == null || ageMs <= c.limitMs) continue;
    const r = { label: j.label, name: j.name, pid: c.pid, ageMs, limitMs: c.limitMs, status: j.status };
    reading.over.push(r);
    if (mode !== 'on') continue;
    const note = `run alive ${fmtAge(ageMs)} (limit ${fmtAge(c.limitMs)}) · pid ${c.pid} · no new run starts while it lives`;
    if (KEEP_COLOUR.has(j.status)) j.detail = j.detail ? `${j.detail} · ${note}` : note;
    else if (j.status === 'ok' || j.status === 'due') { j.status = 'warn'; j.detail = note; }
  }
  return reading;
}

export const ENDED_KEEP = 50;

// One episode = label + pid, over its limit. state: { episodes: { 'label#pid': { at, told, label, pid,
// start, limitMs, ageMs } }, ended: [...] }. Returns { state, begun, tell }: `begun` = episodes first
// seen now (one ticker line each); `tell` = episodes Mission Control has not been told of, only when the
// mode is 'on' (so an episode that began in observe is told once at the flip). An episode ends when its
// pid is no longer over (gone, or a new run); an unread ps ends nothing.
// #1051: an ended episode is kept in `ended` (newest last, the last ENDED_KEEP): label, pid, start (the
// run's start, from its age when first seen over), overAt (first seen over), end (the first reading it
// was no longer over, so the run ended at or before it), limitMs (the limit it passed), lastAgeMs (its
// age at the last reading it was over). Kept in every mode but off, so an observe week can be checked.
export function nextEpisodes(state, reading, { now = Date.now() } = {}) {
  const prev = (state && state.episodes) || {};
  const prevEnded = Array.isArray(state && state.ended) ? state.ended : [];
  if (!reading || !reading.read) return { state: { episodes: { ...prev }, ended: [...prevEnded] }, begun: [], tell: [] };
  const episodes = {};
  const begun = [];
  const tell = [];
  for (const r of reading.over) {
    const key = `${r.label}#${r.pid}`;
    const e = prev[key] ? { ...prev[key] } : { at: now };
    if (!prev[key]) begun.push(r);
    if (e.start == null && Number.isFinite(r.ageMs)) e.start = now - r.ageMs;
    e.label = r.label; e.pid = r.pid; e.limitMs = r.limitMs; e.ageMs = r.ageMs;
    if (reading.mode === 'on' && !e.told) { e.told = now; tell.push(r); }
    episodes[key] = e;
  }
  const ended = [...prevEnded];
  for (const [key, e] of Object.entries(prev)) {
    if (episodes[key]) continue;
    const cut = key.lastIndexOf('#');
    ended.push({
      label: e.label ?? key.slice(0, cut),
      pid: e.pid ?? Number(key.slice(cut + 1)),
      start: e.start ?? null,
      overAt: e.at ?? null,
      end: now,
      limitMs: e.limitMs ?? null,
      lastAgeMs: e.ageMs ?? null,
    });
  }
  return { state: { episodes, ended: ended.slice(-ENDED_KEEP) }, begun, tell };
}
