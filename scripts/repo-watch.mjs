#!/usr/bin/env node
// The weekly repo backup check's reading, printed now (src/repo-watch.mjs). Read-only: no fetch, no state file, no
// ledger write. Usage: node scripts/repo-watch.mjs [--json]
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SETTINGS, resolve } from '../src/config.mjs';
import { watchList, readAll, readingText } from '../src/repo-watch.mjs';

function directory() {
  try {
    const doc = JSON.parse(readFileSync(resolve('config/agents.json'), 'utf8'));
    const a = doc.agents || {};
    return Array.isArray(a) ? a : Object.values(a);
  } catch { return []; }
}

export async function main(argv = process.argv.slice(2)) {
  const cfg = SETTINGS.repoWatch || {};
  const reading = await readAll(watchList({ agents: directory(), cfg }));
  if (argv.includes('--json')) console.log(JSON.stringify(reading, null, 1));
  else console.log(readingText(reading, undefined, { max: Infinity }));
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main().catch((e) => { console.error(e.message); process.exit(1); });
