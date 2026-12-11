// Daily brief (#963, slice B of program #961): one page the owner can clear in about ten minutes, and one morning
// section in the 08:00 digest. Built from what the board already has; it reads only and decides nothing.
//
// The brief is a LIST of sections ({ id, title, lines, ... }), so a later slice adds a section (business numbers, #965)
// without a rewrite; a section with nothing to say is left out (no empty heading).
//   since      what landed and ran since the last brief (counts; task ids)
//   fleet      the fleet in one line, then only what is not ok
//   decisions  the decide page's rows (cost of waiting), counted here; the page shows the rows with their buttons
//   stale      asks older than the decide page's threshold (counts and ages)
//   numbers    the two target numbers (touches per landing, wait on the owner), computed by code from the ledger
// Outside-source tasks (chat, GitHub, channel discovery) are id-only everywhere: `#N · <via> intake`, never a title.
// The phone message (`briefMessage`) carries counts only.
import { readFileSync } from 'node:fs';
import { writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtDur, touchesPerLanding, TOUCH_DEFINITION } from './operating-reading.mjs';
import { staleOf } from './stale-list.mjs';
import { relayConfig, inQuiet, postPush } from './relay.mjs';
import { containsSecret } from './secret-text.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = path.join(ROOT, 'data', 'brief-state.json');
export const MODES = Object.freeze(['off', 'observe', 'on']);
/** SETTINGS.brief → 'off' | 'observe' | 'on' (absent = off). */
export const briefMode = (cfg) => (MODES.includes(cfg?.mode) ? cfg.mode : MODES.includes(cfg) ? cfg : 'off');
const DAY = 864e5;
const ms = (x) => (x ? Date.parse(x) : NaN);
const within = (x, from, to) => Number.isFinite(ms(x)) && ms(x) > from && ms(x) <= to;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The brief's last time (the 08:00 digest that carried it), or null. */
export function readStateSync(file = STATE_FILE) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } }
export async function writeState(s, file = STATE_FILE) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(s, null, 2));
  await rename(tmp, file);
}
/** Since when the brief counts: the last brief, at most 7 days back; no record = the last 24 hours. */
export function sinceOf(state, now) {
  const last = ms(state?.lastAt);
  return Number.isFinite(last) && last < now ? Math.max(last, now - 7 * DAY) : now - DAY;
}

/** A task as the brief may name it (pure). */
export function taskName(t, outside = () => false) {
  if (!t) return '';
  return outside(t) ? `#${t.id} · ${t.source?.via || 'outside'} intake` : `#${t.id} ${String(t.title || '').replace(/\s+/g, ' ').slice(0, 80)}`;
}

/** What landed and ran in (from, to] (pure). Landed = the reading's definition (a task done with a PR, not waived). */
export function sinceCounts(tasks, from, to) {
  const landed = tasks.filter((t) => t.status === 'done' && t.links?.pr && !t.verify_waived?.pr_landed && within(t.closed_at, from, to));
  const closed = tasks.filter((t) => t.status === 'done' && within(t.closed_at, from, to));
  const cancelled = tasks.filter((t) => t.status === 'cancelled' && within(t.closed_at, from, to));
  const released = tasks.flatMap((t) => (t.gates || []).filter((g) => within(g.executed_at, from, to)).map((g) => ({ t, g })));
  const byClass = {};
  for (const { g } of released) byClass[g.cls] = (byClass[g.cls] || 0) + 1;
  return { landed, closed, cancelled, released: released.length, byClass };
}

/** The fleet in one line, then the cards that are not ok (pure). */
export function fleetOf(snap) {
  if (!snap?.counts) return null;
  const bad = (snap.jobs || []).filter((j) => j.status !== 'ok');
  return { line: `${snap.counts.ok}/${snap.counts.total} healthy · ${plural(snap.counts.agents || 0, 'agent session')}`,
    bad: bad.map((j) => ({ name: j.name || j.label, status: j.status, detail: String(j.detail || '').slice(0, 140) })) };
}

/**
 * The brief (pure). → { at, since, sections: [...], counts } where counts feed the message.
 *   tasks    the whole ledger; snap the last board snapshot; decide the decide page's view (decideRows)
 *   reading  computeReading(tasks).cur (the week's waits); outside(t) = an outside-source task
 */
export function buildBrief({ tasks = [], snap = null, decide = null, reading = null, since, now = Date.now(), outside = () => false, owner = 'owner', facts = null }) {
  const sections = [];
  const c = sinceCounts(tasks, since, now);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const landedLines = c.landed.slice(0, 10).map((t) => taskName(t, outside));
  sections.push({ id: 'since', title: 'Since the last brief',
    lines: [`${plural(c.landed.length, 'change')} landed · ${c.closed.length} closed · ${c.cancelled.length} cancelled · ${plural(c.released, 'held call')} released`
      + (Object.keys(c.byClass).length ? ` (${Object.entries(c.byClass).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''),
    ...landedLines.map((x) => `landed: ${x}`), ...(c.landed.length > 10 ? [`and ${c.landed.length - 10} more`] : [])],
    tasks: c.landed.slice(0, 10).map((t) => t.id) });
  const fleet = fleetOf(snap);
  if (fleet) sections.push({ id: 'fleet', title: 'Fleet', lines: [fleet.line, ...fleet.bad.map((b) => `${String(b.status).toUpperCase()} ${b.name}${b.detail ? ` — ${b.detail}` : ''}`)] });
  const rows = decide?.rows || [];
  if (rows.length) {
    const oldest = Math.max(...rows.map((r) => r.hours || 0));
    sections.push({ id: 'decisions', title: 'Decisions waiting on you (cost of waiting)',
      lines: [`${rows.length} waiting · oldest ${fmtDur(oldest * 3600e3)}`, ...rows.slice(0, 5).map((r) => `${byId.has(r.task) ? taskName(byId.get(r.task), outside) : r.outside ? r.title : `#${r.task} ${r.title}`} · ${r.kind} · ${fmtDur((r.hours || 0) * 3600e3)}`)],
      count: rows.length, link: '/?decide=1' });
  }
  const st = staleOf(decide);
  if (st.count) sections.push({ id: 'stale', title: 'Asks past the stale threshold', lines: [`${st.count} waiting longer than ${fmtDur(st.staleHours * 3600e3)}, oldest ${fmtDur(st.oldestH * 3600e3)}`], count: st.count, link: '/?decide=1&stale=1' });
  const w = { from: now - 7 * DAY, to: now };
  const tp = touchesPerLanding(tasks, w, { owner });
  const waits = reading?.ownerWaits || {};
  sections.push({ id: 'numbers', title: 'Target numbers (last 7 days)',
    lines: [`touches per landed change ${tp.perLanding ?? '—'} (${tp.touches} touches / ${tp.landed} landed)`,
      `wait on the owner median ${fmtDur(waits.median ?? null)}, p90 ${fmtDur(waits.p90 ?? null)} (n ${waits.n ?? 0})`, TOUCH_DEFINITION] });
  // #963 PR 2b: business numbers from the local facts route (null = no source configured: no section)
  const biz = facts ? businessSection(facts) : null;
  if (biz) sections.push(biz);
  return { at: new Date(now).toISOString(), since: new Date(since).toISOString(), sections,
    counts: { landed: c.landed.length, released: c.released, fleetOk: snap?.counts?.ok ?? null, fleetTotal: snap?.counts?.total ?? null,
      decisions: rows.length, oldestH: rows.length ? Math.max(...rows.map((r) => r.hours || 0)) : null, stale: st.count,
      perLanding: tp.perLanding, waitMedian: waits.median ?? null, waitP90: waits.p90 ?? null, ...(biz ? { business: biz.counts } : {}) } };
}

/** The morning message: counts only, no task text (pure). */
export function briefMessage(b) {
  const k = b.counts;
  const biz = k.business;
  return `brief: ${k.landed} landed, ${k.released} held calls released · fleet ${k.fleetOk ?? '?'}/${k.fleetTotal ?? '?'}`
    + ` · ${k.decisions} decisions${k.oldestH != null ? ` (oldest ${fmtDur(k.oldestH * 3600e3)})` : ''} · ${k.stale} stale`
    + ` · touches/landing ${k.perLanding ?? '—'} · wait median ${fmtDur(k.waitMedian)} p90 ${fmtDur(k.waitP90)}`
    + (biz ? (biz.read ? ` · business ${biz.off} off, ${biz.watch} watch, ${biz.unread} unread` : ' · business not read') : '');
}

// ── #963 PR 2b: business numbers (the facts route, schema 2 only; FACTS-SCORECARDS-SHAPE.md) ────────────────────────
// The reader is generic: a LOCAL route that answers schema 2. The address and the names live only in the overlay.
export const FACTS_SCHEMA = 2;
/** #963 PR 2c: the schemas the brief reads. 3 adds measure.reason { code, text } and every feed in freshness. */
export const FACTS_SCHEMAS = Object.freeze([2, 3]);
/** The reason codes schema 3 names for an unread measure; any other code is not shown. */
export const REASON_CODES = Object.freeze(['no_calculation', 'no_feed', 'partial_window', 'no_value']);
export const FACTS_LIMIT_MS = 3000;
export const FACTS_MAX_BYTES = 256 * 1024;
export const FACTS_CACHE_MS = 10 * 60e3;
const UNITS = new Set(['count', 'ratio', 'usd', 'x']);
const STATUSES = new Set(['off', 'watch', 'unread', 'ok']);
const GLYPH = { off: '✕', watch: '△', unread: '?', ok: '✓' };
/** Only plain http on this machine, no credentials in the address (pure). */
export function factsUrlOk(u) {
  try { const x = new URL(u); return x.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(x.hostname) && !x.username && !x.password; }
  catch { return false; }
}
/** One read of the route. → { ok: true, facts } | { ok: false, why } (never throws). */
export async function readFacts(cfg, { fetchImpl = globalThis.fetch, limitMs = FACTS_LIMIT_MS } = {}) {
  const url = cfg?.url;
  if (!factsUrlOk(url)) return { ok: false, why: 'route: the address is not a local http address' };
  try {
    // MC's read of 2ce719c: a redirect is never followed (it could lead off this machine): read as "not read"
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(limitMs), headers: { accept: 'application/json' }, redirect: 'manual' });
    if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) return { ok: false, why: 'route: a redirect (not followed)' };
    if (!r.ok) return { ok: false, why: `route: HTTP ${r.status}` };
    const text = await r.text();
    if (text.length > FACTS_MAX_BYTES) return { ok: false, why: `route: the answer is over ${FACTS_MAX_BYTES / 1024} KB` };
    let j; try { j = JSON.parse(text); } catch { return { ok: false, why: 'route: the answer is not JSON' }; }
    if (!FACTS_SCHEMAS.includes(j?.schema)) return { ok: false, why: `schema ${String(j?.schema ?? 'none').slice(0, 10)}; the brief reads ${FACTS_SCHEMAS.join(' or ')}` };
    return { ok: true, facts: j };
  } catch (e) { return { ok: false, why: `route: ${/timeout|abort/i.test(String(e?.name) + String(e?.message)) ? `no answer in ${limitMs / 1000} s` : String(e?.message || e).slice(0, 80)}` }; }
}
/** The page and the API read at most every FACTS_CACHE_MS; the digest asks for a fresh read. */
export function createFactsReader(cfg, { fetchImpl, now = () => Date.now() } = {}) {
  let last = null;
  return {
    async get({ fresh = false } = {}) {
      if (!cfg?.url) return null;
      if (!fresh && last && now() - last.at < FACTS_CACHE_MS) return last.r;
      const r = await readFacts(cfg, { fetchImpl });
      last = { at: now(), r };
      return r;
    },
  };
}
const num = (v, unit) => (unit === 'usd' ? `$${v.toFixed(2)}` : unit === 'ratio' ? v.toFixed(3) : unit === 'x' ? `${v.toFixed(2)}x` : String(v));
const clean = (s, n) => { const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n); return containsSecret(t) ? '(withheld)' : t; };
/** The business section from one read (pure). Every measure has a status; a value the brief cannot read is `unread`. */
export function businessSection(r) {
  if (!r) return null;
  const title = 'Business numbers';
  if (!r.ok) return { id: 'business', title, lines: [`business numbers not read (${clean(r.why, 120)})`], measures: [], counts: { read: false, off: 0, watch: 0, unread: 0, total: 0 } };
  const f = r.facts;
  const lines = []; const measures = [];
  if (f.fresh === false) {
    const ages = Object.values(f.freshness?.feeds || {}).map((x) => Number(x?.ageHours)).filter(Number.isFinite);
    lines.push(`facts not fresh${ages.length ? ` (oldest feed ${Math.round(Math.max(...ages))} h)` : ''}`);
  }
  const cards = f.scorecards && typeof f.scorecards === 'object' ? f.scorecards : {};
  for (const key of Object.keys(cards).sort()) {
    for (const m of Array.isArray(cards[key]?.measures) ? cards[key].measures : []) {
      const readable = Number.isFinite(m?.value) && UNITS.has(m?.unit);
      const status = !readable ? 'unread' : STATUSES.has(m?.status) ? m.status : 'unread';
      const val = readable ? num(m.value, m.unit) : 'unread';
      const extra = [m.window ? `window ${clean(m.window, 12)}` : '', m.endsOn ? `ends ${clean(m.endsOn, 10)}` : '',
        Number.isFinite(m.target) && readable ? `target ${num(m.target, m.unit)}` : '',
        Number.isFinite(m.baseline?.value) && readable ? `baseline ${num(m.baseline.value, m.unit)}` : ''].filter(Boolean).join(', ');
      const sc = m.storeCheck && Number.isFinite(m.storeCheck.value) && UNITS.has(m.storeCheck.unit) ? ` · store: ${num(m.storeCheck.value, m.storeCheck.unit)}` : '';
      // #963 PR 2c (schema 3): an unread measure says why, by its code only in the mail and the measures list; the page
      // line also carries the route's own words (capped, secret-checked). An unknown code is not shown.
      const code = status === 'unread' && REASON_CODES.includes(m?.reason?.code) ? m.reason.code : null;
      const why = code && m.reason.text ? clean(m.reason.text, 120) : '';
      const line = `${GLYPH[status]} ${status} · ${clean(key, 40)}: ${clean(m.label, 100)} ${val}${extra ? ` (${extra})` : ''}${sc}${code ? ` (reason: ${code})` : ''}`;
      measures.push({ status, line, ...(code ? { reason: code } : {}) }); lines.push(why ? `${line}: ${why}` : line);
    }
  }
  const n = (s) => measures.filter((x) => x.status === s).length;
  if (!measures.length) lines.push('no measures in the facts');
  return { id: 'business', title, lines, measures, counts: { read: true, off: n('off'), watch: n('watch'), unread: n('unread'), total: measures.length } };
}
const businessCountLine = (c) => (c.read ? `business: ${c.off} off, ${c.watch} watch, ${c.unread} unread of ${c.total}` : 'business: not read');

/** The digest's BRIEF section: the same sections as lines (outside-source tasks id-only, as on the page). */
export function briefDigestLines(b, { url = 'http://localhost:3210/?brief=1', businessInDigest = false } = {}) {
  const out = ['', `BRIEF (since ${b.since.slice(0, 16).replace('T', ' ')}Z) · ${url}`];
  for (const s of b.sections) {
    if (s.id === 'fleet') continue;          // the digest's own fleet lines follow right after (MC's read of PR 1)
    // #963 PR 2b (MC's B5): the mail leaves this machine. With brief.facts.inDigest true it carries the off, watch and
    // unread measures; otherwise (absent or anything else) the count line only. The page shows every measure.
    if (s.id === 'business') {
      const keep = businessInDigest === true ? (s.counts.read ? s.measures.filter((m) => m.status !== 'ok').map((m) => m.line) : s.lines) : [];
      out.push(`  ${s.title}:`, `    ${businessCountLine(s.counts)}`, ...keep.map((l) => `    ${l}`));
      continue;
    }
    if (s.id === 'numbers') { out.push(`  ${s.title}:`, ...s.lines.slice(0, 2).map((l) => `    ${l}`)); continue; }
    out.push(`  ${s.title}:`, ...s.lines.map((l) => `    ${l}`));
  }
  return out;
}

// ── #963 PR 2a: the morning ring (SETTINGS.brief.mode 'on' and the relay on) ────────────────────────────────────────
// ONE ntfy post a day, at the first poll after RING_HOUR local and outside the relay's quiet hours. Counts only (the
// body is briefMessage; a test holds it free of task text). It does not wait on the mail: the ring is the doorbell,
// the mail the record. Its own state file (the digest writes brief-state.json whole).
export const RING_FILE = path.join(ROOT, 'data', 'brief-ring-state.json');
export const RING_HOUR = 8;
export const RING_RETRY_MS = 10 * 60e3;
export const RING_TRIES = 3;
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
async function writeJson(file, s) { await writeFile(`${file}.tmp`, JSON.stringify(s, null, 1)); await rename(`${file}.tmp`, file); }

/** The phone post: title, default priority, a tap that opens the brief page (pure). */
export function briefRingPayload(b, rc) {
  const link = rc.boardUrl ? `${rc.boardUrl}/?brief=1` : '';
  const headers = { Title: 'Morning brief', Priority: 'default', Tags: 'zulu,brief', Cache: 'no' };
  if (link) { headers.Click = link; headers.Actions = `view, Open, ${link}`; }
  return { headers, body: briefMessage(b) };
}
/** Did the morning brief ring the phone today (local day)? The Sunday stale list asks, so the phone rings once. */
export const briefRangToday = (now = new Date(), file = RING_FILE) => readJson(file).rangDay === dayKey(now);
/**
 * MC's R2: is today's ring still to come (the slot has passed and the day is not done: not rung, not given up, not
 * said as "would ring")? The Sunday stale list waits while it is, so a failed first try never lets the phone ring twice.
 */
export function briefRingPending(now = new Date(), file = RING_FILE) {
  const slot = new Date(now); slot.setHours(RING_HOUR, 0, 0, 0);
  // MC's follow-up (2b): the stale list waits at most PENDING_CAP_MS past the slot, so a ring stuck in retries never
  // holds the weekly list for the day
  if (now.getTime() - slot.getTime() > PENDING_CAP_MS) return false;
  return now >= slot && readJson(file).doneDay !== dayKey(now);
}
export const PENDING_CAP_MS = 60 * 60e3;

let ringing = false;
/**
 * Poll hook. build() → the brief (only called when the slot is due). → null | { would } | { rang } | { failed }
 *   observe: no post; ONE ticker line a day "brief: would ring: <body>".
 *   on: posts through the relay when the relay is on (else the would-ring line says the relay is off).
 * A first run with no record adopts today when the slot has passed and tells nobody.
 */
export async function maybeMorningRing({ cfg, relay, secrets = {}, now = new Date(), build, file = RING_FILE, post = postPush, record = async () => {} } = {}) {
  const mode = briefMode(cfg);
  if (mode === 'off' || ringing) return null;
  const slot = new Date(now); slot.setHours(RING_HOUR, 0, 0, 0);
  if (now < slot) return null;
  const day = dayKey(now);
  const s = readJson(file);
  if (s.doneDay === day) return null;
  if (!s.doneDay && !s.adopted) {
    await writeJson(file, { adopted: now.getTime(), doneDay: day });
    await record('sys', `brief ring: first run, today adopted (no ring); the first is tomorrow ${String(RING_HOUR).padStart(2, '0')}:00`);
    return null;
  }
  const rc = relayConfig(relay, secrets);
  if (inQuiet(now.getTime(), rc.quiet || { from: '22:00', to: '07:00' })) return null;
  if (s.tryDay === day && now.getTime() - (s.lastTry || 0) < RING_RETRY_MS) return null;
  ringing = true;
  try {
    const b = await build();
    const body = briefMessage(b);
    if (mode !== 'on' || rc.mode !== 'on') {
      await writeJson(file, { ...s, doneDay: day });
      await record('sys', `brief: would ring${mode === 'on' ? ` (the relay is ${rc.mode})` : ''}: ${body}`.slice(0, 300));
      return { would: true, body };
    }
    const r = await post(briefRingPayload(b, rc), rc);
    if (r.ok) {
      await writeJson(file, { ...s, doneDay: day, rangDay: day, tryDay: null, tries: 0 });
      await record('sys', `brief: rang the phone: ${body}`.slice(0, 300));
      return { rang: true, body };
    }
    const tries = s.tryDay === day ? (s.tries || 0) + 1 : 1;
    const out = tries >= RING_TRIES ? { ...s, doneDay: day, tryDay: day, tries } : { ...s, tryDay: day, tries, lastTry: now.getTime() };
    await writeJson(file, out);
    await record('sys', `brief: the morning ring failed (${r.error})${tries >= RING_TRIES ? `; ${RING_TRIES} tries, no more today` : `; tried again in ${RING_RETRY_MS / 60e3} min`}`);
    return { failed: true, error: r.error };
  } finally { ringing = false; }
}
