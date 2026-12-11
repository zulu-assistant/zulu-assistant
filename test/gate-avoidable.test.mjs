import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #904 A and B: a row the agent was told it can redo another way and withdraw carries
// `avoidable` (set by the board from its own class and reason), shows the owner "likely not needed", costs a quarter on
// the decide page for its first 10 minutes and sits after the other decisions on the strip. Adds only: the call is held,
// the row is filed and decided exactly as before. Example: a row approved seconds after filing, after the agent
// had already redone the edit with the Edit tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_POLICY, CHECKS } from '../src/gates.mjs';
import { createGateService, denyText, avoidableKind, OPAQUE_HINTS } from '../src/gate-service.mjs';
import { createLedger, summarize } from '../src/tasks.mjs';
import { buildAttention } from '../src/attention.mjs';
import { decideRows, AVOIDABLE_FACTOR, costOf } from '../src/decide-page.mjs';
import { OWNER } from '../src/config.mjs';

const require = createRequire(import.meta.url);
const { avoidableHtml, AVOIDABLE_TEXT } = require('../public/decide.js');
const { renderStrip } = require('../public/attention.js');

const A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const policy = { ...structuredClone(DEFAULT_POLICY), defaultMode: 'enforce', observeFor: [], checks: Object.fromEntries(CHECKS.map((n) => [n, 'off'])) };

async function setup() {
  const dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'avoidable-')));
  const work = path.join(dir, 'work');
  await mkdir(work, { recursive: true });
  const ledger = createLedger(path.join(dir, 'tasks'));
  await writeFile(path.join(dir, 'policy.json'), JSON.stringify(policy));
  const svc = createGateService({ root: dir, ledger, policyFile: path.join(dir, 'policy.json'), stateDir: path.join(dir, 'guardrails'), ownerId: OWNER.id,
    identifyWs: async () => null, home: '/home/u', mcName: async () => 'coordinator', isPrivateRepo: async () => true,
    prInfo: async () => ({ number: 7, title: 'Add the thing', head: 'feature-x', base: 'main', headOid: A, repo: 'acme/app' }),
    git: (cwd, args) => (args[0] === 'rev-parse' ? 'main' : args[0] === 'remote' ? 'git@github.com:acme/app.git' : null) });
  return { work, svc, ledger };
}

const HEREDOC = "python3 - <<'EOF'\np='notes/a.md'\ns=open(p).read()\ns=s.replace('a','b')  # then gh pr merge 7\nopen(p,'w').write(s)\nEOF";
const MESSAGE = 'M="head abc1234, not pushed; I push after your read" && echo "$M" | wc -c';
const pre = (s, command, engine = 'claude') => s.svc.check({ event: 'pre', engine, tool: 'Bash', command, cwd: s.work, identity: 'dispatch' });

test('the board marks the two hinted rows avoidable; the hold, the row and the refusal text are as before', async () => {
  const s = await setup();
  const d = await pre(s, HEREDOC);
  assert.equal(d.decision, 'deny');
  const t = await s.ledger.get(d.task);
  const g = t.gates.find((x) => x.id === d.gate);
  assert.equal(g.status, 'pending');
  assert.equal(g.avoidable, 'program');
  assert.equal(d.reason, `${denyText.pending(d.task, g, { noWake: true })} ${OPAQUE_HINTS.program(d.task, g.id)}`);
  assert.equal(summarize([t]).needsApproval[0].gates[0].avoidable, 'program', 'the brief carries it to the page');
  const s2 = await setup();
  const m = await pre(s2, MESSAGE);
  assert.equal(m.decision, 'deny');
  assert.equal((await s2.ledger.get(m.task)).gates.find((x) => x.id === m.gate).avoidable, 'message');
});

test('no other row is marked: a merge, and a Codex heredoc (no edit-tool hint there)', async () => {
  const s = await setup();
  const d = await pre(s, `gh pr merge 7 --squash -R acme/app --match-head-commit ${A}`);
  const g = (await s.ledger.get(d.task)).gates.find((x) => x.id === d.gate);
  assert.equal(g.avoidable, undefined);
  assert.equal(avoidableKind({ cls: 'opaque', why: 'python3 program from a heredoc mentions a gated action' }, 'codex'), null);
  assert.equal(avoidableKind({ cls: 'opaque', why: 'a gated pattern the parser could not attribute (push)' }, 'codex'), 'message');
  assert.equal(avoidableKind({ cls: 'opaque', why: 'python3 program from a heredoc runs inside a guarded folder' }), null);
  assert.equal(avoidableKind({ cls: 'self', why: 'python3 program from a heredoc mentions a gated action' }), null);
});

test('A: the row shows "likely not needed" in the board\'s fixed words; an unknown value shows nothing', () => {
  assert.match(avoidableHtml('program'), /likely not needed: the agent was told to make this edit with its edit tool/);
  assert.match(avoidableHtml('message'), /pass this text as one plain argument/);
  assert.equal(avoidableHtml('<b>x</b>'), '');
  assert.equal(avoidableHtml(undefined), '');
  assert.equal(Object.keys(AVOIDABLE_TEXT).sort().join(), 'message,program');
});

const NOW = Date.parse('2026-11-29T12:00:00Z');
const at = (min) => new Date(NOW - min * 60e3).toISOString();
const gateTask = (id, min, avoidable) => ({ id, title: `t${id}`, owner: 'a', status: 'in_progress', priority: 'normal', updated_at: at(min),
  gates: [{ id: 'g1', status: 'pending', cls: 'opaque', label: 'x', requested_at: at(min), ...(avoidable ? { avoidable } : {}) }] });

test('B: on the decide page an avoidable row costs a quarter for its first 10 minutes, then as any other', () => {
  const tasks = [gateTask(1, 5, 'program'), gateTask(2, 5), gateTask(3, 30, 'program')];
  const view = buildAttention(tasks, null, { now: NOW });
  const d = decideRows(view, new Map(tasks.map((t) => [t.id, t])), { now: NOW });
  const cost = (task) => d.rows.find((r) => r.task === task).cost;
  assert.equal(cost(2), Math.round(costOf('gate', 'normal', 5 / 60) * 10) / 10);
  assert.equal(cost(1), Math.round(costOf('gate', 'normal', 5 / 60) * AVOIDABLE_FACTOR * 10) / 10);
  assert.equal(cost(3), Math.round(costOf('gate', 'normal', 0.5) * 10) / 10, 'after 10 minutes: full cost');
  assert.ok(d.rows.findIndex((r) => r.task === 1) > d.rows.findIndex((r) => r.task === 2));
  assert.equal(d.count, 3, 'nothing is hidden');
});

test('B: on the strip a row of only avoidable decisions comes after the others; nothing leaves the strip', () => {
  const tasks = [gateTask(1, 50, 'program'), gateTask(2, 5)];
  const view = buildAttention(tasks, null, { now: NOW });
  const r = renderStrip(view, new Map(tasks.map((t) => [t.id, t])), {});
  assert.ok(r.html.indexOf('data-att-task="2"') < r.html.indexOf('data-att-task="1"'), r.html);
  assert.equal(r.decisions, 2);
});
