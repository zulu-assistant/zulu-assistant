import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #904: the resident and worker briefs say up front that file and vault-note edits go
// through the edit tool, never an inline program or a heredoc: many rows the agents withdrew were such edits (a
// heredoc program that changed a source file or a note), and the owner saw each one; others were an approved
// command run with something chained in front or behind, so the brief also says "alone".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(ROOT + rel, 'utf8');

for (const rel of ['scripts/resident-launch.sh', 'scripts/agent-spawn.sh']) {
  test(`${rel}: the edit-tool rule comes before the Guardrails paragraph`, () => {
    const s = read(rel);
    const edits = s.indexOf('Edits first: change files and vault notes ONLY with your edit tool');
    const guard = s.indexOf('Guardrails: a gated command');
    assert.ok(edits > 0, 'the edit-tool rule is in the brief');
    assert.ok(guard > edits, 'it comes before the Guardrails paragraph');
    const rule = s.slice(edits, guard);
    for (const words of ['Edit or Write', 'apply_patch', 'inline program', 'heredoc']) assert.ok(rule.includes(words), words);
  });
  test(`${rel}: an approved command is run exactly, once and alone`, () => {
    assert.match(read(rel), /run that exact command\s+once and\s+alone \(nothing chained before or after it\)/);
  });
  test(`${rel}: the old trailing sentence is gone (one rule, said once)`, () => {
    assert.ok(!read(rel).includes('Write notes with your edit tool, not with heredocs'));
  });
}
