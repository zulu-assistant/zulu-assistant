// The weekly stale list (#906): once a week (Sunday 08:00 local, the owner's review day; catch-up after downtime,
// never inside the relay's quiet hours), when asks have waited on the owner for `staleHours` or longer (default 120 h,
// about the operating reading's p90 wait), the owner gets ONE desk notice, ONE phone ring at default priority
// (only when the relay is on), one ticker line, and the 08:00 digest carries a line until the list is empty.
// Counts and ages only: no title, no question, no agent's words, so an outside-source task is never named.
// The list itself is the decide page with `&stale=1` (public/decide-page.js `staleRows`): the same rows and buttons as
// the strip (answer = tell Mission Control, snooze, a gate's or approval's own buttons). No new decision path.
// Writes only its state file. SETTINGS.decidePage = { mode: 'on', staleHours?: 120, staleWeekly?: 'on'|'off' }.
import { writeFile, rename } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lastWeeklySlot } from './ci-cost-watch.mjs';
import { relayConfig, inQuiet, postPush } from './relay.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = path.join(ROOT, 'data/stale-list-state.json');
const RETRY_MS = 3600e3;
const WEEKDAY = 0;   // Sunday
const HOUR = 8;

export const staleWeeklyMode = (cfg) => (cfg?.mode === 'on' && cfg.staleWeekly === 'on' ? 'on' : 'off');
const age = (h) => (h == null ? '—' : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`);

/** The count and the oldest age at or above the threshold, from the decide view (pure). */
export function staleOf(view) {
  const h = view?.staleHours;
  if (!(h > 0)) return { count: 0, oldestH: null, staleHours: null, total: view?.count || 0 };
  const ages = (view?.rows || []).map((r) => r.hours).filter((x) => x >= h);
  return { count: ages.length, oldestH: ages.length ? Math.max(...ages) : null, staleHours: h, total: view?.count || 0, snoozed: view?.snoozedCount || 0 };
}

/** The one line every channel says (pure): counts and ages only. */
export function staleText(s) {
  return `${s.count} ask${s.count === 1 ? ' has' : 's have'} waited on you over ${age(s.staleHours)} (oldest ${age(s.oldestH)}; ${s.total} waiting in all${s.snoozed ? `, ${s.snoozed} snoozed` : ''})`;
}

/** The push (pure): default priority, a link to the stale list when the board's address is set. */
export function stalePayload(s, cfg) {
  const link = cfg.boardUrl ? `${cfg.boardUrl}/?decide=1&stale=1` : '';
  const headers = { Title: 'STALE ASKS · weekly list', Priority: 'default', Tags: 'zulu,stale', Cache: 'no' };
  if (link) { headers.Click = link; headers.Actions = `view, Open, ${link}`; }
  return { headers, body: staleText(s) };
}

export function readStateSync(file = STATE_FILE) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } }

/** The digest line (pure): only while the last weekly reading found stale asks. */
export function staleDigestLines(state) {
  return state?.last?.count ? ['', `STALE ASKS (the week's list, ${new Date(state.lastRun).toISOString().slice(0, 10)}): ${staleText(state.last)} · open /?decide=1&stale=1`] : [];
}

let busy = false;
/**
 * Poll hook. view = the decide view (decideRows output). notify(title, subtitle, body) = the desk notice. Rings
 * through the relay only when SETTINGS.relay is on; inside quiet hours the whole pass waits.
 */
export async function maybeStaleList({ cfg, view, relay = null, secrets = {}, now = new Date(), file = STATE_FILE,
  notify = async () => {}, post = postPush, record = async () => {}, briefRang = () => false, briefPending = () => false } = {}) {
  if (busy || staleWeeklyMode(cfg) === 'off' || !view) return null;
  // #963 PR 2a (MC's R2): while today's morning brief ring is still to come, wait (nothing recorded, no attempt)
  if (briefPending()) return null;
  const state = readStateSync(file);
  // A first run (no record yet) adopts the current week and tells nobody: catching up last week's slot would notify
  // when quiet hours end and again at the next Sunday 08:00, an hour apart on a Sunday-morning start (MC, 11-29). The
  // next slot is the first notice; a first start after this Sunday's 08:00 waits for next Sunday. No digest line yet.
  if (!state.lastRun) {
    await writeFile(`${file}.tmp`, JSON.stringify({ adopted: now.getTime(), lastRun: now.getTime(), lastAttempt: now.getTime() }, null, 1));
    await rename(`${file}.tmp`, file);
    await record('sys', `stale list: first run, this week adopted (no notice); the first notice is the next Sunday ${String(HOUR).padStart(2, '0')}:00`);
    return null;
  }
  const slot = lastWeeklySlot(now, WEEKDAY, HOUR);
  if ((state.lastRun || 0) >= slot || now.getTime() - (state.lastAttempt || 0) < RETRY_MS) return null;
  const rc = relayConfig(relay, secrets);
  if (inQuiet(now.getTime(), rc.quiet || { from: '22:00', to: '07:00' })) return null;
  busy = true;
  try {
    const s = staleOf(view);
    const next = { ...state, lastAttempt: now.getTime(), lastRun: now.getTime(), last: s };
    const said = [];
    if (s.count) {
      await notify('Stale asks', `${s.count} over ${age(s.staleHours)}`, staleText(s));
      said.push('desk');
      // #963 PR 2a: on a day the morning brief rang, its body carries the stale count: the phone rings once
      if (rc.mode === 'on' && briefRang()) said.push('phone: in the morning brief');
      else if (rc.mode === 'on') {
        const r = await post(stalePayload(s, rc), rc);
        said.push(r.ok ? 'phone' : `phone failed (${r.error})`);
      }
    }
    await record('sys', `stale list: ${s.count ? staleText(s) : `nothing has waited over ${age(s.staleHours)}`}${said.length ? ` · told: ${said.join(', ')}` : ''}`.slice(0, 300));
    await writeFile(`${file}.tmp`, JSON.stringify(next, null, 1));
    await rename(`${file}.tmp`, file);
    return s;
  } finally { busy = false; }
}
