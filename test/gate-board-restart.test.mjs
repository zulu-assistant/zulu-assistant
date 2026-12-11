import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, compileTriggers, DEFAULT_POLICY } from '../src/gates.mjs';

// #743 (from #879): a rules-file addition that holds an agent's restart or stop of the board's own LaunchAgent for
// the owner. It adds one list and one rule in class `self` (not standing, so a program go never covers it); the
// classifier is unchanged. Neutral fixtures: the board's label is com.example.board.
const RULE = { bin: 'launchctl', argsAny: ['kickstart', 'kill', 'stop', 'bootout', 'unload', 'disable', 'remove'], labels: '@boardLabels' };

function policyWith(add) {
  const p = structuredClone(DEFAULT_POLICY);
  p.lists.paidOrOutbound = ['com.example.sender'];
  if (add) {
    p.lists.boardLabels = ['com.example.board'];
    p.classes.find((c) => c.id === 'self').rules.push(structuredClone(RULE));
  }
  return p;
}
const ctxFor = (p) => ({ home: '/home/u', boardRoot: '/work/board', repoRoot: () => null, git: () => null, triggers: compileTriggers(p) });
const before = policyWith(false); const after = policyWith(true);
const B = ctxFor(before); const A = ctxFor(after);
const run = (command, p, c) => classify({ tool: 'Bash', command, cwd: '/work/app' }, p, c);

const HELD = [
  'launchctl kickstart -k gui/501/com.example.board',
  'launchctl kickstart gui/501/com.example.board',
  'launchctl kill TERM gui/501/com.example.board',
  'launchctl stop com.example.board',
  'launchctl remove com.example.board',
  'launchctl bootout gui/501/com.example.board',
  'launchctl unload /home/u/Library/LaunchAgents/com.example.board.plist',
  'launchctl disable gui/501/com.example.board',
  'cd /work/board && launchctl kickstart -k gui/501/com.example.board',
  'sleep 2; launchctl kickstart -k gui/501/com.example.board',
  'sudo launchctl kickstart -k gui/501/com.example.board',
];
const FREE = [
  'launchctl print gui/501/com.example.board',
  'launchctl list com.example.board',
  'launchctl kickstart gui/501/com.example.other',
  'launchctl kickstart -k gui/501/com.example.board-helper',
  'grep kickstart logs/server.log',
];

test('the rule holds a restart or stop of the board label as class self', () => {
  for (const cmd of HELD) {
    const r = run(cmd, after, A);
    assert.equal(r.verdict, 'gate', `${cmd} → ${r.verdict} (${r.why})`);
  }
  for (const cmd of HELD.filter((c) => /kickstart|kill|stop|remove/.test(c))) {
    assert.equal(run(cmd, after, A).cls, 'self', cmd);
    assert.notEqual(run(cmd, before, B).verdict, 'gate', `without the rule ${cmd} passed (the gap of #857 and #879)`);
  }
});

test('reads of the board label, other labels and plain text stay free', () => {
  for (const cmd of FREE) {
    const r = run(cmd, after, A);
    assert.equal(r.verdict, 'clear', `${cmd} → ${r.verdict} ${r.cls}: ${r.why}`);
  }
});

test('adds only: every call held without the rule is held with it, in the same class', () => {
  const sample = [...HELD, ...FREE, 'launchctl kickstart gui/501/com.example.sender', 'launchctl bootout gui/501/com.example.other',
    'gh pr merge 5', 'git push origin main', 'launchctl load /home/u/Library/LaunchAgents/com.example.board.plist'];
  for (const cmd of sample) {
    const b = run(cmd, before, B); const a = run(cmd, after, A);
    if (b.verdict === 'gate') { assert.equal(a.verdict, 'gate', cmd); assert.equal(a.cls, b.cls, cmd); }
  }
});
