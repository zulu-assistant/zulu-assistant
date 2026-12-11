import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #988: a brace opens or closes a group only in COMMAND position (zsh runs `{cmd}`
// written without spaces); in argument position (`{}`, `{a,b}`, `-I{}`) it is part of a word. Neutral fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, parseCommand, DEFAULT_POLICY, CHECKS } from '../src/gates.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ctx = { home: '/home/u', git: () => null };
const cls = (command, p = DEFAULT_POLICY) => { const r = classify({ tool: 'Bash', command, cwd: '/home/u/work' }, p, ctx); return r.verdict === 'gate' ? r.cls : 'clear'; };
const toks = (command) => parseCommand(command).cmds.map((c) => c.tokens);
const allEnforce = { ...structuredClone(DEFAULT_POLICY), checks: Object.fromEntries(CHECKS.map((n) => [n, 'enforce'])) };

test('a group written without spaces is read as the command inside it (zsh runs it)', () => {
  for (const [c, want] of [['{gh pr merge 3 --squash}', 'merge'], ['{git push origin main}', 'push'], ['{rm -rf /tmp/outside}', 'delete'],
    ['true && {gh pr merge 3 --squash}', 'merge'], ['{gh pr merge 3 --squash;}', 'merge'], ['if true; then {git push origin main}; fi', 'push'],
    ['while true; do {git push origin main}; done', 'push'], ['! {gh pr merge 3}', 'merge'], ['{ gh pr merge 3 --squash }', 'merge'],
    ['{ gh pr merge 3 --squash; }', 'merge'], ['{ echo a; git push origin main; }', 'push']])
    assert.equal(cls(c), want, c);
  assert.deepEqual(toks('{git push origin main}'), [['git', 'push', 'origin', 'main']], 'the closing brace leaves the last word');
  assert.deepEqual(toks('{ echo a; echo b; }'), [['echo', 'a'], ['echo', 'b']], 'a real group');
});

test('a brace word in argument position stays a word: no phantom command, no lost words', () => {
  assert.deepEqual(toks('echo {} rm -rf /tmp/x'), [['echo', '{}', 'rm', '-rf', '/tmp/x']]);
  assert.equal(cls('echo {} rm -rf /tmp/x'), 'clear', 'bash and zsh only echo the words');
  assert.equal(cls('echo {a,b} gh pr merge 3', allEnforce), 'clear');
  assert.deepEqual(toks('find . -exec docker exec {} env \\;'), [['find', '.', '-exec', 'docker', 'exec', '{}', 'env', ';']]);
  assert.deepEqual(toks('echo x | xargs -I{} git push {} main')[1], ['xargs', '-I{}', 'git', 'push', '{}', 'main']);
  assert.deepEqual(toks('ls {a,b} }x'), [['ls', '{a,b}', '}x']]);
  assert.equal(cls('jq -n {} | cat'), 'clear');
  // what main held stays held
  assert.equal(cls('find . -exec rm {} \\;'), 'delete');
  assert.equal(cls('printf %s {} && git push origin main'), 'push');
  assert.equal(cls('xargs -I{} git push {} main'), 'opaque');
});

test('the group test reads the brace position, never an unanchored pattern again (the source line)', () => {
  const src = readFileSync(path.join(HERE, '..', 'src', 'gates.mjs'), 'utf8');
  assert.doesNotMatch(src, /\/\[\\s;\]\|\$\/\.test/, 'the unanchored /[\\s;]|$/ test is gone');
  assert.match(src, /const atCommand = tok == null && cur\.raw\.every/);
});
