import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// Caller evidence for Gemini sessions (#639, src/caller.mjs): a Gemini pane runs as `node` and has no
// cmux session map, so it was always `local`. It is named only as a last step, from its program (the
// CLI's exact entry file), its start environment, its folder and the directory. It only ADDS proof:
// every other outcome is today's `local`, now with `agentAncestor`. Fixtures use neutral names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, copyFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveChain, geminiArgsMatch, resolveGeminiEntry, geminiDirectory, isNodeProgram, looksLikeAgent,
  nameVerdict, doorVerdict, hookIdentity, createCallerEvidence, callerSettings, cwdInLsof, samePath, nodeOptionsLoadCode,
} from '../src/caller.mjs';

const CMUX = '/Applications/cmux.app/Contents/MacOS/cmux';
const NODE = '/opt/node/bin/node';
const LINK = '/opt/node/bin/gemini';
const ENTRY = '/opt/node/lib/node_modules/@google/gemini-cli/bundle/gemini.js';
const SPELL = [LINK, ENTRY];
const WS = 'aaaaaaaa-0000-4000-8000-00000000000a';
const WS_OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const REPO = '/work/demo-shop';

// A tool call from a Gemini pane: the board CLI (node) ← sh ← the CLI's relaunched child ← the CLI ← login ← cmux
const link = (pid, ppid, comm) => ({ pid, ppid, start: 1000 + pid, comm });
const CHAIN = [link(70, 60, NODE), link(60, 50, '/bin/sh'), link(50, 40, NODE), link(40, 30, NODE), link(30, 20, '/usr/bin/login'), link(20, 1, CMUX)];
const AGENTS = new Map([[WS, { name: 'demo-gemini', repo: REPO, repoReal: REPO }]]);
const pidsOf = (over = {}) => new Map([[50, { ws: WS, cwd: REPO, preload: false }], [40, { ws: WS, cwd: REPO, preload: false }], ...Object.entries(over).map(([k, v]) => [Number(k), v])]);
const resolve = (over = {}) => resolveChain(over.chain || CHAIN, { boardPid: 9999, gemini: { pids: over.pids || pidsOf(), agents: over.agents || AGENTS }, ...(over.opts || {}) });

test('named: the topmost process running the exact entry, under cmux, its workspace a live Gemini agent, its folder that agent\'s', () => {
  const r = resolve();
  assert.equal(r.kind, 'agent'); assert.equal(r.vendor, 'gemini'); assert.equal(r.name, 'demo-gemini');
  assert.equal(r.workspaceId, WS); assert.equal(r.sessionPid, 40); assert.equal(r.basis, 'gemini-env');
  assert.equal(r.agentAncestor, true); assert.equal(r.underCmux, true);
  assert.match(r.why, /not bound to the pane/);
});

test('the program: only Node running one of the entry\'s spellings, whole, after Node\'s own options', () => {
  for (const ok of [`node ${LINK}`, `${NODE} ${LINK} --yolo-word`, `${NODE} --max-old-space-size=8192 ${LINK}`, `node ${ENTRY}`, `node --max_old_space_size=4096 ${ENTRY} -m x --require /after/the/script/is/the/cli's`]) {
    assert.equal(geminiArgsMatch(ok, NODE, SPELL), true, ok);
  }
  for (const no of [
    'node /tmp/copy/gemini.js', `node /tmp/other.js ${LINK}`, 'node gemini', 'node ./gemini',
    `node ${LINK}2`, `node ${ENTRY}.bak`, '', 'node',
  ]) assert.equal(geminiArgsMatch(no, NODE, SPELL), false, no);
});

test('Node options that could run other code in the process: only the CLI\'s own heap option is accepted (MC\'s read of a7c2ee1)', () => {
  // every form of a preload or a debugger before the script = no match: other code could run in it
  for (const opt of [
    '--require /tmp/x.js', '--require=/tmp/x.js', '-r /tmp/x.js', '-r/tmp/x.js', '--import=/tmp/x.mjs', '--import /tmp/x.mjs',
    '--loader=/tmp/l.mjs', '--experimental-loader=/tmp/l.mjs', '--experimental-loader /tmp/l.mjs', '--inspect', '--inspect=9229',
    '--inspect-brk', '--inspect-port=9229', '--eval=1', '-e 1', '--env-file=/tmp/e', '--no-warnings', '--enable-source-maps',
    '--max-old-space-size=8192 --require=/tmp/x.js', '--max-old-space-size=big', '--max-old-space-size',
  ]) {
    assert.equal(geminiArgsMatch(`${NODE} ${opt} ${LINK}`, NODE, SPELL), false, opt);
    assert.equal(geminiArgsMatch(`node ${opt} ${ENTRY}`, NODE, SPELL), false, opt);
  }
});

test('the start environment\'s NODE_OPTIONS: none, or only the heap option; anything else may load code', () => {
  const env = (opts) => `${NODE} ${LINK} HOME=/h ${opts} CMUX_WORKSPACE_ID=${WS} PATH=/bin`;
  assert.equal(nodeOptionsLoadCode(env('')), false);
  assert.equal(nodeOptionsLoadCode(env('NODE_OPTIONS=--max-old-space-size=8192')), false);
  assert.equal(nodeOptionsLoadCode(env('NODE_OPTIONS=')), false);
  for (const v of ['--require /tmp/x.js', '--require=/tmp/x.js', '-r/tmp/x.js', '--import=/tmp/x.mjs', '--loader /tmp/l.mjs',
    '--inspect', '--max-old-space-size=8192 --require /tmp/x.js', '--experimental-loader=/tmp/l.mjs']) {
    assert.equal(nodeOptionsLoadCode(env(`NODE_OPTIONS=${v}`)), true, v);
  }
  // a program argument that spells a harmless NODE_OPTIONS first does not hide the real one
  assert.equal(nodeOptionsLoadCode(`${NODE} ${LINK} NODE_OPTIONS=--max-old-space-size=1 HOME=/h NODE_OPTIONS=--require=/tmp/x.js`), true);
  // the resolution: any Gemini process in the chain with such an environment = no name
  const r = resolve({ pids: pidsOf({ 50: { ws: WS, cwd: REPO, preload: true } }) });
  assert.equal(r.kind, 'local'); assert.match(r.why, /NODE_OPTIONS/); assert.equal(r.agentAncestor, true);
  assert.equal(resolve({ pids: pidsOf({ 40: { ws: WS, cwd: REPO } }) }).kind, 'local', 'not read = may load code');
  assert.equal(geminiArgsMatch(`bash ${LINK}`, '/bin/bash', SPELL), false, 'not a Node program');
  assert.equal(geminiArgsMatch(`node ${LINK}`, NODE, []), false, 'no spellings = never');
  assert.equal(geminiArgsMatch('node gemini', NODE, ['gemini']), false, 'a relative spelling never counts');
  assert.equal(isNodeProgram('/x/node22'), true); assert.equal(isNodeProgram('/x/nodejs'), true); assert.equal(isNodeProgram('/x/nodemon'), false);
  // the existing fallback never starts reading Node as a Claude or Codex session
  assert.equal(looksLikeAgent(NODE), false); assert.equal(looksLikeAgent('/x/gemini'), false);
});

test('the directory: live Gemini agents with a workspace and a folder only; never Mission Control, never closed, never another engine', () => {
  const d = geminiDirectory([
    { name: 'demo-gemini', vendor: 'gemini', workspaceId: WS.toUpperCase(), repo: REPO, status: 'active', kind: 'resident' },
    { name: 'demo-claude', vendor: 'claude', workspaceId: WS_OTHER, repo: REPO, status: 'active' },
    { name: 'demo-closed', vendor: 'gemini', workspaceId: 'c1', repo: REPO, status: 'closed' },
    { name: 'demo-mc', vendor: 'gemini', workspaceId: 'c2', repo: REPO, status: 'active', kind: 'mission-control' },
    { name: 'demo-norepo', vendor: 'gemini', workspaceId: 'c3', status: 'active' },
    { name: 'demo-nows', vendor: 'gemini', repo: REPO, status: 'active' },
  ]);
  assert.deepEqual([...d.keys()], [WS]);
  assert.deepEqual(d.get(WS), { name: 'demo-gemini', repo: REPO });
  assert.equal(geminiDirectory(null).size, 0);
});

test('never accepted: another engine\'s workspace, an unlisted or closed one, outside cmux, no or unreadable environment', () => {
  const claudeWs = resolve({ pids: new Map([[50, { ws: WS_OTHER, cwd: REPO, preload: false }], [40, { ws: WS_OTHER, cwd: REPO, preload: false }]]) });
  assert.equal(claudeWs.kind, 'local'); assert.equal(claudeWs.agentAncestor, true); assert.match(claudeWs.why, /no live Gemini agent/);
  assert.equal(resolve({ agents: new Map() }).kind, 'local');
  const outside = resolve({ chain: CHAIN.filter((l) => l.comm !== CMUX) });
  assert.equal(outside.kind, 'local'); assert.match(outside.why, /does not run under the cmux app/); assert.equal(outside.agentAncestor, true);
  const noEnv = resolve({ pids: new Map([[50, { ws: null, cwd: REPO, preload: false }], [40, { ws: null, cwd: REPO, preload: false }]]) });
  assert.equal(noEnv.kind, 'local'); assert.match(noEnv.why, /names no workspace/);
  const unread = resolve({ pids: new Map([[40, { ws: undefined, cwd: REPO, preload: false }]]) });
  assert.equal(unread.kind, 'local'); assert.match(unread.why, /could not be read/);
});

test('the folder: the process must run in the agent\'s folder; unread or another folder = no name', () => {
  const other = resolve({ pids: pidsOf({ 40: { ws: WS, cwd: '/work/other', preload: false } }) });
  assert.equal(other.kind, 'local'); assert.match(other.why, /folder/);
  assert.match(resolve({ pids: pidsOf({ 40: { ws: WS, cwd: null, preload: false } }) }).why, /folder/);
  assert.equal(resolve({ agents: new Map([[WS, { name: 'demo-gemini', repo: REPO, repoReal: null }]]) }).kind, 'local', 'the agent\'s folder unreadable');
  assert.equal(samePath('/Work/Demo-Shop/', '/work/demo-shop', true), true);
  assert.equal(samePath('/Work/Demo-Shop', '/work/demo-shop', false), false);
  assert.equal(samePath(null, REPO), false);
  assert.equal(cwdInLsof('p40\nfcwd\nn/work/demo shop\n'), '/work/demo shop');
  assert.equal(cwdInLsof(''), null);
});

test('the CLI\'s relaunched child: parent and child must name the same workspace; the parent (topmost) is the session', () => {
  const clash = resolve({ pids: pidsOf({ 50: { ws: WS_OTHER, cwd: REPO, preload: false } }) });
  assert.equal(clash.kind, 'local'); assert.match(clash.why, /different workspaces/);
  // only the child runs the entry (a parent that is something else): the child is the topmost Gemini process
  const onlyChild = resolve({ pids: new Map([[50, { ws: WS, cwd: REPO, preload: false }]]) });
  assert.equal(onlyChild.kind, 'agent'); assert.equal(onlyChild.sessionPid, 50);
});

test('a Claude or Codex session anywhere in the chain decides, never the Gemini name', () => {
  const claudeTop = [...CHAIN.slice(0, 5), link(25, 20, '/x/claude'), CHAIN[5]].map((l) => (l.pid === 30 ? { ...l, ppid: 25 } : l));
  const sessions = new Map([[25, { workspaceId: WS_OTHER, start: 1025, vendor: 'claude' }]]);
  const above = resolveChain(claudeTop, { boardPid: 9999, sessions, envOf: () => WS_OTHER, gemini: { pids: pidsOf(), agents: AGENTS } });
  assert.equal(above.kind, 'agent'); assert.equal(above.vendor, 'claude'); assert.equal(above.workspaceId, WS_OTHER);
  // a Gemini CLI started from a Claude pane, the Claude session BELOW in the chain is still the one that decides
  const below = resolveChain(CHAIN, { boardPid: 9999, sessions: new Map([[60, { workspaceId: WS_OTHER, start: 1060, vendor: 'claude' }]]), envOf: () => WS_OTHER, gemini: { pids: pidsOf(), agents: AGENTS } });
  assert.equal(below.vendor, 'claude');
  // a claude program the board cannot name: nobody, and never the Gemini agent
  const unnamed = resolveChain([CHAIN[0], link(60, 50, '/x/claude'), ...CHAIN.slice(2)], { boardPid: 9999, envOf: () => null, gemini: { pids: pidsOf(), agents: AGENTS } });
  assert.equal(unnamed.kind, 'local'); assert.equal(unnamed.agentAncestor, true);
});

test('adds only: with no Gemini input every chain reads as before; a Gemini process makes an unnamed chain an agent ancestor', () => {
  const before = resolveChain(CHAIN, { boardPid: 9999 });
  assert.deepEqual(before, resolveChain(CHAIN, { boardPid: 9999, gemini: null }));
  assert.equal(before.kind, 'local'); assert.equal(before.agentAncestor, false);
  const unnamed = resolve({ agents: new Map() });
  assert.equal(unnamed.agentAncestor, true);
  // the decision door refuses it (rule 1) under both tripwires; before, a plain terminal under 'agent' only "would" refuse
  for (const mode of ['agent', 'browser']) {
    assert.equal(doorVerdict(resolve(), mode).refuse, 'agent', mode);
    assert.equal(doorVerdict(unnamed, mode).refuse, 'agent', mode);
  }
  assert.equal(doorVerdict(before, 'agent').refuse, null);
});

test('own standing only: a proven Gemini name proves that agent and nobody else', () => {
  const ev = resolve();
  const isOwner = (n) => n === 'owner';
  assert.equal(nameVerdict(ev, 'demo-gemini', { isOwner }).proven, true);
  for (const other of ['mission-control-main', 'demo-claude', 'demo-job', 'board', 'owner']) {
    assert.equal(nameVerdict(ev, other, { isOwner }).proven, false, other);
  }
  // even with the decision token, a Gemini session behind the request never proves the owner
  assert.equal(nameVerdict(ev, 'owner', { isOwner, ownerToken: true }).proven, false);
  // and the directory never offers a Mission Control entry to be named (test above)
});

test('the hook\'s identity: a named Gemini session is that agent, not forced; an unnamed one under cmux keeps the declared name, enforced', () => {
  assert.deepEqual(hookIdentity(resolve(), { declared: 'x', folder: REPO }), { agent: 'demo-gemini', force: false, basis: 'gemini-env' });
  const unnamed = hookIdentity(resolve({ agents: new Map() }), { declared: 'demo-gemini', folder: REPO });
  assert.equal(unnamed.agent, 'demo-gemini'); assert.equal(unnamed.force, true);
  // before this change such a chain was a plain terminal: unregistered, not forced
  assert.deepEqual(hookIdentity(resolveChain(CHAIN, { boardPid: 9999 }), { declared: 'demo-gemini', folder: REPO }), { agent: `unregistered:${REPO}`, force: false, basis: 'local' });
});

test('the LIMIT, fixed as behaviour: a process with a planted workspace id, the real entry and the agent\'s folder is named', () => {
  // nothing the board reads binds the process to its pane (cmux's record has no pid or tty): the same
  // limit as the env basis of Claude and Codex. This test fails if that ever changes, so the docs move with it.
  const planted = [link(71, 41, NODE), link(41, 31, NODE), link(31, 21, '/usr/bin/login'), link(21, 1, CMUX)];
  const r = resolveChain(planted, { boardPid: 9999, gemini: { pids: new Map([[41, { ws: WS, cwd: REPO, preload: false }]]), agents: AGENTS } });
  assert.equal(r.kind, 'agent'); assert.equal(r.name, 'demo-gemini');
});

test('the entry is found once at start: a setting, else the first gemini on the PATH; not found = off, with the reason', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gemini entry '));
  const bin = path.join(dir, 'bin'); const lib = path.join(dir, 'lib');
  mkdirSync(bin); mkdirSync(lib);
  const entry = path.join(lib, 'gemini.js'); writeFileSync(entry, '');
  symlinkSync(entry, path.join(bin, 'gemini'));
  const found = resolveGeminiEntry({ pathEnv: `/nonexistent:relative/bin:${bin}` });
  assert.equal(found.on, true); assert.equal(found.entry, realpathSync(entry));
  assert.deepEqual(found.spellings, [path.join(bin, 'gemini'), realpathSync(entry)]);
  assert.deepEqual(resolveGeminiEntry({ pathEnv: '/nonexistent' }), { on: false, why: 'no gemini on the board\'s PATH' });
  assert.equal(resolveGeminiEntry({ configured: false }).on, false);
  assert.match(resolveGeminiEntry({ configured: 'gemini' }).why, /not an absolute path/);
  assert.match(resolveGeminiEntry({ configured: path.join(dir, 'gone.js') }).why, /does not resolve to a file/);
  assert.match(resolveGeminiEntry({ configured: lib }).why, /does not resolve to a file/, 'a folder is not the entry');
  assert.equal(resolveGeminiEntry({ configured: entry, pathEnv: '' }).on, true);
  // the setting: absent = look on the PATH; false = off; a string = that file
  assert.equal('geminiEntry' in callerSettings({ mode: 'observe' }), false);
  assert.equal(callerSettings({ geminiEntry: false }).geminiEntry, false);
  assert.equal(callerSettings({ geminiEntry: entry }).geminiEntry, entry);
  assert.equal('geminiEntry' in callerSettings({ geminiEntry: 3 }), false);
});

// the lookup end to end, with fixed answers from ps and lsof
const PS = [
  ['70', '60', NODE], ['60', '50', '/bin/sh'], ['50', '40', NODE], ['40', '30', NODE], ['30', '20', '/usr/bin/login'], ['20', '1', CMUX],
].map(([p, pp, c]) => `${p.padStart(5)} ${pp.padStart(5)} Mon Jan  5 09:00:${String(Number(p) % 60).padStart(2, '0')} 2026 ${c}`).join('\n');
const fakeRun = ({ args = {}, env = {}, cwd = {} } = {}) => {
  const calls = [];
  const run = async (cmd, a) => {
    calls.push([cmd, ...a].join(' '));
    if (cmd === 'lsof' && a[0] === '-nP') return { out: 'p70\ncnode\nn127.0.0.1:50123->127.0.0.1:3210\n', err: null };
    if (cmd === 'lsof' && a.includes('cwd')) { const p = Number(a[2]); return { out: cwd[p] ? `p${p}\nfcwd\nn${cwd[p]}\n` : '', err: null }; }
    if (cmd === 'ps' && a[0] === '-axo') return { out: PS, err: null };
    if (cmd === 'ps' && a[0] === '-E') { const p = Number(a[a.length - 1]); return { out: env[p] ? `${NODE} x CMUX_WORKSPACE_ID=${env[p]}` : `${NODE} x`, err: null }; }
    if (cmd === 'ps' && a[0] === '-ww') { const p = Number(a[a.length - 1]); return { out: args[p] || `node /x/${p}.js`, err: null }; }
    return { out: '', err: null };
  };
  return { run, calls };
};
const REQ = { remoteAddress: '127.0.0.1', remotePort: 50123, localPort: 3210 };
const GEM = { on: true, entry: ENTRY, spellings: SPELL };
const live = { args: { 40: `node ${LINK}`, 50: `${NODE} --max-old-space-size=8192 ${LINK}` }, env: { 40: WS, 50: WS }, cwd: { 40: REPO, 50: REPO } };

test('the lookup: named end to end; with the entry not found it reads nothing more and says why on the reading', async () => {
  const f = fakeRun(live);
  const ev = createCallerEvidence({ run: f.run, boardPid: 9999, gemini: GEM, geminiAgents: async () => new Map([[WS, { name: 'demo-gemini', repo: REPO }]]), realpath: async (p) => p });
  const r = await ev.of(REQ);
  assert.equal(r.kind, 'agent'); assert.equal(r.name, 'demo-gemini'); assert.equal(r.vendor, 'gemini'); assert.equal(r.pid, 70);
  assert.deepEqual(ev.stats.gemini, { on: true, entry: ENTRY });
  // the folder and environment are read only for the processes that run the entry
  assert.equal(f.calls.filter((c) => c.includes('-d cwd')).length, 2);
  assert.ok(!f.calls.some((c) => c.startsWith('ps -ww') && / 60$/.test(c)), 'sh is not a Node program: its arguments are not read');

  const g = fakeRun(live);
  const off = createCallerEvidence({ run: g.run, boardPid: 9999, gemini: { on: false, why: 'no gemini on the board\'s PATH' }, geminiAgents: async () => { throw new Error('must not be asked'); } });
  const r2 = await off.of(REQ);
  assert.equal(r2.kind, 'local'); assert.equal(r2.agentAncestor, false, 'off = exactly the reading before this change');
  assert.deepEqual(off.stats.gemini, { on: false, why: 'no gemini on the board\'s PATH' });
  assert.ok(!g.calls.some((c) => c.startsWith('ps -ww') || c.includes('-d cwd')));

  // the default (no gemini option) is off too
  assert.equal(createCallerEvidence({ run: fakeRun().run }).stats.gemini.on, false);
});

test('the lookup: a directory that names the workspace for another folder, or does not list it, names nobody', async () => {
  for (const agents of [new Map([[WS, { name: 'demo-gemini', repo: '/work/other' }]]), new Map()]) {
    const ev = createCallerEvidence({ run: fakeRun(live).run, boardPid: 9999, gemini: GEM, geminiAgents: async () => agents, realpath: async (p) => p });
    const r = await ev.of(REQ);
    assert.equal(r.kind, 'local'); assert.equal(r.agentAncestor, true);
  }
});

test('real processes: macOS ps shows a Node script\'s arguments the way the match reads them, a folder with a space included', { skip: process.platform !== 'darwin' && 'macOS ps' }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gem ini '));
  const entry = path.join(dir, 'gemini.js');
  writeFileSync(entry, 'setTimeout(() => {}, 20000);\n');
  const copy = path.join(dir, 'copy', 'gemini.js'); mkdirSync(path.dirname(copy)); copyFileSync(entry, copy);
  const pre = path.join(dir, 'pre.cjs'); writeFileSync(pre, '');
  const kids = [
    spawn(process.execPath, ['--max-old-space-size=64', entry, '--flag'], { cwd: dir, stdio: 'ignore' }),
    spawn(process.execPath, [copy], { cwd: dir, stdio: 'ignore' }),
    spawn(process.execPath, [`--require=${pre}`, entry], { cwd: dir, stdio: 'ignore' }),
    spawn(process.execPath, [entry], { cwd: dir, stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: `--require "${pre}"` } }),
  ];
  try {
    await new Promise((r) => setTimeout(r, 300));
    const argsOf = (pid) => spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    const commOf = (pid) => spawnSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    const spell = [entry];
    assert.equal(geminiArgsMatch(argsOf(kids[0].pid), commOf(kids[0].pid), spell), true, argsOf(kids[0].pid));
    assert.equal(geminiArgsMatch(argsOf(kids[1].pid), commOf(kids[1].pid), spell), false, 'a copy is not the entry');
    assert.equal(geminiArgsMatch(argsOf(kids[2].pid), commOf(kids[2].pid), spell), false, 'a preload on the command line');
    // a preload through NODE_OPTIONS: the arguments look clean, the start environment shows it
    assert.equal(geminiArgsMatch(argsOf(kids[3].pid), commOf(kids[3].pid), spell), true);
    const envText = (pid) => spawnSync('ps', ['-E', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
    assert.equal(nodeOptionsLoadCode(envText(kids[3].pid)), true, 'NODE_OPTIONS preload seen in the start environment');
    assert.equal(nodeOptionsLoadCode(envText(kids[0].pid)), nodeOptionsLoadCode(`NODE_OPTIONS=${process.env.NODE_OPTIONS || ''}`), 'a start with no NODE_OPTIONS of its own reads clean');
    const cwd = cwdInLsof(spawnSync('lsof', ['-a', '-p', String(kids[0].pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).stdout);
    assert.equal(samePath(realpathSync(cwd), realpathSync(dir)), true);
  } finally { for (const k of kids) k.kill(); }
});
