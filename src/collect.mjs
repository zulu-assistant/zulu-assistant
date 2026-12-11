// Read-only collectors. Every external command is time-bounded — a wedged
// docker daemon or launchctl must never hang the board (see the watchdog
// lesson: timeout-less checks silently defeat self-healing).
import { execFile } from 'node:child_process';
import { readFile, stat, readdir, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acrossWindows } from './cmux-windows.mjs';
import { plainSessions } from './sessions-plain.mjs';
import { claudeGaugeForFile } from './context.mjs';
import { parsePsAges } from './run-age.mjs';
import { JOBS, DOCKER_CONTAINERS, ENDPOINTS, CRON, CRON_DRIFT, DISK, MEM, PROCESSES, SETTINGS } from './config.mjs';

function run(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err && !stdout ? null : String(stdout)));
  });
}

// ---- launchd plists (schedules, selfheal args, log paths) ----
let plistCache = { at: 0, byLabel: new Map() };

export async function getPlists() {
  if (Date.now() - plistCache.at < 5 * 60 * 1000) return plistCache.byLabel;
  const byLabel = new Map();
  for (const job of JOBS) {
    const file = path.join(SETTINGS.launchAgentsDir, `${job.label}.plist`);
    const json = await run('plutil', ['-convert', 'json', '-o', '-', file], 4000);
    if (!json) continue;
    try {
      byLabel.set(job.label, plistRecord(job, JSON.parse(json)));
    } catch { /* unparseable plist -> treated as missing */ }
  }
  plistCache = { at: Date.now(), byLabel };
  return byLabel;
}

// one plist (as plutil's JSON) → what the cards read
export function plistRecord(job, p) {
  const args = p.ProgramArguments || [];
  const selfheal = args.findIndex((a) => a.includes('selfheal-runner.sh'));
  return {
    args,
    selfheal: selfheal >= 0 ? { marker: args[selfheal + 1], slotspec: args[selfheal + 2] } : null,
    calendar: p.StartCalendarInterval || null,
    interval: p.StartInterval || null,
    keepAlive: p.KeepAlive === true,
    keepAliveRaw: p.KeepAlive ?? null,   // #953: any KeepAlive (true or a condition dict) = always-on, never run-age judged
    // a registry `log:` beats the plist when the job writes its real log elsewhere
    outLog: job.log ? String(job.log).replace(/^~(?=$|\/)/, os.homedir()) : (p.StandardOutPath || null),
    errLog: p.StandardErrPath || null,
  };
}

// ---- launchctl list -> { label: { pid, lastExit } } ----
export async function getLaunchctl() {
  const out = await run('launchctl', ['list'], 6000);
  const map = new Map();
  if (!out) return map;
  for (const line of out.split('\n').slice(1)) {
    const [pid, status, label] = line.split('\t');
    if (!label) continue;
    map.set(label.trim(), {
      pid: pid !== '-' ? Number(pid) : null,
      lastExit: status !== '-' ? Number(status) : null,
    });
  }
  return map;
}

// ---- run ages (#953): ps etime for the pids launchd reports for scheduled jobs ----
// One call for all of them. null = ps did not answer (the reading then changes no colour).
// ps exits 1 when a listed pid is not alive any more (it ended between launchctl and ps): that is an
// answer (the live ones are listed, the rest have no age), not an unread ps. A timeout or a kill is
// unread even with partial output (a cut-off listing must not read as "these pids ended"), and so is
// any other failure.
export function psAnswer(err, stdout) {
  if (!err) return String(stdout || '');
  if (err.killed || err.signal) return null;
  if (err.code === 1) return String(stdout || '');
  return null;
}

function runPs(args) {
  return new Promise((resolve) => {
    execFile('ps', args, { timeout: 4000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(psAnswer(err, stdout)));
  });
}

export async function getRunAges(pids, runner = runPs) {
  const list = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (!list.length) return new Map();
  const out = await runner(['-o', 'pid=,etime=', '-p', list.join(',')]);
  if (out == null) return null;
  return parsePsAges(out);
}

// ---- selfheal markers -> { markerName: epochSeconds } ----
// Markers live in Application Support ("markers are state, not cache"), with
// ~/.cache as a read-only legacy fallback.
// Mirror the wrapper's newest-wins rule across both locations.
export async function getMarkers() {
  const map = new Map();
  const dirs = [SETTINGS.selfhealMarkerDir, SETTINGS.selfhealLegacyMarkerDir].filter(Boolean);
  for (const dir of dirs) {
    try {
      for (const f of await readdir(dir)) {
        if (!f.endsWith('.last')) continue;
        const raw = await readFile(path.join(dir, f), 'utf8').catch(() => null);
        const epoch = Number((raw || '').trim());
        const label = f.replace(/\.last$/, '');
        if (epoch && epoch > (map.get(label) || 0)) map.set(label, epoch);
      }
    } catch { /* dir missing -> skip */ }
  }
  return map;
}

// ---- docker ----
export async function getDocker() {
  const out = await run('/usr/local/bin/docker', ['ps', '-a', '--format', '{{json .}}'], 8000)
    ?? await run('docker', ['ps', '-a', '--format', '{{json .}}'], 8000);
  if (out == null) return { reachable: false, containers: new Map() };
  const containers = new Map();
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      containers.set(c.Names, { status: c.Status || '', state: c.State || '' });
    } catch { /* skip */ }
  }
  return { reachable: true, containers };
}

// ---- log mtime + tail ----
export async function logMtime(file) {
  if (!file) return null;
  try { return (await stat(file)).mtimeMs; } catch { return null; }
}

// Read only the END of a file (the workstream reaches hundreds of MB and logs
// grow without bound): at most `bytes`, the partial first line dropped, cached
// by size + mtime so an unchanged file costs one stat. Returns '' on any error.
export const TAIL_BYTES = 256 * 1024;
const tailCache = new Map();                    // file → { size, mtimeMs, bytes, text }
export const tailStats = { reads: 0, hits: 0 }; // tests + diagnostics
export async function readTail(file, bytes = TAIL_BYTES) {
  if (!file) return '';
  let fh;
  try {
    const st = await stat(file);
    const c = tailCache.get(file);
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs && c.bytes === bytes) { tailStats.hits++; return c.text; }
    const start = Math.max(0, st.size - bytes);
    const len = st.size - start;
    fh = await open(file, 'r');
    const buf = Buffer.alloc(len);
    const { bytesRead } = len ? await fh.read(buf, 0, len, start) : { bytesRead: 0 };
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {                            // the cut landed mid-line (maybe mid-character): drop that line
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    tailStats.reads++;
    if (tailCache.size > 64) tailCache.clear();
    tailCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, bytes, text });
    return text;
  } catch { return ''; }
  finally { try { await fh?.close(); } catch { /* already closed */ } }
}

export async function tailFile(file, lines = 60) {
  const text = await readTail(file);
  return text ? text.split('\n').slice(-lines).join('\n') : '';
}

// ---- cmux workstream (agent activity feed) ----
export async function getAgentFeed(limit = 40, file = SETTINGS.cmuxWorkstream) {
  try {
    const raw = await readTail(file);
    if (!raw) return [];
    const lines = raw.trim().split('\n');
    const items = [];
    for (const line of lines.slice(-limit).reverse()) {
      try {
        const j = JSON.parse(line);
        items.push({
          at: j.createdAt || j.timestamp || j.at || null,
          title: j.title || (j.source && j.kind ? `${j.source} · ${j.kind}` : j.type || 'event'),
          subtitle: j.subtitle || '',
          body: j.body || j.message ||
            (j.cwd ? j.cwd.replace(process.env.HOME, '~') : ''),
        });
      } catch { /* skip malformed line */ }
    }
    return items;
  } catch { return []; }
}

// ---- cmux Claude sessions (running/idle/needsInput per session) ----
// Socket-auth health piggybacks on this poll: a cmux app update can wipe the
// migrated password (happened 0.64.20), silently killing
// dispatch + notify. status.mjs surfaces this as the cmux:bridge card.
let cmuxBridge = { ok: true, detail: '' };
export function cmuxBridgeStatus() { return cmuxBridge; }

async function workspaceNames() {
  try {
    const pw = (await readFile(new URL('../data/cmux-socket-password', import.meta.url), 'utf8')).trim();
    const run = (args) => new Promise((resolve) => {
      execFile(SETTINGS.cmuxBin, args,
        { timeout: 6000, env: { ...process.env, CMUX_SOCKET_PASSWORD: pw, CMUX_QUIET: '1' } },
        (e, stdout, stderr) => resolve({
          err: e ? (String(stderr || '').trim() || e.message) : null,
          out: String(stdout || ''),
        }));
    });
    const { err, out } = await acrossWindows(run, ['workspace', 'list', '--id-format', 'both']);
    cmuxBridge = err ? { ok: false, detail: err.slice(0, 110) } : { ok: true, detail: '' };
    const map = new Map();
    for (const line of out.split('\n')) {
      const m = line.match(/([0-9A-F-]{36})\s+(.+?)(\s+\[selected\])?\s*$/);
      if (m) map.set(m[1], m[2].replace(/^✳\s*/, ''));
    }
    return map;
  } catch { return new Map(); }
}

export async function getSessions() {
  // no cmux hook file on this Mac (cmux was never run here): show Claude Code's own live sessions,
  // read-only, from its per-process registry. With the file present nothing changes.
  if (!(await stat(SETTINGS.cmuxSessionsFile).catch(() => null))) return plainSessions({ gaugeFor: claudeGaugeForFile }).catch(() => []);
  try {
    const d = JSON.parse(await readFile(SETTINGS.cmuxSessionsFile, 'utf8'));
    const wsNames = await workspaceNames();
    const activeIds = new Set(
      Object.values(d.activeSessionsBySurface || {}).map((s) => s.sessionId));
    const cutoff = Date.now() / 1000 - 48 * 3600;
    return Object.entries(d.sessions || {})
      .map(([id, s]) => ({
        id,
        lifecycle: s.agentLifecycle || 'unknown',
        cwd: (s.cwd || '').replace(process.env.HOME, '~'),
        workspace: wsNames.get(s.workspaceId) || '',
        workspaceId: s.workspaceId || '',
        note: s.lastBody || s.lastSubtitle || '',
        active: activeIds.has(id),
        // the hook's own last update (#402); the launch time only when the hook never wrote one
        updatedAt: (s.updatedAt || s.launchCommand?.capturedAt || 0) * 1000,
      }))
      .filter((s) => s.active || (s.updatedAt / 1000) > cutoff)
      .sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt)
      .slice(0, 24);
  } catch { return []; }
}

// ---- HTTP endpoint checks (an HTTP response = reached; error/timeout = down) ----
// A reached endpoint that answers 5xx is DOWN (src/status.mjs, #814); 1xx–4xx are up.
// An entry may add `okPath` (dotted path into a JSON body, e.g. 'tabs.ok'):
// the card then also goes DOWN when that field is false, with the optional
// `detailPath` (e.g. 'tabs.failed') quoted in the detail. With `okValue` (#814,
// e.g. okPath 'status', okValue 'healthy') the field must EQUAL that value instead.
// A body that is not JSON or lacks the path is reported, never treated as a failure.
// own fields only: a path never resolves to something inherited (`constructor`, `toString` …)
const pathGet = (obj, dotted) => String(dotted || '').split('.')
  .reduce((o, k) => (o != null && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), obj);
const showValue = (v) => {
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = null; }
  return String(s ?? typeof v).slice(0, 40);
};
export function judgeBody(ep, text) {
  if (!ep.okPath) return { okFlag: null, note: '' };
  let body;
  try { body = JSON.parse(text); } catch { return { okFlag: null, note: `${ep.okPath} unreadable (body not JSON)` }; }
  const v = pathGet(body, ep.okPath);
  // absent = a note; a null is "not run yet" for a true/false field, but a value like any other under okValue
  if (v === undefined || (v === null && ep.okValue === undefined)) return { okFlag: null, note: `${ep.okPath} absent` };
  const want = ep.okValue !== undefined ? ep.okValue : true;
  const shown = showValue(v);
  if (v === want) return { okFlag: true, note: `${ep.okPath} ${shown}` };
  const why = ep.detailPath ? pathGet(body, ep.detailPath) : null;
  // every part through showValue: an odd value in the detail never throws (the status code already read must stand)
  const list = Array.isArray(why) ? why.map(showValue).join(', ')
    : (why && typeof why === 'object' ? Object.keys(why).join(', ') : (why == null ? '' : showValue(why)));
  return { okFlag: false, note: `${ep.okPath} ${ep.okValue !== undefined ? shown : 'false'}${list ? ` (${String(list).slice(0, 80)})` : ''}` };
}
const epCache = new Map(); // id -> { polls, result }
export async function httpChecks(pollCount, endpoints = ENDPOINTS, { timeoutMs = 15000, cache = epCache } = {}) {
  const results = [];
  for (const ep of endpoints) {
    const cached = cache.get(ep.id);
    if (cached && pollCount % ep.everyPolls !== 0) { results.push(cached.result); continue; }
    let result;
    try {
      const ctl = new AbortController();
      // one 15 s limit for the headers AND the body read (a body that never ends cannot stall the poll; the
      // status code already read still decides: a 5xx stays down). A judged body cut off by the limit is DOWN
      // (a health URL that cannot say it is healthy in time is not); a body that arrives but is not JSON stays a note.
      const t = setTimeout(() => ctl.abort(), timeoutMs);
      let res, judged;
      try {
        res = await fetch(ep.url, { method: 'GET', redirect: 'manual', signal: ctl.signal });
        if (!ep.okPath) {
          judged = { okFlag: null, note: '' };
          res.body?.cancel().catch(() => {});                 // the body is not read: let the connection go
        } else {
          let text = null, bodyErr = null;
          try { text = await res.text(); } catch (e) { bodyErr = e; }
          judged = text !== null ? judgeBody(ep, text)
            : { okFlag: false, note: ctl.signal.aborted ? `body not read within ${Math.round(timeoutMs / 1000)} s`
              : `body unreadable (${bodyErr?.cause?.code || bodyErr?.name || 'error'})` };
        }
      } finally { clearTimeout(t); }
      result = { ...ep, up: true, code: res.status, ...judged };
    } catch (err) {
      result = { ...ep, up: false, code: null, err: err.cause?.code || err.name };
    }
    cache.set(ep.id, { polls: pollCount, result });
    results.push(result);
  }
  return results;
}

// ---- disk gauge (root % + known bloat dir size), cached between polls ----
let diskCache = null;
export async function diskStatus(pollCount) {
  if (diskCache && pollCount % DISK.everyPolls !== 0) return diskCache;
  const df = await new Promise((resolve) => {
    execFile('df', ['-k', '/System/Volumes/Data'], { timeout: 10000 }, (e, out) => resolve(out || ''));
  });
  const line = df.split('\n')[1] || '';
  const pct = Number((line.match(/(\d+)%/) || [])[1] || 0);
  const du = await new Promise((resolve) => {
    execFile('du', ['-sk', DISK.bloatGlob], { timeout: 60000, killSignal: 'SIGKILL' }, (e, out) => resolve(out || ''));
  });
  const bloatGB = Math.round((Number((du.split('\t')[0] || 0)) / 1024 / 1024) * 10) / 10;
  diskCache = { pct, bloatGB };
  return diskCache;
}

// ---- bare-process checks (nohup/cron-managed, not in launchctl) ----
export async function processChecks() {
  const results = [];
  for (const p of PROCESSES) {
    const out = await new Promise((resolve) => {
      execFile('pgrep', ['-f', p.match], { timeout: 5000 }, (e, stdout) => resolve(String(stdout || '').trim()));
    });
    const pid = out.split('\n')[0] || null;
    results.push({ ...p, pid });
  }
  return results;
}

// ---- user-crontab jobs (invisible to launchctl) ----
// Freshness comes from each job's log mtime — the registry, not `crontab -l`,
// is the source of truth, so the poll costs one stat() per entry. `crontab -l`
// runs only every CRON_DRIFT.everyPolls polls, purely to notice a line that was
// edited or removed out from under the board; a failed/absent read leaves
// presence `null` (unknown) and never manufactures an alert.
let cronDrift = { polls: -1, present: null }; // present: Map(id -> bool) | null

// scheduled (non-@reboot) crontab lines only — a surviving @reboot self-heal
// line is not the recurring schedule this registry entry stands for
export function cronPresence(crontabText, registry = CRON) {
  const lines = String(crontabText || '').split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('@'));
  const map = new Map();
  for (const c of registry) map.set(c.id, lines.some((l) => l.includes(c.match)));
  return map;
}

export async function cronChecks(pollCount) {
  if (cronDrift.present === null || pollCount % CRON_DRIFT.everyPolls === 0) {
    const out = await run('crontab', ['-l'], 5000);
    // null = crontab unreadable; keep the last known map rather than flapping
    if (out != null) cronDrift = { polls: pollCount, present: cronPresence(out) };
  }
  const results = [];
  for (const c of CRON) {
    results.push({
      ...c,
      mtime: c.log ? await logMtime(c.log) : null,
      present: cronDrift.present ? cronDrift.present.get(c.id) : null,
    });
  }
  return results;
}

// ---- memory pressure (swap GB + kernel pressure level) ----
let memCache = null;
export async function memStatus(pollCount) {
  if (memCache && pollCount % MEM.everyPolls !== 0) return memCache;
  const swapOut = await new Promise((resolve) => {
    execFile('sysctl', ['-n', 'vm.swapusage'], { timeout: 5000 }, (e, out) => resolve(out || ''));
  });
  const swapGB = Number((swapOut.match(/used = ([\d.]+)M/) || [])[1] || 0) / 1024;
  const lvlOut = await new Promise((resolve) => {
    execFile('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 5000 }, (e, out) => resolve(out || '1'));
  });
  // 1 = normal, 2 = warning, 4 = critical
  memCache = { swapGB: Math.round(swapGB * 10) / 10, pressure: Number(String(lvlOut).trim()) || 1 };
  return memCache;
}

export { DOCKER_CONTAINERS };
