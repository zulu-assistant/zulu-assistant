#!/usr/bin/env node
// Start check (#962 PR 2, Mission Control's A4): before the board ends itself to load a landed commit, the landing
// chain runs THIS file from the checkout at that commit, in a child with a bare environment. It loads what the board
// would load at start and nothing more: a syntax check of server.mjs, then every module server.mjs imports by a
// relative path (src/config.mjs among them, which reads this machine's overlay registry). No listening, no poll, no
// writes of its own. Exit 0 = the new code loads here; anything else = the chain stops and the old board stays up.
// What it cannot see: a fault that shows only when the board listens or runs its first poll.
//   node scripts/start-check.mjs
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fail = (why) => { process.stderr.write(`start check: ${String(why).split('\n').slice(0, 6).join(' | ').slice(0, 600)}\n`); process.exit(1); };

/** The relative specifiers of a module's static imports (pure). */
function relativeImports(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/^\s*import\s[^;]*?\sfrom\s+['"](\.{1,2}\/[^'"]+)['"]/gms)) out.add(m[1]);
  for (const m of String(text).matchAll(/^\s*import\s+['"](\.{1,2}\/[^'"]+)['"]/gm)) out.add(m[1]);
  return [...out];
}

const server = path.join(ROOT, 'server.mjs');
const syntax = spawnSync(process.execPath, ['--check', server], { encoding: 'utf8', timeout: 5000 });
if (syntax.status !== 0) fail(`server.mjs does not parse: ${syntax.stderr || syntax.error?.message || `exit ${syntax.status}`}`);

let text;
try { text = readFileSync(server, 'utf8'); } catch (e) { fail(`server.mjs could not be read: ${e.message}`); }
const specs = relativeImports(text);
if (!specs.length) fail('server.mjs imports no module (not read as expected)');
for (const s of specs) {
  try { await import(pathToFileURL(path.resolve(ROOT, s)).href); }
  catch (e) { fail(`${s} did not load: ${e.message}`); }
}
process.stdout.write(`start check ok: server.mjs parses, ${specs.length} modules load\n`);
process.exit(0);
