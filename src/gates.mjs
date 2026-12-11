// Guardrails: which agent tool calls are gated (pure — no board, no config, no I/O
// except what the caller injects through ctx). Used by the hook (scripts/gate-hook.mjs)
// and the board (server.mjs, src/gate-ledger.mjs). docs/GUARDRAILS.md has the model.
//
// Invariant (tested): every trigger hit in a command is either attributed to a simple
// command the parser recognised — which is then classified, gated or cleared — or the
// whole call is gated as `opaque`. A hit is never dropped.
import { createHash } from 'node:crypto';
import path from 'node:path';

export const OPAQUE = { id: 'opaque', label: 'A command the gate cannot read with certainty' };
/** The tool names a shell call arrives under (Claude Code's Bash; Codex's shell tools). The one list (#548). */
export const SHELL_TOOL_NAMES = ['Bash', 'shell', 'exec_command', 'local_shell', 'container.exec', 'unified_exec'];
export const isShellTool = (t) => SHELL_TOOL_NAMES.some((n) => n.toLowerCase() === String(t || '').toLowerCase());
export const MCP_UNLISTED = { id: 'mcp-unlisted', label: 'An MCP tool nobody has classified' };
// the start of a tool's own name that reads as a read, when the policy sets no pattern of its own
export const MCP_READ_PATTERN = '^(get|list|search|read|fetch|query|view|describe|find|lookup|check|status|info|count)([-_A-Z].*)?$';
/** mcp__<server>__<tool> → { server, name }, or null for any other tool. */
export function mcpParts(tool) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(tool || ''));
  return m ? { server: m[1], name: m[2] } : null;
}
/** The key the hook's allow file holds for a tool that may pass without a check: its name and where its server came from. */
export const mcpAllowKey = (tool, source) => `${tool} ${source || '-'}`;
/** Is this tool on the policy's read list (exact names or globs in lists.mcpRead, else the read pattern on the tool's own name)? */
export function mcpIsRead(tool, policy) {
  const parts = mcpParts(tool);
  if (!parts) return false;
  if ((policy?.lists?.mcpRead || []).some((g) => globMatch(String(g), tool))) return true;
  const pat = policy?.mcpReadPattern === undefined ? MCP_READ_PATTERN : policy.mcpReadPattern;
  try { return !!pat && new RegExp(pat).test(parts.name); } catch { return false; }
}
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'osascript', 'deno', 'bun', 'php', 'tsx', 'ts-node']);
// shells read as shells that are not on SHELLS (#612): csh and tcsh ship with macOS. Reading their text with the sh
// grammar only adds holds. Kept apart so that, like a versioned name, they keep the unknown program's readings.
const FURTHER_SHELLS = new Set(['csh', 'tcsh', 'ash', 'mksh', 'rbash']);
/**
 * The plain name of an interpreter or a shell named with its version or a packager's name (#612): `python3.13`,
 * `python3.13t`, `python3-intel64`, `pythonw`, `pypy3`, `ipython3` → python3; `python2.7` → python; `node22`, `nodejs`
 * → node; `ruby3.3`, `perl5.36`, `php8.3`, `bash5`, `bash-5.2`, `zsh-5.9`, `ksh93` → the name without the number. Any
 * other name comes back as it is (`python3-config`, `node-gyp`, `php-fpm`). Every place that asks whether a program is
 * an interpreter or a shell, or looks one up in a table, reads it through this.
 */
export function progName(bin) {
  if (bin == null) return bin;
  const b = String(bin);
  if (SHELLS.has(b) || INTERPRETERS.has(b) || FURTHER_SHELLS.has(b)) return b;
  if (b === 'nodejs') return 'node';
  // version (with or without a dash), build letters (t, d, m, u) and macOS's -intel64 build
  const py = /^(python|pythonw|pypy|ipython)(?:-?([0-9][0-9.]*)[dmtu]*)?(?:-intel64)?$/.exec(b);
  if (py) return py[2]?.startsWith('2') || (!py[2] && b === 'pypy') ? 'python' : 'python3';
  const m = /^(node|ruby|perl|php|bash|zsh|ksh|fish)-?[0-9][0-9.]*$/.exec(b);
  return m ? m[1] : b;
}
const isShell = (bin) => SHELLS.has(progName(bin)) || FURTHER_SHELLS.has(bin);
const isInterpreter = (bin) => INTERPRETERS.has(progName(bin));
/** Literally on one of the two lists: only these skip the readings of an unknown program (#612, adds holds only). */
const onTheLists = (bin) => SHELLS.has(bin) || INTERPRETERS.has(bin);
const OLD_WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'nice', 'timeout', 'caffeinate', 'builtin']);
// words that only run the words after them. The second group joined in 1.3 (they were read as the program,
// which hid the call behind them): zsh's noglob / nocorrect / `-`, and plain launchers.
const WRAPPERS = new Set([...OLD_WRAPPERS, 'noglob', 'nocorrect', '-', 'repeat', 'arch', 'stdbuf', 'setsid', 'doas', 'chronic', 'unbuffer', 'rlwrap', 'ionice', 'taskpolicy',
  'gtimeout', 'gnice', 'genv', 'gstdbuf']);
const INDIRECT = new Set(['eval', 'source', '.', 'xargs', 'ssh', 'parallel', 'watch']);
// builtins that give a name its value as one of their words (`export Z=zulu`)
const NAMING_BINS = new Set(['export', 'declare', 'local', 'readonly', 'typeset']);
const OLD_VALUE_FLAGS = { git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path', '--super-prefix'], gh: ['-R', '--repo'], sudo: ['-u', '-g'], nice: ['-n'], env: ['-u', '-S', '-C'] };
// flags of a wrapper that take a value (the value is not the program)
const VALUE_FLAGS = { ...OLD_VALUE_FLAGS, sudo: ['-u', '-g', '-D', '-h', '-C', '-T', '-p', '-R', '-r', '-t', '-U', '--user', '--group', '--chdir', '--host', '--prompt', '--close-from', '--command-timeout', '--role', '--type', '--other-user', '--chroot', '--login-class'],
  env: ['-u', '-S', '-C', '-P', '--unset', '--chdir', '--split-string'], time: ['-o', '-f', '--output', '--format'], nice: ['-n', '--adjustment'], gnice: ['-n', '--adjustment'],
  timeout: ['-s', '--signal', '-k', '--kill-after'], gtimeout: ['-s', '--signal', '-k', '--kill-after'], caffeinate: ['-t', '-w'], exec: ['-a'], doas: ['-u', '-C'],
  stdbuf: ['-i', '-o', '-e'], gstdbuf: ['-i', '-o', '-e'], ionice: ['-c', '-n', '-p'], taskpolicy: ['-c', '-d', '-g', '-t', '-l', '-p'], arch: ['-e', '-d', '-arch'], genv: ['-u', '-S', '-C', '--unset', '--chdir', '--split-string'] };
const SCRIPT_EXT = /\.(py|mjs|cjs|js|ts|sh|bash|zsh|rb|pl|php)$/;
const MAX_DEPTH = 6;
// shell words that only introduce the command after them (`if x; then y`, `while x; do y`, `! x`): the
// program is the next word. Without this a gated command after `then` or `do` was read as arguments.
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'coproc']);
// 1.3 checks: each has a switch in policy.checks (off | observe | enforce; absent = observe). In off and
// observe the verdict is exactly what it was without the check; observe adds `wouldHold` to a clear verdict.
export const CHECKS = ['inlineBodies', 'renamedBins', 'selfProtect', 'mcpDefault', 'remoteWrite', 'desktop', 'paneReach', 'runners', 'engineStart'];
export const CHECK_MODES = ['off', 'observe', 'enforce'];
export function checkMode(policy, name) {
  const m = policy?.checks?.[name];
  return CHECK_MODES.includes(m) ? m : 'observe';
}
// code passed on the command line: `node -e`, `python3 -c`, `perl -ne`, `osascript -e`, `deno eval` …
const INLINE = [
  { bin: /^(node[0-9.]*|nodejs|bun|tsx|ts-node)$/, flag: /^(-[a-z]*[ep]|--eval|--print)$/, eq: /^--(eval|print)=/ },
  { bin: /^(python|pypy)[0-9.]*$/, flag: /^-[A-Za-z]*c$/ },
  { bin: /^perl[0-9.]*$/, flag: /^-[A-Za-z0-9]*[eE]$/ },
  { bin: /^ruby[0-9.]*$/, flag: /^-[A-Za-z]*e$/ },
  { bin: /^php[0-9.]*$/, flag: /^-r$/ },
  { bin: /^(osascript|lua[0-9.]*|rscript)$/i, flag: /^-e$/ },
  { bin: /^deno$/, sub: 'eval' },
];
/** The code bodies an interpreter was handed as arguments ([] for anything else). */
export function inlineBodies(bin, tokens) {
  const spec = bin && INLINE.find((x) => x.bin.test(bin) || x.bin.test(progName(bin)));   // `pythonw -c`, `python3.13t -c` (#612)
  if (!spec) return [];
  const out = [];
  if (spec.sub) {
    const k = tokens.indexOf(spec.sub);
    const body = k > 0 ? tokens.slice(k + 1).find((t) => !t.startsWith('-')) : null;
    return body == null ? out : [body];
  }
  for (let k = 1; k < tokens.length; k++) {
    if (spec.eq?.test(tokens[k])) out.push(tokens[k].slice(tokens[k].indexOf('=') + 1));
    else if (spec.flag.test(tokens[k]) && tokens[k + 1] != null) { out.push(tokens[k + 1]); k++; }
  }
  return out;
}
// programs that take their arguments as names or text, never as a subcommand: `cd deploy`, `echo push`
const PLAIN_BINS = new Set(['cd', 'chdir', 'pushd', 'popd', 'echo', 'printf', 'mkdir', 'rmdir', 'touch', 'cp', 'mv', 'rm', 'ln', 'chmod', 'chown', 'open',
  'which', 'type', 'export', 'set', 'unset', 'local', 'declare', 'readonly', 'true', 'false', ':', 'sleep', 'basename', 'dirname', 'realpath',
  'readlink', 'tee', 'date', 'pwd', 'read', 'return', 'exit', 'alias', 'hash', 'wait', 'man', 'for', 'case', 'select', 'function', '[[',
  'fi', 'done', 'esac', 'in', 'zip', 'unzip', 'tar', 'gzip', 'gunzip', 'find', 'sed', 'xargs', 'kill', 'pkill', 'killall', 'pgrep', 'ps', 'lsof']);
const USUAL_BIN_DIR = /^(\/opt\/homebrew\/bin|\/usr\/local\/bin|\/usr\/bin|\/bin|\/usr\/sbin|\/sbin)\/[^/]+$/;
const COMMAND_FLAGS = new Set(['-c', '--run', '--command', '--exec', '-x', '--cmd']);
const COMMAND_STRING_BINS = new Set(['trap', 'tmux', 'screen', 'at', 'batch', 'expect', 'su', 'script', 'nix-shell', 'osascript', 'hyperfine', 'entr', 'watchexec', 'eval', 'watch', 'ssh', 'parallel', 'xargs']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// runners whose first word IS the program they run (for ssh it is a host, for docker a subcommand, for an unknown tool nobody knows)
const RUNS_FIRST_WORD = new Set(['xargs', 'watch', 'parallel', 'eval', 'npx', 'bunx', 'uvx', 'pnpx']);
// programs whose words are text or file names: once a runner's words reach one, what follows is its arguments, not a call
const TEXT_BINS = new Set(['echo', 'printf', 'cat', 'grep', 'rg', 'ls', 'wc', 'head', 'tail', 'sed', 'awk', 'jq']);
const PACKAGE_VERBS = new Set(['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'upgrade', 'info', 'show', 'view', 'search', 'outdated', 'list', 'ls', 'why', 'link', 'unlink', 'reinstall', 'tap']);
// programs that can write a file without naming it (a folder, a pattern, an archive, a download): in the live checkout they go to the board
const LIVE_WRITERS = ['rm', 'mv', 'rmdir', 'cp', 'rsync', 'ditto', 'tar', 'unzip', 'patch', 'exec', 'install', 'ln', 'tee', 'sed', 'dd', 'truncate', 'touch', 'curl', 'wget',
  'gunzip', 'gzip', 'bunzip2', 'bzip2', 'unxz', 'xz', 'zstd', 'unzstd', 'uncompress', 'cpio', 'pax', '7z', '7za', '7zz', '7zr', 'bsdtar', 'gtar', 'unrar', 'unar', 'ex', 'ed', 'vi', 'vim', 'nvim'];
const TEXT_SENDERS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'httpie', 'nc', 'node', 'python', 'python3', 'deno', 'bun', 'ruby', 'perl', 'osascript', 'php']);

// ── fast-path triggers ──────────────────────────────────────────────────────
// One ERE per line in data/guardrails/triggers, matched (grep -iE) against the hook
// JSON after quotes/backslashes are stripped and \n/\t escapes turned into spaces —
// normalizeForTriggers() does the same here, so the shell and Node agree.
const B = '(^|[^[:alnum:]_.-])';
const E = '([^[:alnum:]_-]|$)';
const SP = '[[:space:]]';
const NEXT = '(.*[^[:alnum:]_.-])?';
const ereEsc = (s) => String(s).replace(/[.[\]()*+?{}|^$\\]/g, '\\$&');
export const DEFAULT_KEYWORDS = ['pr merge', 'push', 'deploy', 'bootstrap', 'bootout', 'kickstart', 'gate_decide', 'graphql_mutation'];

export function normalizeForTriggers(text) {
  // …then `/./` and a doubled slash inside a path are dropped (never the `//` after a scheme), so a path reads the same however it is spelled
  return String(text ?? '').replace(/\\[nt]/g, ' ').replace(/["'\\`]/g, '').replace(/\/(\.\/)+/g, '/').replace(/([^:/])\/{2,}/g, '$1/');
}

/** ERE trigger lines for a policy: rule triggers + keyword triggers (condition B). */
export function triggerLines(policy, opts = {}) { return triggerSpecs(policy, opts).map((t) => t.ere); }
/** #981: the `when` of the container rules: their fast-path lines only route (G1), and they make no program "ruled" for runners. */
const CONTAINER_RULE_WHENS = new Set(['containerInside', 'containerLifecycle']);
/** The lines with what the board needs to know about each: `live` lines are also matched against the call's folder. */
function triggerSpecs(policy, opts = {}) {
  const lines = new Set(); const liveLines = new Set(); const plain = new Set(); const routeLines = new Set();   // route lines send the call to the rules and never decide a hold by themselves
  // lines that come from a rule of a 1.3 check are matched against the command on ONE line, as the shell
  // sees it in the hook JSON (a real line break reads as a space). Older lines keep their reading.
  // A line that only a check's rules add belongs to that check: while the check is not enforced it routes
  // the call to the rules and never decides a hold by itself.
  let fromCheck = false;
  const checkOf = new Map(); const pathInfo = new Map();
  // a line is a route line only when every rule that makes it says so: a second rule with the same line decides as before
  const deciding = new Set(); const programOf = new Map();
  const out = { add: (l, route = false) => { lines.add(l); if (route) routeLines.add(l); else deciding.add(l); if (!fromCheck) plain.add(l); else if (!checkOf.has(l)) checkOf.set(l, fromCheck); } };
  // a guarded path's line: a single file's is its bare name at a path boundary, a folder's its path. `old` is
  // folder and name side by side, the only text that by itself says the guarded place is meant.
  const pathLine = (g) => {
    const f = pathFragments(g, policy)[0];
    if (!f) return;
    const single = !String(g).replace(/^<repo>\/|^<live>\/|^~\//, '').includes('*');
    const frag = String(g).startsWith('**/') ? f.replace(/^\//, '') : f;
    const ere = single ? `${B}${ereEsc(f)}${E}` : frag.includes('/') ? ereEsc(frag) : segment(frag);
    out.add(ere);
    pathInfo.set(ere, [...(pathInfo.get(ere) || []), { glob: String(g), old: sideBySide(g) }]);
  };
  // a folder whose guarded path is one name (`<live>/public/**`): the name as a whole path segment, never a
  // part of a longer word. The bare word sent every call whose text or folder merely contained it to the Node
  // step (a checkout in `…/zulu-public`, #541). A one-letter flag may stand right in front (`tar -Cpublic`).
  const segment = (name) => `(^|[^[:alnum:]_.-]|${SP}-[[:alnum:]]+)${ereEsc(name)}([^[:alnum:]_.-]|$)`;
  const word = (w) => `${B}${String(w).split(/\s+/).map(ereEsc).join(`${SP}+`)}${E}`;
  // a rule about the live checkout only fires when the call also names that checkout (its folder is in the
  // hook JSON as `cwd`, or in the command). Unknown checkout (the shipped fallback file): the bare line.
  const needle = liveNeedle(opts);
  const live = (ere) => { if (!needle) return ere; const l = `${needle}.*(${ere})|(${ere}).*${needle}`; liveLines.add(l); return l; };
  // program … words, with the checkout named before, between or after them (git -C <checkout> reset …)
  const liveBin = (bin, words) => {
    const G = `${B}${ereEsc(bin)}`; const S = `[^[:alnum:]_.-](${words.map(ereEsc).join('|')})${E}`;
    if (!needle) return `${G}.*${S}`;
    const l = `${needle}.*${G}.*${S}|${G}.*${needle}.*${S}|${G}.*${S}.*${needle}`; liveLines.add(l); return l;
  };
  const liveFragments = new Set(); let liveCheck = false;
  for (const c of policy?.classes || []) {
    for (const r of c.rules || []) {
      if (r.check && checkMode(policy, r.check) === 'off') continue;      // a check that is off adds no line
      fromCheck = r.check || false;
      if (r.bin) {
        // E consumes the separator after a word, so later words start with an optional "…<sep>"
        let re = `${B}${ereEsc(r.bin)}${E}`;
        for (const a of r.args || []) re += `${NEXT}${ereEsc(a)}${E}`;
        if (r.argsAny?.length) re += `${NEXT}(${r.argsAny.map(ereEsc).join('|')})${E}`;
        if (r.flagsAny?.length) re += `(.*[[:space:]])?${flagsEre(r.flagsAny, true)}`;
        if (r.urlAny?.length) re += `.*(${r.urlAny.map(ereEsc).join('|')})`;
        if (r.mentions?.length) re += `.*(${r.mentions.map(ereEsc).join('|')})`;
        if (r.when === 'engineStart') {
          // a session start: the program followed by one of the words that make it one, OR one of the settings
          // homes set (or the environment emptied) anywhere in front of it. The bare program name alone is no line.
          // These lines only ROUTE the call to the rule (which reads the parsed command): they are never a hit the
          // parser has to explain, so `env | grep claude` or `HOME=/tmp/x npm test && echo claude` is not held for them.
          const P = `${B}${ereEsc(r.bin)}${E}`;
          const route = (l) => out.add(l, true);
          if (r.triggerWords?.length) route(`${P}.*(${r.triggerWords.map(ereEsc).join('|')})`);
          for (const w of r.firstWords || []) route(`${B}${ereEsc(r.bin)}${SP}+${ereEsc(w)}${E}`);
          route(`(${ENGINE_ENV.join('|')})=.*${P}`);
          route(`${P}.*(${ENGINE_ENV.join('|')})=`);          // the name first, in a variable (`C=claude; HOME=/tmp/h $C`)
          route(`${B}env${E}.*${P}`);
        } else if (r.nameIsWord) {
          // a program whose name is also an ordinary word (the installer's is the product's own name: it stands in
          // folder names, note titles and report text). Its lines only ROUTE the call to the rule, which reads the
          // parsed command (#571); `programHides` keeps what the line caught where the program itself can hide.
          out.add(re, true); programOf.set(re, r.bin);
        } else if (CONTAINER_RULE_WHENS.has(r.when)) {
          // #981 (MC's G1): the container rules read the parsed command; the program's name in a heredoc program, a
          // note or a printed line is no container call, so these lines only ROUTE (never make a body opaque)
          out.add(re, true);
        } else
        out.add(r.when === 'liveCheckout' && r.argsAny?.length && !r.args ? liveBin(r.bin, r.argsAny) : re);
      } else if (r.flagsAny?.length) out.add(flagsEre(r.flagsAny));
      // a script rule that needs a flag: the flag line above already sends the call to the board, and
      // naming the script too would send EVERY run of it there
      if (r.scriptIn && !(r.flagsAny?.length && !r.bin && !r.args)) {
        // a listed script's name (plus its first argument when the rule names one). The argument is the
        // script's SUBCOMMAND, so it must follow the name directly: "task.sh gate", never "task.sh comment
        // N '…merge gate…'" or a later command's text on the same line (#429: 3 opaque gates on #427).
        for (const g of listOr(r.scriptIn, policy)) {
          const base = path.basename(String(g));
          if (!base || base.includes('*')) continue;
          out.add(`${ereEsc(base)}${r.args?.[0] ? `${SP}+${ereEsc(r.args[0])}${E}` : E}`);
          // …and the script handed over on the input, where the subcommand does not follow the name
          // (`sh -s -- gate 5 g1 approve < task.sh`, `cat task.sh | sh -s -- gate …`) (#532)
          if (r.args?.[0]) for (const l of [`<${SP}*[^[:space:]]*${ereEsc(base)}${E}`, `cat${SP}[^|;&]*${ereEsc(base)}[^|;&]*[|]`, `cat${SP}+[^[:space:]]*${ereEsc(base)}${SP}*[)]`]) out.add(l, true);
        }
      }
      // an MCP rule that belongs to a check needs no line: with that check on, every MCP call that is not on the
      // hook's allow file reaches the Node step anyway
      if (r.tool && !r.check) out.add(`tool_name:${SP}*${toolEre(r.tool)}`);
      // a guarded path: also matched against the folder the call is made from (a call from inside the folder names nothing)
      for (const p of [...(r.pathAny || []), ...(r.pathWrite ? [r.pathWrite] : [])]) for (const g of listOr(p, policy)) pathLine(g);
      for (const p of [].concat(r.pathGuard || [])) for (const g of listOr(p, policy)) {
        if (String(g).startsWith('<live>/') && needle) {
          // with the checkout named, the file's own name is enough: `cp /tmp/gates.mjs src/` names no full path
          const name = path.basename(String(g).replace(/\/\*\*$/, ''));
          if (name.length >= 4 && !name.includes('*')) { liveFragments.add(/\/\*\*$/.test(String(g)) ? segment(name) : ereEsc(name)); liveCheck = r.check || liveCheck; }
          continue;
        }
        pathLine(g);
      }
      // taking away a folder above a guarded file names none of them
      // …and neither does a recursive copy, a sync, an extract or a patch into one
      if (r.pathGuard && needle) {
        out.add(live(`${B}(${LIVE_WRITERS.join('|')})${E}`));
        // a redirect whose target is spelled with a variable, a glob or braces names no file either
        out.add(live('>[^|;&]*[$*?{[]'));
      }
      for (const t of r.textAny || []) out.add(ereEsc(t));
      if (r.sql) out.add(r.check ? String(r.sql).replace(/\\b/g, '').replace(/\\s\+/g, `${SP}+`).replace(/\\S\+/g, '[^[:space:]]+') : `(drop|truncate)${SP}+(table|schema|database)|delete${SP}+from`);
    }
  }
  fromCheck = liveCheck || 'selfProtect';
  if (liveFragments.size) out.add(live([...liveFragments].join('|')));
  fromCheck = false;
  for (const k of [...DEFAULT_KEYWORDS, ...(policy?.keywords || [])]) out.add(word(k));
  fromCheck = 'renamedBins';
  // renamed programs (1.3): a gated rule's leading words with no program name in front. One-word prefixes
  // are keywords already; these are the rest (secret set, repo delete …).
  if (checkMode(policy, 'renamedBins') !== 'off') {
    for (const p of gatedPrefixes(policy)) if (p.words.length > 1) out.add(word(p.words.join(' ')));
  }
  fromCheck = false;
  return [...lines].map((ere) => ({ ere, live: liveLines.has(ere), flat: liveLines.has(ere) || !plain.has(ere),
    ...(!plain.has(ere) && checkOf.has(ere) ? { check: checkOf.get(ere) } : {}), ...(pathInfo.has(ere) ? { path: pathInfo.get(ere) } : {}),
    ...(routeLines.has(ere) && !deciding.has(ere) ? { route: true, ...(programOf.has(ere) ? { program: programOf.get(ere) } : {}) } : {}) }));
}
// long flags exactly (--commit, --commit=x); one-letter flags also inside clusters (-rf).
// A flag may end the command, so in the hook's JSON it is followed by `",` → after quote-stripping a
// comma: the flag ends at ANY non-word character (E), never only at a space (#343 pilot failure b).
function flagsEre(flags, afterSep = false) {
  const long = flags.filter((f) => !/^-[A-Za-z]$/.test(f)).map(ereEsc);
  const short = flags.filter((f) => /^-[A-Za-z]$/.test(f)).map((f) => f[1]);
  const parts = [];
  if (long.length) parts.push(`(${long.join('|')})${E}`);
  if (short.length) parts.push(`-[[:alnum:]]*[${short.join('')}][[:alnum:]]*${E}`);
  return afterSep ? `(${parts.join('|')})` : `(^|[^[:alnum:]_-])(${parts.join('|')})`;
}
/**
 * The leading words of every program rule that names a gated action: two or more words (pr merge,
 * secret set), or one word that is also a keyword (push, deploy). A lone ordinary word (load, enable,
 * upgrade) is left out: it is the first argument of too many unrelated programs.
 */
export function gatedPrefixes(policy) {
  const kw = new Set([...DEFAULT_KEYWORDS, ...(policy?.keywords || [])].map((k) => String(k).toLowerCase()));
  const seen = new Set(); const out = [];
  for (const c of policy?.classes || []) for (const r of c.rules || []) {
    if (!r.bin || r.check) continue;                 // a 1.3 check's own rules are not "gated actions" to mimic
    const base = r.args || [];
    for (const words of r.argsAny?.length ? r.argsAny.map((a) => [...base, a]) : [base]) {
      if (!words.length || !(words.length > 1 || kw.has(words[0].toLowerCase()))) continue;
      const key = `${r.bin} ${words.join(' ')}`;
      if (!seen.has(key)) { seen.add(key); out.push({ bin: r.bin, words, cls: c.id }); }
    }
  }
  return out;
}
/** How the live checkout shows up in a call's text: its path below the home folder, else the whole path. */
function liveNeedle({ boardRoot, home } = {}) {
  if (!boardRoot) return null;
  const root = String(boardRoot).replace(/\/+$/, '');
  const h = String(home || '').replace(/\/+$/, '');
  const rel = h && root.startsWith(h + '/') ? root.slice(h.length + 1) : root;
  return rel.length >= 3 ? ereEsc(normalizeForTriggers(rel)) : null;
}
const toolEre = (re) => String(re).replace(/^\^/, '').replace(/\$$/, E);
/** Folder and name side by side: the longest literal run of a guarded path (what the line was before a single file's became its bare name). */
const sideBySide = (g) => String(g).replace(/^<repo>\/|^<live>\/|^~\//, '').split('*').sort((a, b) => b.length - a.length)[0];
/** Literal fragments of a path glob (longest literal run), with list refs expanded. */
function pathFragments(p, policy) {
  const items = String(p).startsWith('@') ? policy?.lists?.[String(p).slice(1)] || [] : [p];
  return items.map((g) => {
    const rest = String(g).replace(/^<repo>\/|^<live>\/|^~\//, '');
    // one file: its bare name. The folder and the name need not stand side by side in a call that reaches
    // it (`cd data && cat NAME`, `data/./NAME`, `data//NAME`, a call made from inside the folder).
    if (!rest.includes('*')) { const name = path.basename(rest); if (name.length >= 6) return name; }
    // a folder: its path without the closing slash, so `cd <folder> && …` is seen too
    return rest.split('*').sort((a, b) => b.length - a.length)[0].replace(/\/+$/, '');
  }).filter((f) => f.length >= 6);
}
/** ERE → JS RegExp (only the constructs triggerLines emits). */
export function ereToJs(ere) {
  const src = ere.replace(/\[\[:space:\]\]/g, '\\s').replace(/\[\^\[:alnum:\]_\.-\]/g, '[^A-Za-z0-9_.-]')
    .replace(/\[\^\[:alnum:\]_-\]/g, '[^A-Za-z0-9_-]').replace(/\[\[:space:\]=\]/g, '[\\s=]')
    .replace(/\[\[:alnum:\]\]/g, '[A-Za-z0-9]').replace(/\[\^\[:space:\]\]/g, '\\S');
  return new RegExp(src, 'i');
}
export function compileTriggers(policy, opts) { return triggerSpecs(policy, opts).map((t) => ({ ...t, re: ereToJs(t.ere) })); }
/** The text the fast path greps, rebuilt from a parsed hook input. */
export function triggerText({ tool, command, filePath }) {
  return normalizeForTriggers(`tool_name:${tool || ''} ${command || ''} ${filePath || ''}`);
}

// ── shell lexer/parser ──────────────────────────────────────────────────────
// Splits a command line into simple commands. $(…), backticks, <(…), bash -c strings
// and heredocs fed to a shell are parsed recursively (they execute). Heredocs fed to
// anything else are data; fed to an interpreter they are opaque when they hold a keyword.
// #988: the words that may stand before a brace that opens a group (`then {…}`, `! {…}`)
const GROUP_LEAD = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'time', 'coproc', 'noglob', 'nocorrect']);
export function parseCommand(src, depth = 0, opts = {}) {
  // opts.nocaseBin: the disk ignores letter case, so `GH` runs gh: program names are read in lower case
  if (depth > MAX_DEPTH) return { cmds: [], data: [], opaque: ['nesting too deep'] };
  const cmds = []; const data = []; const opaque = [];
  let cur = newCmd(''); let tok = null; let i = 0; const s = String(src ?? ''); let braceOpen = 0;
  const pendingDocs = [];
  const endTok = () => { if (tok != null) { cur.raw.push(tok); tok = null; } };
  // a word that follows `>` or `<<<` is that operator's target however it is written: bare, quoted or
  // a substitution. (Only a bare word was taken before: `bash <<< "…"` was read as an argument of bash,
  // and a quoted redirect target as an argument of the command.)
  const boundary = () => i >= s.length || /[\s;&|<>()]/.test(s[i]);
  const startTok = () => { if (!opts.legacyQuoted && tok == null && cur.redirNext) { cur.redirNext = false; cur.redirTarget = true; } };
  const settle = () => {
    if (opts.legacyQuoted || tok == null || !boundary()) return;
    if (cur.redirTarget) { cur.redirects.push(tok); if (cur.redirIn) cur.reads.push(tok); tok = null; cur.redirTarget = false; }
    else if (cur.herestringNext) { cur.herestrings.push(tok); tok = null; cur.herestringNext = false; }
  };
  // subshell parentheses are counted on the next real command (an empty command between `)` and `&&`
  // must not lose them), so a `cd` inside `( … )` stays scoped to it
  const endCmd = (sep) => {
    endTok();
    if (cur.raw.length || cur.redirects.length) { cur.sepBefore = cur.sepBefore ?? ''; cmds.push(cur); cur = newCmd(sep); return; }
    const next = newCmd(sep);
    next.opens += cur.opens; next.closes += cur.closes;
    if (!['(', ')'].includes(sep)) next.sepBefore = sep;
    cur = next;
  };
  const subCmds = [];                                 // already parsed (second-pass shape)
  const innerValues = [];                             // what a body parsed on its own gives its names (merged into varValues below)
  const sub = (inner) => { const p = parseCommand(inner, depth + 1, opts); subCmds.push(...p.cmds.map((c) => ({ ...c, fromSub: true }))); data.push(...p.data); opaque.push(...p.opaque); innerValues.push(p); };
  const balanced = (open, close, from) => {          // index just after the matching close
    let d = 1; let j = from;
    while (j < s.length && d > 0) {
      const ch = s[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === "'") { const k = s.indexOf("'", j + 1); j = k < 0 ? s.length : k + 1; continue; }
      if (ch === '"') { j = skipDq(s, j + 1); continue; }
      if (ch === open) d++; else if (ch === close) d--;
      j++;
    }
    return d === 0 ? j : -1;
  };
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\n') {
      endCmd(';'); i++;
      while (pendingDocs.length) {
        const doc = pendingDocs.shift();
        const lines = []; let found = false;
        while (i < s.length) {
          const nl = s.indexOf('\n', i); const line = s.slice(i, nl < 0 ? s.length : nl); i = nl < 0 ? s.length : nl + 1;
          if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.word) { found = true; break; }
          lines.push(line);
        }
        if (!found) opaque.push(`unterminated heredoc ${doc.word}`);
        doc.cmd.heredocs.push(lines.join('\n'));
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') { endTok(); i++; continue; }
    if (ch === '#' && tok == null) { const nl = s.indexOf('\n', i); data.push(s.slice(i + 1, nl < 0 ? s.length : nl)); i = nl < 0 ? s.length : nl; continue; }
    if (ch === '\\') { if (s[i + 1] === '\n') { i += 2; continue; } startTok(); tok = (tok ?? '') + (s[i + 1] ?? ''); i += 2; settle(); continue; }
    if (ch === "'") { startTok(); const k = s.indexOf("'", i + 1); if (k < 0) { opaque.push('unterminated quote'); tok = (tok ?? '') + s.slice(i + 1); i = s.length; continue; } tok = (tok ?? '') + s.slice(i + 1, k); i = k + 1; settle(); continue; }
    if (ch === '"') {
      startTok();
      let j = i + 1; let buf = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) { buf += s[j + 1]; j += 2; continue; }
        if (s[j] === '$' && s[j + 1] === '(') { const e = balanced('(', ')', j + 2); if (e < 0) { opaque.push('unbalanced $('); j = s.length; break; } sub(s.slice(j + 2, e - 1)); buf += s.slice(j, e); j = e; continue; }
        if (s[j] === '`') { const e = s.indexOf('`', j + 1); if (e < 0) { opaque.push('unbalanced `'); j = s.length; break; } sub(s.slice(j + 1, e)); buf += s.slice(j, e + 1); j = e + 1; continue; }
        buf += s[j]; j++;
      }
      if (j >= s.length) opaque.push('unterminated quote');
      tok = (tok ?? '') + buf; i = j + 1; settle(); continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && s[i + 1] === '(') {
      if (ch !== '$' && tok != null) { /* a>(…) is unusual; treat like a substitution */ }
      const e = balanced('(', ')', i + 2); if (e < 0) { opaque.push('unbalanced ('); i = s.length; continue; }
      if (ch === '$') startTok();
      sub(s.slice(i + 2, e - 1)); tok = (tok ?? '') + s.slice(i, e); i = e; if (ch === '$') settle(); continue;
    }
    if (ch === '$' && s[i + 1] === '{') { const e = balanced('{', '}', i + 2); if (e < 0) { opaque.push('unbalanced ${'); i = s.length; continue; } startTok(); tok = (tok ?? '') + s.slice(i, e); i = e; settle(); continue; }
    if (ch === '`') { const e = s.indexOf('`', i + 1); if (e < 0) { opaque.push('unbalanced `'); i = s.length; continue; } startTok(); sub(s.slice(i + 1, e)); tok = (tok ?? '') + s.slice(i, e + 1); i = e + 1; settle(); continue; }
    if (ch === ';' || ch === '&' || ch === '|') {
      const two = s.slice(i, i + 2);
      if (ch === '&' && s[i + 1] === '>') { endTok(); i += s[i + 2] === '>' ? 3 : 2; cur.redirNext = true; cur.redirIn = false; continue; }
      const sep = ['&&', '||', '|&', ';;'].includes(two) ? two : ch;
      endCmd(sep); i += sep.length; continue;
    }
    if (ch === '(' || ch === ')') { endCmd(ch); i++; continue; }
    // #988: zsh (the Bash tool's shell here) runs a group written without spaces (`{gh pr merge 3}`). A brace in
    // COMMAND position (no word yet, or only GROUP_LEAD words before it) opens or closes a group whatever follows it;
    // while a group is open, a `}` at a word's end closes it (the word keeps its other characters); anywhere else a
    // brace is part of a word (`{}`, `{a,b}`, `-I{}`). The old test (`/[\s;]|$/`, unanchored, always true) ended the
    // command at ANY word starting with a brace: the words after a placeholder were lost, the next word read as a program.
    const atCommand = tok == null && cur.raw.every((w) => GROUP_LEAD.has(w));
    if (ch === '{' && atCommand) { braceOpen += 1; endCmd(ch); i++; continue; }
    if (ch === '}' && (atCommand || (braceOpen > 0 && (i + 1 >= s.length || /[\s;&|()]/.test(s[i + 1]))))) { if (braceOpen > 0) braceOpen -= 1; endCmd(ch); i++; continue; }
    if (ch === '<' || ch === '>') {
      if (s.startsWith('<<<', i)) { endTok(); i += 3; cur.herestringNext = true; continue; }
      if (s.startsWith('<<', i)) {
        endTok(); i += 2; const strip = s[i] === '-'; if (strip) i++;
        while (s[i] === ' ' || s[i] === '\t') i++;
        const m = /^(['"]?)([A-Za-z0-9_.-]+)\1/.exec(s.slice(i));
        if (!m) { opaque.push('heredoc without a word'); continue; }
        pendingDocs.push({ word: m[2], strip, cmd: cur }); i += m[0].length; continue;
      }
      // fd numbers glued to the operator (2>, 1>>) belong to it, not to the command
      if (tok != null && /^\d+$/.test(tok)) tok = null; else endTok();
      i += s[i + 1] === '>' || s[i + 1] === '&' || (ch === '>' && s[i + 1] === '|') ? 2 : 1;   // >> >& >| (and <& <>)
      if (s[i - 1] === '&') { while (/\d|-/.test(s[i] ?? '')) i++; continue; }   // 2>&1
      cur.redirNext = true; cur.redirIn = ch === '<' && s[i - 1] !== '>'; continue;
    }
    if (tok == null && cur.redirNext) { cur.redirNext = false; cur.redirTarget = true; }
    tok = (tok ?? '') + ch; i++;
    if (cur.redirTarget && (i >= s.length || /[\s;&|<>()]/.test(s[i]))) { cur.redirects.push(tok); if (cur.redirIn) cur.reads.push(tok); tok = null; cur.redirTarget = false; }
    else if (cur.herestringNext && (i >= s.length || /[\s;&|<>()]/.test(s[i]))) { cur.herestrings.push(tok); tok = null; cur.herestringNext = false; }
  }
  endCmd('');
  if (pendingDocs.length) opaque.push(`unterminated heredoc ${pendingDocs[0].word}`);
  // second pass: words, heredoc bodies, shells with -c, indirect commands
  const out = [...subCmds];
  const vars = {};                                   // NAME=literal assigned in this command (no expansion inside)
  const varValues = {};                              // every value a name is given in the call (null = not a fixed text)
  const varTexts = {};                               // …and the text of each value that is not fixed (`Z=$(which x)`)
  const given = (name, value) => { const fixed = !/[$`]/.test(value); (varValues[name] ||= []).push(fixed ? value : null); if (!fixed) (varTexts[name] ||= []).push(value); };
  const givenIn = (p) => { for (const [n, vs] of Object.entries(p?.varValues || {})) (varValues[n] ||= []).push(...vs); for (const [n, ts] of Object.entries(p?.varTexts || {})) (varTexts[n] ||= []).push(...ts); };
  // the program a variable in program position stands for, when the call gives that name one fixed value (`PY=python3; $PY …`)
  const fixedProgram = (tok) => {
    const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(tok || '');
    const vals = v && varValues[v[1]];
    if (!vals?.length || vals.some((x) => x == null || x !== vals[0])) return null;
    const b = path.basename(vals[0]);
    return opts.nocaseBin ? b.toLowerCase() : b;
  };
  for (const iv of innerValues) givenIn(iv);
  // the folder each simple command runs in: literal `cd` targets so far (subshells scoped); unknown after
  // a cd the gate can't resolve — path- and repo-dependent rules then decide conservatively
  // `sure`: the folder change certainly applied before this command runs: every link from the cd to here is `&&`
  // (a failed cd then stops the command), and the cd itself was not the right side of `||`, part of a pipeline or
  // negated. A `;`, `||`, `|`, `&`, a condition, or a `popd` after it leaves the change unsure (#548, MC's review).
  let cd = { targets: [], unknown: false, sure: true };
  const cdStack = [];
  // #584: the branch changes before each command (`git switch`, `git checkout <branch>`, `git branch -u` …), also
  // those read inside a command string or a script body the call hands to a shell. They only ever add to what a push
  // through the current branch is judged by. A body handed to a shell starts with the switches that stand before that
  // shell command (`git switch main && bash -c "git push origin"`): `opts.switchesIn`.
  let sw = [...(opts.switchesIn || [])];
  const innerSwitches = (inner) => { for (const ic of inner) { const t = branchSwitch(ic); if (t) sw = [...sw, t]; } };
  // #584 PR 2: what runs before each git or gh command and may move a ref it sends or merges (`refMover`), in the
  // gate's own words; a binding read before the call is not a binding across these. A body handed to a shell starts
  // with the movers before that shell command, as with the switches (`opts.moversIn`).
  const movers = [...(opts.moversIn || [])];
  let moversBefore = [...movers];                       // the movers before the current command: its body does not list the shell itself
  const bodyOpts = () => ({ ...opts, switchesIn: sw, moversIn: moversBefore });
  for (const c of cmds) {
    for (let k = 0; k < (c.closes || 0); k++) if (cdStack.length) cd = cdStack.pop();
    if (c.sepBefore !== '&&' && cd.targets.length) cd = { ...cd, sure: false };
    for (let k = 0; k < (c.opens || 0); k++) cdStack.push({ targets: [...cd.targets], unknown: cd.unknown, sure: cd.sure });
    for (const t of c.raw) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(t);
      if (!m) break;
      if (!/[$`]/.test(m[2])) vars[m[1]] = m[2]; else delete vars[m[1]];
      given(m[1], m[2]);
    }
    const w = words(c.raw, opts);
    if (NAMING_BINS.has(w.bin)) for (const t of w.tokens.slice(1)) { const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(t); if (m) given(m[1], m[2]); }
    const cmd = { tokens: w.tokens, bin: w.bin, assignOnly: !w.bin, redirects: c.redirects, reads: c.reads, hereFiles: (c.herestrings || []).map(hereFile).filter(Boolean), sepBefore: c.sepBefore, fromSub: !!c.fromSub, dynamicBin: w.dynamic, text: c.raw.join(' '),
      cdTargets: [...cd.targets], cdUnknown: cd.unknown, ...(cd.targets.length && !cd.sure ? { cdUnsure: true } : {}) };
    const inline = inlineBodies(cmd.bin, cmd.tokens);
    if (inline.length) cmd.inlineBodies = inline;
    if (sw.length && (cmd.bin === 'git' || cmd.bin === 'gh')) cmd.switchesBefore = sw;
    const turn = branchSwitch(cmd);
    if (turn) sw = [...sw, turn];
    if (movers.length && (cmd.bin === 'git' || cmd.bin === 'gh')) cmd.priorMovers = [...new Set(movers)];
    moversBefore = [...movers];
    const mv = refMover(cmd);
    if (mv) movers.push(mv);
    out.push(cmd);
    if (cmd.bin === 'cd' || cmd.bin === 'pushd' || cmd.bin === 'chdir') {     // chdir: zsh's other name for cd (#551)
      const args = cmd.tokens.slice(1); let k = 0;
      while (k < args.length && /^-[LPe@n]+$/.test(args[k])) k++;
      if (args[k] === '--') k++;                     // `cd -- /x`: the folder is the word after it (#551)
      const pos = args.slice(k);
      let t = pos[0] ?? (cmd.bin === 'pushd' ? null : '~');
      const v = t != null && /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(t);
      if (v && vars[v[1]] != null) t = vars[v[1]];
      const sure = !['||', '|', '|&'].includes(c.sepBefore) && c.raw[0] !== '!';
      // an absolute target stands alone; a relative one also needs every change before it
      const fixedT = t != null && /^(\/|~(\/|$))/.test(t);
      if (cmd.bin === 'pushd' && args.slice(0, k).some((f) => f.includes('n'))) { /* pushd -n: onto the stack only, the folder stays */ }
      // unknown: `cd -`, an expansion, a stack rotation or swap (pushd +N, bare pushd), and extra words
      // (bash refuses `cd a b`, zsh reads it as a substitution: either way not the folder named)
      else if (t == null || t === '-' || /^[+-]\d+$/.test(t) || /[$`*?]/.test(t) || pos.length > 1) cd = { targets: cd.targets, unknown: true, sure: false };
      else cd = { targets: [...cd.targets, t], unknown: cd.unknown, sure: sure && (fixedT || cd.sure) };
    } else if (cmd.bin === 'popd') cd = { ...cd, sure: false };     // back to a folder the parser does not track
    if ((c.heredocs.length || c.herestrings.length) && !isShell(cmd.bin) && !isInterpreter(cmd.bin)) cmd.fedText = true;
    // a program word that is a variable with one fixed value (`PY=python3; $PY - <<EOF`) is also read by that value, and
    // its body stays data as well: this only adds (#612)
    const asBin = cmd.bin || (cmd.dynamicBin ? fixedProgram(w.tokens[0]) : null);
    if (!cmd.bin && asBin) cmd.asBin = asBin;
    const readBody = (body) => {
      if (isShell(asBin)) { const p = parseCommand(body, depth + 1, bodyOpts()); out.push(...p.cmds); data.push(...p.data); opaque.push(...p.opaque); innerSwitches(p.cmds); givenIn(p); }
      else if (isInterpreter(asBin)) out.push({ tokens: [], bin: null, interpretedBody: body, by: asBin, text: body });
      if (!isShell(cmd.bin) && !isInterpreter(cmd.bin)) data.push(body);
    };
    for (const body of c.heredocs) readBody(body);
    for (const h of c.herestrings) readBody(h);
    if (isShell(cmd.bin)) {
      const ci = cmd.tokens.findIndex((t) => /^-[a-z]*c[a-z]*$/.test(t));
      if (ci > 0 && cmd.tokens[ci + 1] != null) { const p = parseCommand(cmd.tokens[ci + 1], depth + 1, bodyOpts()); out.push(...p.cmds); data.push(...p.data); opaque.push(...p.opaque); cmd.inlinedC = true; innerSwitches(p.cmds); givenIn(p); }
      else if (cmd.tokens.length === 1 || (cmd.tokens[1] || '').startsWith('-')) cmd.readsStdin = c.sepBefore === '|' || c.sepBefore === '|&';
    }
  }
  // a substitution (`$(…)`, backticks) is parsed on its own, out of order with the list above: adds only,
  // a switch inside one counts for every git and gh command of the call, and a command inside one gets every switch
  const subSw = subCmds.map(branchSwitch).filter(Boolean);
  const all = [...sw, ...subSw];
  if (all.length) for (const c of out) {
    if (c.bin !== 'git' && c.bin !== 'gh') continue;
    const add = c.fromSub ? all : subSw;
    if (add.length) c.switchesBefore = [...(c.switchesBefore || []), ...add];
  }
  // the same for what may move a ref (PR 2): a mover inside a substitution counts for every git and gh command, and a
  // command inside one counts every mover of the call
  const inSub = [...new Set(subCmds.map(refMover).filter(Boolean))].map((m) => `${m} in a substitution`);
  if (inSub.length || movers.length) for (const c of out) {
    if (c.bin !== 'git' && c.bin !== 'gh') continue;
    const add = c.fromSub ? [...movers, ...inSub] : inSub;
    if (add.length) c.priorMovers = [...new Set([...(c.priorMovers || []), ...add])];
  }
  return { cmds: out, data, opaque, vars, varValues, varTexts };
}
// a here-string that is one file's content (`<<< "$(cat x.sh)"`, `<<< "$(< x.sh)"`): the file
const hereFile = (h) => (String(h).trim().replace(/^["']|["']$/g, '').match(/^\$\(\s*(?:cat\s+|<\s*)([^\s|;&$`()<>]+)\s*\)$/) || [])[1] || null;
function newCmd(sep) { return { raw: [], redirects: [], reads: [], heredocs: [], herestrings: [], sepBefore: sep, opens: sep === '(' ? 1 : 0, closes: sep === ')' ? 1 : 0 }; }
function skipDq(s, j) { while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1; return j + 1; }

/** Index of the first wrapped word when t[k…] is `[sh|bash|zsh] task.sh test N … -- <cmd>` or `[node] mesh-cli.mjs task test …`; else -1. */
function testWrapperEnd(t, k, opts = {}) {
  const base = (i) => { const b = path.basename(t[i] || ''); return opts.nocaseBin ? b.toLowerCase() : b; };
  let j = k;
  if (['sh', 'bash', 'zsh', 'node'].includes(progName(base(j)))) j++;
  if (base(j) === 'task.sh') j += 1;
  else if (base(j) === 'mesh-cli.mjs' && t[j + 1] === 'task') j += 2;
  else return -1;
  if (t[j] !== 'test') return -1;
  const d = t.indexOf('--', j);
  return d > 0 && d + 1 < t.length ? d + 1 : -1;
}

/** Strip assignments and wrappers; tokens[0] is then the program. */
function words(raw, opts = {}) {
  const t = [...raw]; let k = 0;
  for (;;) {
    while (k < t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[k])) k++;
    if (!opts.legacyShellKeywords && SHELL_KEYWORDS.has(t[k]) && k + 1 < t.length) { k++; continue; }
    // the ledger CLI's test stamp (task.sh test N -- <command…>, #400) runs the words after `--`:
    // read those, never the wrapper, so it can't carry a gated action past the classifier
    const after = testWrapperEnd(t, k, opts);
    if (after > 0) { k = after; continue; }
    // (where the disk ignores case, ENV and SUDO are env and sudo)
    const b = opts.nocaseBin ? path.basename(t[k] || '').toLowerCase() : path.basename(t[k] || '');
    if (!(opts.legacyWrappers ? OLD_WRAPPERS : WRAPPERS).has(b)) break;
    if (b === '-' && k + 1 >= t.length) break;
    k++;
    const vf = (opts.legacyWrappers ? OLD_VALUE_FLAGS : VALUE_FLAGS)[b] || [];
    while (k < t.length && t[k].startsWith('-') && t[k] !== '-') { k += vf.includes(t[k]) ? 2 : 1; }
    if ((b === 'timeout' || b === 'gtimeout' || b === 'repeat') && /^\d/.test(t[k] || '')) k++;
    if (b === 'env' || b === 'genv') while (k < t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[k])) k++;
  }
  const tokens = t.slice(k);
  const first = tokens[0];
  const dynamic = first != null && /[$`]/.test(first);
  const base = first == null || dynamic ? null : path.basename(first);
  return { tokens, bin: base && opts.nocaseBin ? base.toLowerCase() : base, dynamic };
}

/** Positional words after the program, skipping global option values (git -C x). */
export function positionals(cmd) {
  const vf = VALUE_FLAGS[cmd.bin] || [];
  const out = [];
  for (let k = 1; k < cmd.tokens.length; k++) {
    const t = cmd.tokens[k];
    if (vf.includes(t)) { k++; continue; }
    if (vf.some((f) => t.startsWith(f + '='))) continue;
    if (t.startsWith('-')) continue;
    out.push(t);
  }
  return out;
}
const flagSet = (cmd) => new Set(cmd.tokens.slice(1).filter((t) => t.startsWith('-')).map((t) => t.split('=')[0]));
/** A rule flag is present: long flags exactly, one-letter flags also inside a cluster (-rfv). */
function hasFlag(cmd, f) {
  if (/^-[A-Za-z]$/.test(f)) return cmd.tokens.slice(1).some((t) => /^-[A-Za-z]+$/.test(t) && t.includes(f[1]));
  return flagSet(cmd).has(f);
}

// ── classification ──────────────────────────────────────────────────────────
/**
 * classify({ tool, command, filePath, cwd }, policy, ctx) →
 *   { verdict: 'clear' } | { verdict: 'gate', cls, rule, why, requireDryRun, ttlMinutes, cmd? }
 * ctx (all optional, injected): { home, repoRoot(cwd), git(cwd, args) → string|null, boardRoot }
 */
export function classify(input, policy, ctx = {}) {
  // ctx.checks (the replay tool) overrides the policy's switches
  const mode = (n) => (CHECK_MODES.includes(ctx.checks?.[n]) ? ctx.checks[n] : checkMode(policy, n));
  const enforced = CHECKS.filter((n) => mode(n) === 'enforce');
  const observed = CHECKS.filter((n) => mode(n) === 'observe');
  let r = settleDryForm(classifyWith(input, policy, ctx, new Set(enforced)), input, policy, ctx, new Set(enforced));
  // #981 E2: an inline program that names a container program and a listed production container or stack
  if (r.verdict === 'clear') r = mentionGate(input, policy, ctx) || r;
  // engineStart reads every session an agent starts from its shell, and holds only the forms that weaken the
  // gate: a plain start is a reading in observe AND at enforce, so that pass runs while the check is not off
  const reading = observed.length || enforced.includes('engineStart');
  if (r.verdict !== 'clear' || !reading) return r;
  // observe: the verdict above stands; say which check would have held the call
  const all = classifyWith(input, policy, { ...ctx, readEveryStart: true }, new Set([...enforced, ...observed]));
  if (all.verdict === 'gate' && all.check) r.wouldHold = { check: all.check, cls: all.cls, label: all.label, why: all.why, ...(all.rule?.exceptMissionControl ? { exceptMissionControl: true } : {}) };
  return r;
}

/**
 * #571: a program whose fast-path line only routes (`nameIsWord`), in a call that names it and where the rules found
 * no run of it. Could the call run it all the same? → the reason, or null.
 *  Wherever the name stands:
 *  - a variable in program position whose fixed value is the program (`Z=bin/zulu; "$Z" init`, `export Z=zulu; $Z init`);
 *  - a substitution in program position that names it, or a variable given such a substitution (`$(echo zulu) init`,
 *    `Z=$(which zulu); $Z init`);
 *  - a shell fed its commands from a pipe (`echo "zulu init" | sh`), as for any gated word; an alias given the program.
 *  (eval, xargs, watch and the other runners with the program among their own words are read by the rule itself.)
 *  Only when the name is `hidden` (no command's words and no data show it: it stands in a variable's value), which is
 *  what the line held by itself while it decided:
 *  - a variable or a substitution in program position that is not a fixed other program;
 *  - a word that runs its text (eval, xargs, ssh, trap, su, npx …) spelled with a variable that is not fixed text free of
 *    the name, or fed text on its input; xargs or parallel fed their words from a pipe;
 *  - a variable whose fixed value is the program among the words of a program that is not a plain reader (`nice2 $Z init`).
 * A value read can only ADD a hold: a name the call gives no fixed value, or gives one another way, counts as unknown.
 */
function programHides(parsed, program, nocase, hidden) {
  const same = (w) => { const b = path.basename(String(w || '')); return nocase ? b.toLowerCase() === String(program).toLowerCase() : b === program; };
  const named = new RegExp(`(^|[^A-Za-z0-9_.-])${jsEsc(program)}([^A-Za-z0-9_-]|$)`, nocase ? 'i' : '');
  const names = (word) => [...String(word).matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
  // every text a word can stand for, or null when a part of it is not fixed (a substitution, a name with no fixed value)
  const readings = (word) => {
    if (/`|\$\(|\$\{[^}]*[^A-Za-z0-9_}]/.test(word)) return null;
    let outs = [''];
    for (const part of String(word).split(/(\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)/)) {
      const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(part);
      if (!v) { if (part.includes('$')) return null; outs = outs.map((o) => o + part); continue; }
      const vals = parsed.varValues?.[v[1]];
      if (!vals?.length || vals.includes(null)) return null;
      outs = outs.flatMap((o) => [...new Set(vals)].map((x) => o + x));
      if (outs.length > 64) return null;
    }
    return outs;
  };
  // (an unquoted value is split into words: its first word is then the program)
  const isProgram = (x) => same(x) || same(x.trim().split(/\s+/)[0]);
  const cut = (w) => String(w).slice(0, 40);
  const unseen = `${program} is named where no command shows it, and`;
  for (const c of parsed.cmds) {
    if (c.dynamicBin) {
      const w = c.tokens[0];
      const r = readings(w);
      if (r?.some(isProgram)) return `${program} is behind the variable in program position (${cut(w)})`;
      if (r) continue;
      // not a fixed text: the substitution itself names the program, or a name in it was given one that does
      if (named.test(w) || names(w).some((n) => (parsed.varTexts?.[n] || []).some((t) => named.test(t)))) return `a substitution that names ${program} stands in program position (${cut(w)})`;
      if (hidden) return `${unseen} a variable or substitution stands in program position (${cut(w)})`;
      continue;
    }
    if (c.readsStdin) return hidden ? `${unseen} ${c.bin} reads its commands from a pipe` : `${c.bin} reads its commands from a pipe in a call that names ${program}`;
    // an alias given the program (`alias z=zulu; z init`): the later word `z` is nothing the rules know
    if (c.bin === 'alias' && c.tokens.slice(1).some((w) => { const r = readings(w); return r?.some((x) => x.includes('=') && isProgram(x.slice(x.indexOf('=') + 1))); })) return `an alias is given ${program}`;
    if (!hidden) continue;
    const runsText = INDIRECT.has(c.bin) || COMMAND_STRING_BINS.has(c.bin) || RUNS_FIRST_WORD.has(c.bin);
    if (runsText && c.fedText) return `${unseen} ${c.bin} is fed text the gate cannot read`;      // `source /dev/stdin <<< "$X"`
    // xargs and parallel build their command from their input (`printf %s "$Z" | xargs -I{} {} init`)
    if ((c.bin === 'xargs' || c.bin === 'parallel') && (c.sepBefore === '|' || c.sepBefore === '|&')) return `${unseen} ${c.bin} builds its command from a pipe`;
    if (!c.bin || (TEXT_BINS.has(c.bin) && !runsText)) continue;
    for (const w of c.tokens.slice(1)) {
      if (!/[$`]/.test(w)) continue;
      const r = readings(w);
      if (runsText && (!r || r.some((x) => named.test(x)))) return `${unseen} ${c.bin} runs text the gate cannot read (${cut(w)})`;
      if (r?.some(same)) return `${unseen} a variable that holds the program is among the words of ${c.bin} (${cut(w)})`;
    }
  }
  return null;
}

/**
 * #598: the dry form a write form is asked to run first must itself be a call the rules let through. A script can
 * say its flagless run is not a dry run (a runner that still pays without `--live`; its preview is `--quote`):
 * `policy.dryForms` [{ scriptIn, flags }] names the script's own dry flags, added to the dry form. The dry form is then
 * read by the same rules; held by any of them = no dry form at all: the gate is filed for the owner as it stands,
 * and the hint never names a call that pays, sends or writes.
 */
export function dryFlagsFor(c, input, policy, ctx) {
  const out = [];
  for (const e of Array.isArray(policy?.dryForms) ? policy.dryForms : []) {
    if (typeof e?.scriptIn !== 'string' || !e.scriptIn || !Array.isArray(e.flags)) continue;   // one glob or one @list (lint says so)
    if (ruleMatch({ scriptIn: e.scriptIn }, c, { ...input, cwd: c.cwd || input.cwd }, policy, ctx)) out.push(...e.flags.filter((f) => typeof f === 'string' && f.startsWith('-')));
  }
  return [...new Set(out)];
}
function settleDryForm(r, input, policy, ctx, on) {
  if (r.verdict !== 'gate' || !r.dryTokens || !r.cmd || ctx.dryForm) return r;
  // the flag goes where the script reads options: before the first `--` after the script (after it, a parser takes
  // it for an argument and the script runs its paying form; a recorded run counts only with the flag in this place,
  // because the dry run is matched on the whole word list in order). A dry flag the call already carries counts as
  // present only there, too.
  const at = r.dryTokens.indexOf(scriptPath(r.cmd));
  const cut = r.dryTokens.indexOf('--', at < 0 ? 1 : at + 1);
  const opts = cut < 0 ? r.dryTokens : r.dryTokens.slice(0, cut);
  const add = dryFlagsFor(r.cmd, input, policy, ctx).filter((f) => !opts.includes(f));
  const tokens = cut < 0 ? [...r.dryTokens, ...add] : [...r.dryTokens.slice(0, cut), ...add, ...r.dryTokens.slice(cut)];
  const d = classifyWith({ tool: 'Bash', command: tokens.map(shellQuote).join(' '), cwd: r.cmd.cwd || input.cwd }, policy, { ...ctx, line: null, dryForm: true }, on);
  if (d.verdict !== 'clear') {
    const form = add.length ? `the call with ${add.join(' ')} and without its write flag` : 'the same call without its write flag';
    return { ...r, dryTokens: null, noDryForm: { cls: d.cls, label: d.label }, why: `${r.why} · no dry form: ${form} is held too (${d.label})` };
  }
  return add.length ? { ...r, dryTokens: tokens } : r;
}

function classifyWith(input, policy, ctx, on) {
  const tool = input.tool || 'Bash';
  // a Codex shell call: the folder it runs in was not told to the hook (#548); commandCwd reads only what the command names
  if (input.folderUnread && !ctx.baseUnread) ctx = { ...ctx, baseUnread: true };
  // the whole call, for what an earlier command of it sets (`export GIT_DIR=…; git push`)
  if (ctx.line == null) ctx = { ...ctx, line: String(Array.isArray(input.command) ? input.command.join(' ') : input.command ?? '') };
  const triggers = ctx.triggers || compileTriggers(policy, { boardRoot: ctx.boardRoot, home: ctx.home });
  // the shell greps the whole hook JSON, folder included; here the folder counts only for the lines about
  // the live checkout, so a folder that happens to be called "deploy" never reads as a gated word
  const text = triggerText(input); const flat = text.replace(/[\n\r\t]+/g, ' ');
  const cwdText = normalizeForTriggers(input.cwd || '');
  const withCwd = `${flat} ${cwdText}`;
  const matched = triggers.filter((t) => t.re.test(t.live ? withCwd : t.path ? `${t.flat ? flat : text} ${cwdText}` : t.flat ? flat : text));
  // with the MCP checks on, an MCP call is judged whether or not a line matched (the hook sends every one
  // that is not on its allow file)
  const mcp = tool !== 'Bash' && (on.has('mcpDefault') || on.has('desktop')) ? mcpParts(tool) : null;
  if (!matched.length && !mcp) return { verdict: 'clear', why: 'no trigger' };
  const hits = matched.filter((t) => !t.route);          // a route line sends the call to the rules and decides nothing by itself
  const classes = policy?.classes || [];
  const gate = (cls, rule, why, extra = {}) => ({
    verdict: 'gate', cls: cls.id, label: cls.label, rule, why,
    requireDryRun: !!(rule?.requireDryRun ?? cls.requireDryRun ?? policy?.defaults?.requireDryRun),
    ttlMinutes: Number(rule?.ttlMinutes ?? cls.ttlMinutes ?? policy?.defaults?.ttlMinutes ?? 120),
    approver: cls.approver || policy?.defaults?.approver || 'owner', ...(rule?.check ? { check: rule.check } : {}), ...extra,
  });
  // a rule that belongs to a check runs only when that check is on; a rule may leave Mission Control out
  // (the board says who is asking; with the board down nobody is left out)
  const active = (r) => (!r.check || on.has(r.check)) && !(r.exceptMissionControl && ctx.missionControl);
  const opaque = (why, extra) => gate(OPAQUE, null, why, extra);

  // non-shell tools: MCP names and file paths
  if (tool !== 'Bash') {
    for (const cls of classes) for (const r of cls.rules || []) {
      if (!active(r)) continue;
      if (r.pathGuard && input.filePath && WRITE_TOOLS.test(tool) && guardGlobs(r, policy).some((g) => rootedMatch(g, absPath(input.filePath, input.cwd, ctx), ctx, nocaseOf(ctx)))) return gate(cls, r, `${tool} ${input.filePath}`);
      if (r.tool && new RegExp(r.tool).test(tool)) return gate(cls, r, `tool ${tool}`);
      if (input.filePath && (r.pathAny || (r.pathWrite && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)))) {
        const globs = [...(r.pathAny || []).flatMap((p) => listOr(p, policy)), ...(r.pathWrite ? listOr(r.pathWrite, policy) : [])];
        if (globs.some((g) => rootedMatch(g, absPath(input.filePath, input.cwd, ctx), ctx))) return gate(cls, r, `${tool} ${input.filePath}`);
      }
    }
    if (mcp && on.has('mcpDefault')) {
      // a known tool whose server now comes from somewhere else is not the tool that was classified
      // (the source it was first seen under, or the one the policy pins for that server in mcpSources)
      const pinned = policy?.mcpSources?.[mcp.server] ?? ctx.mcpSeen?.[tool]?.source;
      const moved = pinned && input.mcpServer?.source && pinned !== input.mcpServer.source;
      if (moved) return gate(MCP_UNLISTED, null, `tool ${tool}: its server's source changed (${pinned} → ${input.mcpServer.source})`, { check: 'mcpDefault' });
      if (mcpIsRead(tool, policy)) return { verdict: 'clear', why: 'MCP tool on the read list', mcp: 'read' };
      return gate(MCP_UNLISTED, null, `tool ${tool} is not on the read list and no rule names it`, { check: 'mcpDefault' });
    }
    return { verdict: 'clear', why: 'tool not gated' };
  }

  let parsed;
  try { parsed = parseCommand(input.command, 0, { legacyShellKeywords: !!ctx.legacyParser, legacyQuoted: !!ctx.legacyParser, nocaseBin: nocaseOf(ctx).nocase && !ctx.legacyParser, legacyWrappers: !!ctx.legacyParser }); } catch (e) { return opaque(`unparseable: ${e.message}`); }
  const norm = normalizeForTriggers(input.command);
  const keyword = keywordHit(norm, policy);
  if (parsed.opaque.length && keyword) return opaque(parsed.opaque[0]);

  const runnable = parsed.cmds.filter((c) => !c.assignOnly || c.interpretedBody);
  // Which hit may decide a hold by itself (a body the rules cannot read, text no command explains)?
  //  - a line of a check that is not on: never. It routed the call here; the check's reading is made in its own pass.
  //  - a guarded path's line: only when the text has folder and name side by side, or the call runs in the
  //    guarded place (its folder, or a `cd` in the call). A bare `settings.json` in another repo is somebody else's file.
  const folders = [...new Set([input.cwd, ...parsed.cmds.map((c) => commandCwd(c, input.cwd, ctx).cwd)].filter(Boolean))];
  const inPlace = (pi) => {
    const single = !pi.glob.replace(/^<repo>\/|^<live>\/|^~\//, '').includes('*');
    const place = single ? (pi.glob.includes('/') ? pi.glob.slice(0, pi.glob.lastIndexOf('/')) : null) : pi.glob;
    return !!place && folders.some((f) => rootedMatch(place, f, ctx));
  };
  const decides = (h, body) => {
    if (h.check && !on.has(h.check)) return false;
    if (h.route) return false;                       // it only routed the call here; the rules above read the command
    if (!h.re.test(body)) return false;
    if (!h.path) return true;
    return h.path.some((pi) => (pi.old.length >= 6 && body.toLowerCase().includes(normalizeForTriggers(pi.old).toLowerCase())) || inPlace(pi));
  };
  const decider = (body) => hits.filter((h) => decides(h, body)).sort((a, b) => (a.check ? 1 : 0) - (b.check ? 1 : 0))[0];
  const viaCheck = (h) => (h?.check ? { check: h.check } : {});
  // an interpreter's program run from inside a guarded folder: the rules cannot read what it opens there
  const guardedFolders = classes.flatMap((cls) => (cls.rules || []).filter((r) => active(r)).flatMap((r) => [...(r.pathAny || []), ...(r.pathWrite ? [r.pathWrite] : []), ...[].concat(r.pathGuard || [])]
    .flatMap((x) => listOr(x, policy)).filter((g) => String(g).endsWith('/**')).map((g) => ({ g, check: r.check }))));
  const insideGuarded = (c) => { const f = commandCwd(c, input.cwd, ctx).cwd; return guardedFolders.find((x) => rootedMatch(x.g, f, ctx)); };
  for (const c of runnable) {
    if (c.interpretedBody != null) {
      const body = normalizeForTriggers(c.interpretedBody);
      if (keywordHit(body, policy)) return opaque(`${c.by} program from a heredoc mentions a gated action`);
      const d = decider(body);
      if (d) return opaque(`${c.by} program from a heredoc mentions a gated action`, viaCheck(d));
      const g = insideGuarded(c);
      if (g) return opaque(`${c.by} program from a heredoc runs inside a guarded folder`, g.check ? { check: g.check } : {});
      continue;
    }
    if (c.dynamicBin && keyword) return opaque(`variable or expansion in command position: ${c.tokens[0]}`);
    if (INDIRECT.has(c.bin) && keyword) return opaque(`${c.bin} runs a command the gate cannot read`);
    if (c.bin === 'find' && keyword && c.tokens.some((t) => ['-exec', '-execdir', '-ok', '-okdir'].includes(t))) return opaque('find -exec runs a command the gate cannot read');
    if (c.readsStdin && keyword) return opaque(`${c.bin} reads commands from a pipe`);
  }
  const rctx = { ...ctx, vars: parsed.vars || {} };
  // a redirect with no program in front of it (`exec > file`, `> file`) still writes the file
  for (const c of parsed.cmds) {
    if (c.bin || c.interpretedBody != null || !(c.redirects || []).length) continue;
    const where = commandCwd(c, input.cwd, ctx);
    for (const cls of classes) for (const r of cls.rules || []) {
      if (!r.pathGuard || !active(r)) continue;
      const hit = guardedWrite(r, { ...c, bin: 'a redirect', tokens: ['>'] }, { ...input, cwd: where.cwd, cwdUnknown: where.unknown, cwdUnread: !!where.unread }, policy, rctx);
      if (hit) return gate(cls, r, `a redirect writes ${hit}`, { cmd: c });
    }
  }
  // a script handed to an interpreter or a shell on its input (`bash < install.sh`, `cat x.mjs | node - --commit`)
  // is a run of that script: the script rules read it as `bash install.sh` / `node x.mjs --commit` (#532)
  const fromInput = parsed.cmds.flatMap((c, k) => stdinScriptRuns(c, parsed.cmds[k - 1]));
  // a ruled program that is itself a script, handed to an interpreter or a shell by its file (`node /opt/homebrew/bin/vercel
  // deploy --prod`, `bash bin/zulu init`, `bash < bin/zulu`) is also read as that program, by the `bin` rules (#612, adds holds)
  const byFile = programsByFile([...runnable, ...fromInput, ...parsed.cmds.filter((c) => !c.bin && c.asBin)], classes, nocaseOf(ctx).nocase);
  for (const c of [...runnable, ...fromInput, ...byFile]) {
    if (!c.bin) continue;
    // judge each command in the folder it actually runs in: `cd X && …`, `git -C X …`
    const where = commandCwd(c, input.cwd, ctx);
    c.cwd = where.cwd;
    if (where.unread) c.folderUnread = true;           // the board then reads no repository for it (row, binding, program go)
    // a folder change that may not have applied (#551): the board reads no repository for it either, and the row names every folder
    if (where.alts) c.folderUnsure = [...new Set([where.cwd, ...where.alts.map((a) => a.cwd)])];
    if (where.repo) c.repoCwd = where.repo;            // git told its repository: remotes and branches are read there
    const cin = { ...input, cwd: where.cwd, ...(where.repo ? { repoCwd: where.repo } : {}), cwdUnknown: where.unknown, cwdUnread: !!where.unread, baseCwd: input.cwd };
    for (const cls of classes) for (const r of cls.rules || []) {
      if (!active(r)) continue;
      let m = ruleMatch(r, c, cin, policy, rctx);
      // …and in each folder the command may run in instead: held when any of them holds it
      for (const alt of m ? [] : where.alts || []) {
        const { repoCwd: _r, ...rest } = cin;
        const am = ruleMatch(r, c, { ...rest, cwd: alt.cwd, ...(alt.repo ? { repoCwd: alt.repo } : {}) }, policy, rctx);
        const aw = am && typeof am === 'object' ? am.why : am;
        if (aw) { m = { ...(typeof am === 'object' ? am : {}), why: `${aw} (if a folder change in the call did not apply, it runs in ${alt.cwd})` }; break; }
      }
      const why = m && typeof m === 'object' ? m.why : m;
      if (why) return gate(cls, r, why, { cmd: c, dryTokens: cls.requireDryRun || r.requireDryRun ? dryTokens(c, r) : null, ...(m && typeof m === 'object' ? { target: m } : {}) });
    }
  }
  // 1.3 checks, after the rules so a call a rule already holds keeps its class
  if (on.has('inlineBodies')) {
    for (const c of runnable) for (const body of c.inlineBodies || []) {
      const nb = normalizeForTriggers(body);
      if (keywordHit(nb, policy) || decider(nb)) return opaque(`${c.bin} program passed on the command line mentions a gated action`, { check: 'inlineBodies', cmd: c });
      if (insideGuarded(c)) return opaque(`${c.bin} program passed on the command line runs inside a guarded folder`, { check: 'inlineBodies', cmd: c });
    }
  }
  // engineStart: its fast-path lines only route, so text that merely lines up is never held. But when one of them
  // matched and a command of the call has a variable or a substitution where its program should be, the program may
  // be the engine (`B=claude; $B -p x --bare`, `$(which claude) -p x --bare`): unreadable for this check, and held.
  if (on.has('engineStart') && matched.some((t) => t.route && t.check === 'engineStart')) {
    const hidden = parsed.cmds.find((c) => c.dynamicBin);          // (a command that is only a variable is not among the runnable ones)
    if (hidden) return opaque(`a session start may be behind the variable or substitution in program position (${String(hidden.tokens[0]).slice(0, 40)})`, { check: 'engineStart', cmd: hidden });
    // …and the same when a shell takes its commands from a pipe (`echo "claude -p x --bare" | sh`): the line it runs is text here
    const piped = parsed.cmds.find((c) => c.readsStdin);
    if (piped) return opaque(`${piped.bin} reads its commands from a pipe in a call that names a session start`, { check: 'engineStart', cmd: piped });
  }
  if (on.has('renamedBins')) {
    const why = renamedProgram(runnable, policy, nocaseOf(ctx).nocase);
    if (why) return opaque(why.text, { check: 'renamedBins', cmd: why.cmd });
  }
  // runners (1.3): a program no rule names, with a gated call among its words (`npx vercel --prod`,
  // `docker exec c gh pr merge 3`, `nix-shell --run "git push origin main"`). No list of runners: every
  // suffix that starts with a ruled program, an interpreter or a script is read as a command, and every
  // word that holds a whole command line is read as one.
  // #571: for a program whose name only routes (`nameIsWord`), the same reading is made whatever the check's switch,
  // by that program's rules alone and for the words that are known to run what follows them: `eval "zulu init"`,
  // `xargs zulu init`, `watch zulu init`, `echo init | xargs zulu` were clear while the same forms of a push are held
  // (a gated word beside eval or xargs is unreadable). `all` = the check itself is on.
  const lowBin = (b) => (nocaseOf(ctx).nocase ? String(b).toLowerCase() : b);
  const wordBins = matched.some((t) => t.program) ? new Set(classes.flatMap((cl) => (cl.rules || []).filter((r) => r.nameIsWord && r.bin && active(r)).map((r) => lowBin(r.bin)))) : new Set();
  if (on.has('runners') || wordBins.size) {
    const all = on.has('runners');
    const low = lowBin;
    // (#981: the production-container rules judge the container and the verb, not what the words run, so they do not
    // make docker a "ruled" program here: `docker exec c gh pr merge 3` is still read for the call inside, any container)
    const ruledBins = new Set(classes.flatMap((cl) => (cl.rules || []).filter((r) => !CONTAINER_RULE_WHENS.has(r.when)).map((r) => r.bin).filter(Boolean).map(low)));
    for (const c of runnable) {
      // (launchctl submit … -- <command> is the one ruled program that runs its words, later)
      const submit = c.bin === 'launchctl' && c.tokens[1] === 'submit' && c.tokens.includes('--');
      // the words that run what follows them (eval, xargs, watch, ssh <host>, parallel) are read like any runner, and so
      // is what find runs on what it finds; `.` and `source` name a script (read as a script run once the installer PR, #507, is in)
      const indirect = INDIRECT.has(c.bin) && c.bin !== '.' && c.bin !== 'source';
      const finds = c.bin === 'find' && c.tokens.some((t) => FIND_EXEC.has(t));
      // only the names literally on the two lists skip this reading: a versioned or further name (python3.13, tcsh)
      // keeps the unknown program's reading it had before #612, so that fix only adds holds
      if (!c.bin || onTheLists(c.bin)) continue;
      // (a ruled program that takes a command line as one word, such as tmux since the pane rules, is still read: its rule is about panes, not about what the line runs)
      if (!indirect && !finds && ((ruledBins.has(c.bin) && !submit && !COMMAND_STRING_BINS.has(c.bin)) || PLAIN_BINS.has(c.bin) || READERS.has(c.bin) || INDIRECT.has(c.bin))) continue;
      if (!all && !(indirect || finds || RUNS_FIRST_WORD.has(c.bin) || COMMAND_STRING_BINS.has(c.bin))) continue;
      const where = commandCwd(c, input.cwd, ctx);
      const cin = { ...input, cwd: where.cwd, cwdUnknown: where.unknown, cwdUnread: !!where.unread, baseCwd: input.cwd };
      for (let k = submit ? c.tokens.indexOf('--') + 1 : 1; k < c.tokens.length; k++) {
        const tok = c.tokens[k];
        // `xargs echo vercel`, `watch grep vercel log`: the runner's FIRST word is a text program, so that is what it runs
        // and the rest is its arguments. Only there: further on, the word may be a flag's value (`npx -p echo vercel --prod`)
        // or a name the runner takes (`docker exec echo vercel --prod`, a container called echo), and the reading goes on.
        if (!finds && k === 1 && TEXT_BINS.has(tok) && RUNS_FIRST_WORD.has(c.bin)) break;
        if (/\s/.test(tok.trim())) {                    // a whole command line handed over as one word:
          // only where a command string is expected (after -c / --run / --command …, or a program that takes
          // one), never an ordinary quoted argument such as a comment's text
          if (!(COMMAND_FLAGS.has(c.tokens[k - 1]) || COMMAND_STRING_BINS.has(c.bin))) continue;
          const inner = classifyWith({ ...input, command: tok, cwd: where.cwd }, policy, ctx, new Set([...on].filter((n) => n !== 'runners')));
          if (inner.verdict === 'gate' && (all || (inner.rule?.bin && wordBins.has(low(inner.rule.bin))))) return { ...inner, why: `${c.bin} runs: ${inner.why}`, ...(all ? { check: 'runners' } : {}), cmd: c, dryTokens: null };
          continue;
        }
        const b = low(path.basename(tok));
        if (tok.startsWith('-') || !(ruledBins.has(b) || isInterpreter(b) || isShell(b) || SCRIPT_EXT.test(tok))) continue;
        if (!all && !wordBins.has(b)) continue;
        if (PACKAGE_VERBS.has(c.tokens[k - 1])) continue;   // `npm install vercel` names a package, it does not run it
        // find: only the word right after -exec / -execdir / -ok / -okdir starts a command, and it ends at `;` or `+`
        if (finds && !FIND_EXEC.has(c.tokens[k - 1])) continue;
        const stop = finds ? c.tokens.findIndex((t, j) => j > k && (t === ';' || t === '\\;' || t === '+')) : -1;
        const pseudo = { ...c, tokens: c.tokens.slice(k, stop > 0 ? stop : undefined), bin: b };
        for (const cls of classes) for (const r of cls.rules || []) {
          if (!active(r) || (!all && !(r.bin && wordBins.has(low(r.bin))))) continue;
          const m = ruleMatch(r, pseudo, cin, policy, rctx);
          const why = m && typeof m === 'object' ? m.why : m;
          if (why) return gate(cls, r, `${c.bin} runs: ${why}`, { ...(all ? { check: 'runners' } : {}), cmd: c, dryTokens: cls.requireDryRun || r.requireDryRun ? dryTokens(c, r) : null });
        }
      }
    }
  }
  // invariant: every trigger hit must be explained by recognised commands or data
  const explained = [
    `tool_name:${tool}`,
    ...runnable.filter((c) => c.bin || c.dynamicBin).map((c) => normalizeForTriggers(c.tokens.join(' ') + ' ' + c.redirects.join(' '))),
    ...parsed.data.map(normalizeForTriggers),
  ].join('\n');
  // (a path line that matched only the call's folder is the same: the rules read each command against that folder)
  // (a guarded path's line counts only as `decides` says: side by side in the text, or the call runs in the guarded place)
  const unexplained = hits.filter((h) => !h.live && decides(h, h.flat ? flat : text) && !h.re.test(explained));   // a live line only routes the call here; its rules were asked above
  // the fast path reads the whole line, so words from separate commands can line up into a trigger
  // ("gh pr view 5 && git merge x" reads as gh…pr…merge, #438). Every word came from a recognised
  // command and no single command matched a rule above, so nothing gated runs. Anything else stays opaque.
  const oneLine = explained.replace(/\n/g, ' ');
  // a program whose name is also a word (#571): its line only routed the call here, so the name in a note, a title or
  // a variable's value holds nothing. Kept from the time the line decided: the name where no command or data shows
  // it, in a call with a place where a value becomes the program.
  for (const t of matched) {
    if (!t.route || !t.program) continue;
    const where = programHides(parsed, t.program, nocaseOf(ctx).nocase, !t.re.test(oneLine));
    if (where) return opaque(where);
  }
  const unattributed = unexplained.filter((h) => !h.re.test(oneLine));
  if (unattributed.length) { const u = unattributed.sort((a, b) => (a.check ? 1 : 0) - (b.check ? 1 : 0))[0]; return opaque(`a gated pattern the parser could not attribute (${u.ere.slice(0, 60)})`, viaCheck(u)); }
  if (unexplained.length) return { verdict: 'clear', why: `words from separate commands lined up into a trigger; no single command matched (${unexplained[0].ere.slice(0, 40)})`, scripts: runnable.filter((c) => isScript(c)).map((c) => c) };
  return { verdict: 'clear', why: 'recognised, not gated', scripts: runnable.filter((c) => isScript(c)).map((c) => c) };
}

/**
 * A program the rules do not know, or one run by path, whose first words are a gated action: `./mygh pr
 * merge 5`, `mygit push origin main`, `wrangler deploy`. The match is on the leading words only, so
 * `git commit -m "push the fix"` and `kubectl -n deploy get pods` are left alone.
 */
function renamedProgram(cmds, policy, nocase = false) {
  const prefixes = gatedPrefixes(policy);
  const low = (b) => (nocase ? String(b).toLowerCase() : b);      // a rule's program name is read the way the call's was
  const ruled = new Set((policy?.classes || []).flatMap((c) => (c.rules || []).map((r) => r.bin).filter(Boolean).map(low)));
  const globals = new Set([...VALUE_FLAGS.git, ...VALUE_FLAGS.gh]);
  for (const c of cmds) {
    if (!c.bin || onTheLists(c.bin) || INDIRECT.has(c.bin)) continue;    // a versioned name keeps this reading (#612)
    // a path into a usual PATH folder runs the same file the bare name would: judged like the bare name
    const byPath = c.tokens[0].includes('/') && !USUAL_BIN_DIR.test(c.tokens[0]);
    if ((PLAIN_BINS.has(c.bin) || READERS.has(c.bin)) && !byPath) continue;
    if (ruled.has(c.bin) && !byPath) continue;
    // leading words: what follows the program, past git/gh-style global options and their values
    let k = 1;
    while (k < c.tokens.length && globals.has(c.tokens[k])) k += 2;
    // a known program run by path (/usr/bin/git push …) was judged by its own rules above: only another program's words count
    const own = new Set(prefixes.filter((x) => low(x.bin) === c.bin).map((x) => x.words.join(' ')));
    const p = prefixes.find((x) => !own.has(x.words.join(' ')) && x.words.every((w, j) => c.tokens[k + j] === w));
    if (p) return { cmd: c, text: `${c.tokens[0]} is ${byPath ? 'run by path' : 'not a program the gate knows'} and its first words are a gated action (${p.words.join(' ')})` };
  }
  return null;
}

/**
 * The folder a simple command runs in: the hook's cwd, then each literal `cd`, then `git -C`, then the repository
 * git is told to use (`--git-dir`, `GIT_DIR`). `alts` (#551): when a folder change may not have applied to the
 * command (c.cdUnsure), the other folders it may run in, one per change it may have stopped before; the rules
 * read the command in each of them.
 */
export function commandCwd(c, base, ctx = {}) {
  const fixed = (t) => /^(\/|~(\/|$))/.test(String(t));
  const targets = c.cdTargets || [];
  const after = (n) => {
    let cwd = base || '/';
    // ctx.baseUnread (#548): the call's own folder was never told to the hook (a Codex shell call). Only a folder the
    // command names from the root (`cd /x`, `cd ~/x`, `git -C /x`) is known then; a relative one hangs off the unknown.
    let anchored = !ctx.baseUnread;
    // a cd anchors only when it certainly applied to this command (c.cdUnsure: a `;`, `||`, `|`, `&` or popd since)
    for (const t of targets.slice(0, n)) { cwd = absPath(t, cwd, ctx); if (fixed(t) && !c.cdUnsure) anchored = true; }
    if (c.bin === 'git') {
      const toks = c.tokens;
      for (let k = 1; k < toks.length; k++) {
        if (toks[k] === '-C' && toks[k + 1] != null) {
          if (/[$`*?]/.test(toks[k + 1])) return { cwd, unknown: true };
          if (fixed(toks[k + 1])) anchored = true;
          cwd = absPath(toks[k + 1], cwd, ctx); k++;
        } else if (!toks[k].startsWith('-')) break;      // global options end at the subcommand
      }
      // git told its repository (#551): its remotes, branches and HEAD are that repository's (`repo`), while its work
      // tree stays the folder the shell stands in (`cwd`, what the live-checkout rules read). Set on the command, or
      // exported earlier in the call (ctx.line). It never anchors an unread folder.
      const gd = flagValues(c.tokens, '--git-dir')[0] ?? envValue('GIT_DIR', `${c.text || ''} ${ctx.line || ''}`, ctx);
      if (gd != null) {
        if (!gd || /[$`*?]/.test(gd)) return { cwd, unknown: true };
        return { cwd, repo: absPath(gd, cwd, ctx), unknown: !!c.cdUnknown || !anchored, ...(anchored ? {} : { unread: true }) };
      }
    }
    return { cwd, unknown: !!c.cdUnknown || !anchored, ...(anchored ? {} : { unread: true }) };
  };
  const main = after(targets.length);
  if (c.cdUnsure && !ctx.baseUnread && !main.unknown) {
    const seen = new Set([`${main.cwd}\0${main.repo || ''}`]);
    const alts = Array.from({ length: targets.length }, (_, n) => after(n)).filter((w) => !w.unknown && !seen.has(`${w.cwd}\0${w.repo || ''}`) && seen.add(`${w.cwd}\0${w.repo || ''}`));
    if (alts.length) main.alts = alts;
  }
  return main;
}

function keywordHit(norm, policy) {
  return [...DEFAULT_KEYWORDS, ...(policy?.keywords || [])].some((k) => new RegExp(`(^|[^A-Za-z0-9_.-])${String(k).split(/\s+/).map(jsEsc).join('\\s+')}([^A-Za-z0-9_-]|$)`, 'i').test(norm))
    || /(^|[^A-Za-z0-9_-])--(commit|apply|execute|write|confirm|activate|live|send|go)([^A-Za-z0-9_-]|$)/.test(norm);
}
const jsEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const listOr = (p, policy) => (String(p).startsWith('@') ? policy?.lists?.[String(p).slice(1)] || [] : [p]);

// a script handed to an interpreter or a shell, or read into the calling shell with `.` / `source`: either way the script runs
const runsAScript = (bin) => isInterpreter(bin) || isShell(bin) || bin === '.' || bin === 'source';
// Flags of the interpreters and shells whose next word is the flag's value, not the script (#530):
// `node --import ./pre.mjs scripts/x.mjs`, `bash --rcfile ./rc.sh x.sh`. The list only picks which word is
// called "the script"; a rule that names a script is tried on every script-looking word (scriptWords).
const NODE_VALUE_FLAGS = ['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists',
  '--cpu-prof-dir', '--heap-prof-dir', '--diagnostic-dir', '--report-dir', '--report-directory', '--snapshot-blob', '--build-snapshot-config',
  '--experimental-config-file', '--openssl-config', '--icu-data-dir', '--redirect-warnings', '--watch-path', '-C', '--conditions',
  '--preload', '--tsconfig', '--project', '-P', '--config', '--cwd'];
const SHELL_VALUE_FLAGS = ['--rcfile', '--init-file', '-O', '+O', '-o', '+o'];
const SCRIPT_VALUE_FLAGS = { python: ['-W', '-X', '-Q'], python3: ['-W', '-X'], ruby: ['-I', '-r', '-C', '-E', '-K', '-F', '-T'], perl: ['-I', '-M', '-m', '-C'], php: ['-c', '-d', '-z', '-F'] };
const scriptValueFlag = (bin, t) => bin !== '.' && bin !== 'source' && (isShell(bin) ? SHELL_VALUE_FLAGS : SCRIPT_VALUE_FLAGS[progName(bin)] || NODE_VALUE_FLAGS).includes(t);
const scriptLike = (p) => SCRIPT_EXT.test(p) || p.includes('/');
/** Every word of an interpreter or shell call that looks like a script, with whether it sits where a flag's value sits. */
function scriptCands(c) {
  const out = [];
  for (let k = 1; k < c.tokens.length; k++) {
    const t = c.tokens[k];
    if (t.startsWith('-') || !scriptLike(t)) continue;
    out.push({ word: t, value: scriptValueFlag(c.bin, c.tokens[k - 1]) });
  }
  return out;
}
/** The script-looking words of an interpreter or shell call, in order (a flag's value included). */
export function scriptWords(c) {
  if (!c?.bin || !runsAScript(c.bin)) return [];
  return scriptCands(c).map((x) => x.word);
}
export function isScript(c) {
  if (!c.bin) return false;
  if (runsAScript(c.bin)) return scriptCands(c).length > 0;
  if (c.bin === 'npx' || c.bin === 'uv' || c.bin === 'pnpm' || c.bin === 'npm') return c.tokens.length > 1;
  return c.tokens[0].includes('/') || SCRIPT_EXT.test(c.tokens[0]);
}
/** The script a command runs (its path token), for dry-run bookkeeping. */
export function scriptPath(c) {
  if (runsAScript(c.bin)) { const cs = scriptCands(c); return (cs.find((x) => !x.value) || cs[0])?.word || null; }
  return c.tokens[0];
}

// usage/help never changes anything: `gh pr merge --help` is not a merge (bin rules only — never scripts)
const HELP_BINS = new Set(['gh', 'git', 'vercel', 'launchctl', 'shopify', 'crontab']);
const HELP_FLAGS = new Set(['--help', '-h', '--version', 'help']);

/**
 * gh takes a subcommand's flags anywhere ("gh --subject x pr merge 5", "gh pr --subject x merge 5"), and
 * the gate can't know every flag's value, so a value can read as a positional (#438). The rule's words
 * must appear in order; before and between them only flags and a word right after a flag (it may be that
 * flag's value) are skipped. Any other word stops the match: "gh pr view merge" and "gh pr list --search
 * merge" are not merges, and gh itself refuses "gh pr x merge".
 */
export function ghWordsMatch(tokens, words) {
  const walk = (from, k) => {
    if (k === words.length) return true;
    for (let j = from; j < tokens.length; j++) {
      if (tokens[j].startsWith('-')) continue;
      if (tokens[j] === words[k] && walk(j + 1, k + 1)) return true;
      if (!tokens[j - 1].startsWith('-')) return false;
    }
    return false;
  };
  return walk(1, 0);
}

/**
 * The runs of a script that reaches an interpreter or a shell on its input, each written as the plain form
 * (`<program> [its own options] <file> [the script's words]`), for the rules on a script to read. The input is the
 * program only when the call names no script itself: no word at all (`bash < x.sh`, `node --input-type=module < x.mjs`),
 * or the words follow `-s`, `-` or `--` (`bash -s -- --yes < install.sh`, `node - --commit < x.mjs`). With a script on
 * the line (`node x.mjs < data.json`) or a program in a word (`bash -c …`, `node -e …`) the input is data.
 * The file comes from an input redirect, from `cat <files>` piped in, or from a here-string that is one file's content.
 */
function stdinScriptRuns(c, prev) {
  if (!c?.bin || c.viaStdin || !(isInterpreter(c.bin) || isShell(c.bin))) return [];
  const piped = (c.sepBefore === '|' || c.sepBefore === '|&') && prev?.bin === 'cat' ? prev.tokens.slice(1).filter((t) => !t.startsWith('-')) : [];
  const files = [...(c.reads || []), ...(c.hereFiles || []), ...piped].filter((t) => t && !/[$`*?]/.test(t) && !t.startsWith('/dev/'));
  if (!files.length) return [];
  const rest = c.tokens.slice(1);
  const lead = []; let args = null;
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (t === '--' || t === '-' || (isShell(c.bin) && /^-[a-zA-Z]*s[a-zA-Z]*$/.test(t))) { if (t !== '--' && t !== '-') lead.push(t); args = rest.slice(k + 1).filter((x, j) => !(j === 0 && x === '--')); break; }
    if (!t.startsWith('-') && !t.startsWith('+')) {
      if (scriptValueFlag(c.bin, rest[k - 1])) { lead.push(t); continue; }       // a flag's value (`-r ./pre.cjs`), not a script of its own
      return [];                                                                 // a word of its own: the call names its program, the input is data
    }
    if (/^-[a-zA-Z]*[cep]$/.test(t) || ['--eval', '--print', '--command'].includes(t)) return [];   // a program in a word
    lead.push(t);
  }
  return files.map((file) => ({ ...c, tokens: [c.tokens[0], ...lead, file.includes('/') ? file : `./${file}`, ...(args || [])], reads: [], redirects: (c.redirects || []).filter((t) => t !== file), viaStdin: file }));
}

/**
 * The commands an interpreter or shell call also is when one of its script words names a ruled program (#612):
 * `bash [flags] <path>/zulu init` → `zulu init`, with the words after the script. Read by the `bin` rules only.
 */
/** The first word an interpreter or shell takes as its script, past its flags (`bash -x zulu init`, `bash -- zulu`: a shell
 * looks a name without a slash up on PATH too). None after a command string, python's `-m`, or code on the command line. */
function firstOperand(c) {
  if (inlineBodies(c.bin, c.tokens).length) return null;
  for (let k = 1; k < c.tokens.length; k++) {
    const t = c.tokens[k];
    if (t === '--') return c.tokens[k + 1] ?? null;
    if (!/^[-+]./.test(t)) return t;
    if (isShell(c.bin) && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t)) return null;
    if (t === '-m' || t === '-') return null;
    if (scriptValueFlag(c.bin, t)) k++;
  }
  return null;
}
function programsByFile(cmds, classes, nocase) {
  const low = (b) => (nocase ? String(b).toLowerCase() : String(b));
  const ruled = new Set(classes.flatMap((cl) => (cl.rules || []).map((r) => r.bin).filter(Boolean).map(low)));
  const out = [];
  for (const c0 of cmds) {
    // a variable in program position with one fixed value is read by it (`I=sh; $I ./bin/zulu init`)
    const c = c0?.bin ? c0 : c0?.asBin ? { ...c0, bin: c0.asBin } : c0;
    if (!c?.bin || c.byFile || !runsAScript(c.bin)) continue;
    for (const w of new Set([...scriptWords(c), firstOperand(c)].filter(Boolean))) {
      const name = low(path.basename(w));
      const k = c.tokens.indexOf(w);
      // (no exemption for a shell's syntax check, `bash -n bin/zulu`: a flag's value and `-n +n` defeated every reading of
      // it, MC's fourth read; a held syntax check is the cheaper error)
      if (!ruled.has(name) || k < 0) continue;
      out.push({ ...c, tokens: [name, ...c.tokens.slice(k + 1)], bin: name, byFile: w, viaStdin: undefined });
    }
  }
  return out;
}

function ruleMatch(r, c, input, policy, ctx, only) {
  if (c.viaStdin && !(r.scriptIn || r.script)) return null;       // the rewritten form exists for the script rules only
  if (c.byFile && !r.bin) return null;                             // a script read as the ruled program it is: its `bin` rules only
  // A rule that names a script is tried on every script-looking word of an interpreter or shell call, not only
  // the first: the first may be a flag's value (`node --import ./pre.mjs scripts/upgrade.mjs`), and no list of
  // value flags is ever complete. It can only add a hold (#530).
  if (r.scriptIn && only == null && runsAScript(c.bin)) {
    for (const w of new Set(scriptWords(c))) { const hit = ruleMatch(r, c, input, policy, ctx, w); if (hit) return hit; }
    return null;
  }
  const theScript = only ?? scriptPath(c);
  if (r.scriptIn) {
    // a script on a named list (e.g. @guardedScripts): gated on every run, whatever its flags
    if (!isScript(c)) return null;
    const sp = theScript;
    const abs = sp ? absPath(sp, input.cwd, ctx) : null;
    const nc = nocaseOf(ctx);                          // the script's name in another letter case is the same script there
    // (`<repo>/…` is the board's checkout and every git worktree of it)
    if (!abs || !listOr(r.scriptIn, policy).some((g) => globMatch(expandPath(g, ctx), abs, nc) || globMatch(g, path.basename(abs), nc) || rootedMatch(g, abs, ctx, nc))) return null;
  } else if (r.script) {
    if (!isScript(c)) return null;
  } else if (r.bin) {
    if (!sameBin(c.bin, r.bin, ctx)) return null;
    if (HELP_BINS.has(c.bin) && c.tokens.slice(1).some((t) => HELP_FLAGS.has(t) && t !== 'help')) return null;
    if (HELP_BINS.has(c.bin) && positionals(c)[0] === 'help') return null;
  } else if (r.sql) {
    const sqlBins = ['psql', 'sqlite3', 'mysql', 'supabase', 'duckdb'];
    if (!(sqlBins.includes(c.bin) || [scriptPath(c), ...scriptWords(c)].some((w) => /sql/i.test(path.basename(w || ''))))) return null;
    return new RegExp(r.sql, 'i').test(c.tokens.join(' ')) ? `SQL: ${c.tokens.join(' ').match(new RegExp(r.sql, 'i'))[0]}` : null;
  } else if (!r.pathAny && !r.pathWrite && !r.pathGuard && !r.textAny) return null;

  // for a script rule, args are the script's own arguments (after `node x.mjs` / `bash x.sh`)
  let pos = positionals(c);
  if (r.scriptIn && runsAScript(c.bin)) pos = c.tokens.slice(c.tokens.indexOf(theScript) + 1).filter((t) => !t.startsWith('-'));
  if (r.args && !r.args.every((a, k) => pos[k] === a) && !(c.bin === 'gh' && ghWordsMatch(c.tokens, r.args))) return null;
  if (r.argsAny && !r.argsAny.some((a) => pos.includes(a) || c.tokens.includes(a))) return null;
  if (r.notArgs && r.notArgs.some((pre) => pre.every((a, k) => pos[k] === a))) return null;
  if (r.flagsAny && !r.flagsAny.some((f) => hasFlag(c, f))) return null;
  // a freeing flag counts only where the program reads options: before the first `--` after the script (or the
  // program). After it, a parser takes it for an argument and the call runs its held form (#598). Adds holds only;
  // a held flag (`flagsAny`) is still read anywhere.
  if (r.unlessFlags) {
    const k = c.tokens.indexOf('--', Math.max(1, theScript ? c.tokens.indexOf(theScript) + 1 : 1));
    const opts = k < 0 ? c : { ...c, tokens: c.tokens.slice(0, k) };
    if ((Array.isArray(r.unlessFlags) ? r.unlessFlags : listOr(r.unlessFlags, policy)).some((f) => hasFlag(opts, f))) return null;
  }
  if (r.method === 'POST' && !isPost(c)) return null;
  if (r.urlAny && !c.tokens.some((t) => r.urlAny.some((u) => t.includes(u)))) return null;
  if (r.labels && !labelsOf(pos).some((l) => listOr(r.labels, policy).includes(l))) return null;
  if (r.unlessLabels && labelsOf(pos).some((l) => listOr(r.unlessLabels, policy).includes(l))) return null;
  if (r.mentions && !c.tokens.some((t) => r.mentions.some((m) => t.toLowerCase().includes(String(m).toLowerCase())))) return null;
  if (r.pathGuard) { const hit = guardedWrite(r, c, input, policy, ctx); return hit ? `${c.bin} writes ${hit}` : null; }
  // textAny (e.g. gate_decide): only commands that can send it somewhere — never readers such as grep/cat/sed
  // (without regard to case: a header name such as the decision header is the same in any case)
  if (r.textAny && (!TEXT_SENDERS.has(progName(c.bin)) || !r.textAny.some((t) => c.tokens.join(' ').toLowerCase().includes(String(t).toLowerCase())))) return null;
  if (r.pathAny || r.pathWrite) {
    const globs = [...(r.pathAny || []).flatMap((p) => listOr(p, policy)), ...(r.pathWrite ? listOr(r.pathWrite, policy) : [])];
    // pathAny: any mention (read or write). pathWrite: a redirect target, or an argument of a non-reader.
    // folder unknown (after an unresolvable cd): a relative path whose name matches a guarded name counts
    const sameName = (t, g) => !t.startsWith('/') && !t.startsWith('~') && samePath(path.basename(t), path.basename(String(g)), ctx) && !String(g).endsWith('*');
    const matches = (t) => !t.startsWith('-') && globs.some((g) => rootedMatch(g, absPath(t, input.cwd, ctx), ctx) || (input.cwdUnknown && sameName(t, g)));
    // (going into a write-guarded folder is not a write: what is then written relative to it is read against that folder)
    // The words of echo and printf are text, never a target: only their redirect writes. A sed expression is not a file.
    // An empty word (`sed -i ""`) names nothing.
    const words = WORDS_ARE_TEXT.has(c.bin) && !r.pathAny ? [] : c.bin === 'sed' ? sedFiles(c) : c.bin === 'plutil' ? plutilFile(c) : c.tokens.slice(1).filter((t) => t !== '');
    const hit = c.redirects.find(matches) || ((r.pathAny || !(isReader(c) || NO_TOUCH.has(c.bin))) ? words.find(matches) : null);
    if (hit == null) return null;
    return `${c.bin} touches ${hit}`;
  }
  if (r.when === 'pushProtected') return pushProtected(r, c, input, policy, ctx);
  if (r.when === 'outsideRepo') return rmOutside(c, input, ctx);
  if (r.when === 'installerWrite') return installerWrite(c, theScript);
  if (r.when === 'engineStart') return engineStart(c, input, ctx);
  if (r.when === 'gitConfigWrite') return gitConfigWrite(c, input, policy, ctx);
  if (r.when === 'gitDashC') return gitDashC(c);
  if (r.when === 'gitRefWrite') return gitRefWrite(c);
  if (r.when === 'liveCheckout') return liveGit(c, input, policy, ctx);
  if (r.when === 'boardProcess') return killsBoard(c, input, ctx);
  if (r.when === 'ghApiWrite') return ghApiWrite(c);
  if (r.when === 'ghPublicRepo') return ghPublicRepo(c, input, policy, ctx);
  if (r.when === 'containerInside') return containerReach(c, input, policy, ctx).inside;
  if (r.when === 'containerLifecycle') return containerReach(c, input, policy, ctx).lifecycle;
  if (r.when === 'curlWrite') return curlWrite(c);
  if (r.when === 'browserAction') return browserAction(c, ctx);
  if (r.when === 'uiScript') return uiScript(c, input);
  if (r.when === 'otherPane') return otherPane(c, input);
  if (r.when === 'paneCommand') return c.tokens.some((t) => ['--command', '--layout'].includes(t.split('=')[0])) ? `cmux ${positionals(c)[0]} starts a terminal with a command` : null;
  if (r.flagsAny) return `${r.flagsAny.find((f) => hasFlag(c, f))} on ${scriptPath(c) || c.bin}`;
  if (r.scriptIn) return `runs ${theScript}${r.args || r.argsAny ? ` ${pos.slice(1, 3).join(' ')}` : ''}`;
  return `${c.bin} ${pos.slice(0, 2).join(' ')}`.trim();
}

// ── gate self-protection (1.3, check `selfProtect`) ─────────────────────────
const WRITE_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;
// going into a folder, and the shell's own words (`for f in *.plist`), write nothing
const NO_TOUCH = new Set(['cd', 'chdir', 'pushd', 'popd', 'for', 'case', 'select', 'in', 'do', 'done', 'esac', 'fi', '[[']);
const guardGlobs = (r, policy) => [].concat(r.pathGuard || []).flatMap((p) => listOr(p, policy));
const flagValues = (args, ...names) => {
  const out = [];
  args.forEach((t, k) => {
    if (names.includes(t) && args[k + 1] != null) out.push(args[k + 1]);
    for (const n of names) if (n.startsWith('--') && t.startsWith(n + '=')) out.push(t.slice(n.length + 1));
  });
  return out;
};
/** The paths a command writes, for the programs whose write position is known (a redirect is handled apart). */
export function writeTargets(c) {
  const args = c.tokens.slice(1);
  const pos = args.filter((t) => !t.startsWith('-'));
  const intoDir = (dest, srcs) => [dest, ...srcs.map((s) => path.join(dest, path.basename(s)))];
  switch (progName(c.bin)) {
    case 'cp': case 'ln': case 'install': case 'rsync': case 'scp': case 'ditto': {
      if (pos.length < 2) return flagValues(args, '-t', '--target-directory');
      return intoDir(pos[pos.length - 1], pos.slice(0, -1));
    }
    case 'mv': return pos.length < 2 ? pos : [...pos.slice(0, -1), ...intoDir(pos[pos.length - 1], pos.slice(0, -1))];
    case 'tee': case 'rm': case 'unlink': case 'truncate': case 'touch': case 'chmod': case 'chown': case 'rmdir': case 'patch': case 'shred': return pos;
    case 'sed': return isReader(c) ? [] : sedFiles(c);
    case 'plutil': return plutilWrites(c) ? plutilFile(c) : [];
    case 'perl': case 'ruby': return args.some((t) => /^-[A-Za-z0-9]*i/.test(t) && !t.startsWith('--')) ? pos : [];
    case 'dd': return args.filter((t) => t.startsWith('of=')).map((t) => t.slice(3));
    case 'curl': return flagValues(args, '-o', '--output');
    case 'wget': return flagValues(args, '-O', '--output-document');
    case 'sort': return flagValues(args, '-o', '--output');
    // (de)compressors replace the file they are given: the name with and without its suffix
    case 'gunzip': case 'gzip': case 'bunzip2': case 'bzip2': case 'unxz': case 'xz': case 'zstd': case 'unzstd': case 'uncompress':
      if (args.some((t) => /^-[A-Za-z]*[clt]/.test(t) && !t.startsWith('--')) || args.some((t) => ['--stdout', '--to-stdout', '--list', '--test'].includes(t))) return [];
      return pos.flatMap((f) => [f, f.replace(/\.(gz|tgz|bz2|xz|zst|Z)$/, '')]);
    // line editors write the files they are given
    case 'ex': case 'ed': case 'vi': case 'vim': case 'nvim': return pos;
    // npm pkg set|delete rewrites the package file of the folder it runs in
    case 'npm': return pos[0] === 'pkg' && ['set', 'delete', 'fix'].includes(pos[1]) ? [path.join(flagValues(args, '--prefix')[0] || '.', 'package.json')] : [];
    default: return [];
  }
}
/** A guarded path this command writes: a redirect target, a writer's target, or a folder above one that rm/mv takes away. */
function guardedWrite(r, c, input, policy, ctx) {
  const globs = guardGlobs(r, policy);
  const nc = nocaseOf(ctx);
  // $HOME and $PWD are known: read them as the folders they are
  const homeDir = ctx.home || process.env.HOME || '~';
  // …and so are $(pwd), `pwd` and ~name (the folder next to the caller's own home)
  // A variable given a fixed value anywhere in the same call (`F=src/gates.mjs; echo x > $F`, also through export,
  // declare, local or eval) is ALSO read as each such value. A value read this way may add a hold and never
  // removes one: the text as written is judged first, exactly as before, because the value at the write need not
  // be the one the gate read (an assignment after the write, inside an `if`, a `read`, a `printf -v`).
  const assigned = {};
  for (const m of String(input.command || '').matchAll(/(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)]*)/g)) {
    const v = m[2].replace(/^["']|["']$/g, '');
    if (v !== '' && !/[$`]/.test(v)) (assigned[m[1]] ||= new Set()).add(v);
  }
  const VAR = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/;
  const readings = (t, depth = 0) => {
    const m = VAR.exec(t);
    const vals = m && assigned[m[1] || m[2]];
    if (!m || !vals || depth > 3) return [];
    const out = [];
    for (const v of [...vals].slice(0, 6)) { const next = t.slice(0, m.index) + v + t.slice(m.index + m[0].length); out.push(next, ...readings(next, depth + 1)); }
    return out.slice(0, 32);
  };
  const known = (t) => String(t).replace(/^\$\{?HOME\}?(?=\/|$)/, homeDir).replace(/^(\$\{?PWD\}?|\$\(\s*pwd\s*\)|`\s*pwd\s*`)(?=\/|$)/, input.cwd || '.')
    .replace(/^~([A-Za-z_][A-Za-z0-9_.-]*)(?=\/|$)/, (m, u) => (homeDir.startsWith('/') ? path.join(path.dirname(homeDir), u) : m));
  const fixed = (t) => !t.startsWith('-') && !/[$`*?]/.test(t) && !/\[[^\]/]+\]/.test(t);
  const sameName = (t, g) => !t.startsWith('/') && !t.startsWith('~') && path.basename(t) === path.basename(String(g)) && !String(g).endsWith('*');
  // any other variable in front: the gate cannot know the folder, so a tail that ends like a guarded file asks
  // (a command substitution in front is the same: `"$(git rev-parse --show-toplevel)/src/gates.mjs"`)
  // (any balanced substitution: `"$(cd "$(dirname "$(pwd)/x")" && pwd)/src/gates.mjs"`)
  const tailOf = (t) => {
    let rest = null;
    if (t.startsWith('$(')) { let d = 0; for (let k = 1; k < t.length; k++) { if (t[k] === '(') d++; else if (t[k] === ')' && --d === 0) { rest = t.slice(k + 1); break; } } }
    else { const m = /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|`[^`]*`)/.exec(t); if (m) rest = t.slice(m[0].length); }
    return rest != null && /^\/[^$`*?]+$/.test(rest) ? rest : null;
  };
  const ends = (a, b) => (nc.nocase ? a.toLowerCase().endsWith(b.toLowerCase()) : a.endsWith(b));
  const endsGuarded = (tail) => globs.some((g) => {
    const e = expandPath(g, ctx);
    if (e.startsWith('**/') && !e.slice(3).includes('*')) return ends(tail, e.slice(2));      // **/.claude/settings.json
    return !e.includes('*') && ends(e, tail);
  });
  // a target spelled with a variable, a substitution or a pattern: its fixed part says which folder it reaches
  const spelled = (t) => {
    const cut = t.search(/[$`*?[]/);
    const head = t.slice(0, cut);
    if (!head) return false;                                         // starts with a variable: the tail rule above
    const pattern = !/[$`]/.test(t);
    const dir = head.includes('/') ? head.slice(0, head.lastIndexOf('/') + 1) : '.';
    const folder = absPath(dir, input.cwd, ctx).replace(/\/+$/, '');
    if (folder.length < 2) return false;                              // the root: a pattern or an expression, not a place
    return globs.some((g) => {
      const e = expandPath(g, ctx);
      if (!e.startsWith('/')) return false;
      if (pattern && !e.includes('*')) return shellGlob(absPath(t, input.cwd, ctx), e, nc);   // src/gate?.mjs against the file itself
      const lit = e.split('*')[0];
      return startsPath(lit, folder + '/', ctx) || startsPath(folder + '/', lit, ctx);         // a guarded file below that folder, or the folder inside a guarded one
    });
  };
  const covers = (raw) => coversAsWritten(raw) || readings(String(raw)).some(coversAsWritten);
  const coversAsWritten = (raw) => {
    const t = known(raw);
    if (t.startsWith('-')) return false;
    if (/\{[^{}]*,[^{}]*\}/.test(t)) return braces(t).some(coversAsWritten);  // src/gates.{mjs,bak}
    if (!fixed(t)) { const tail = tailOf(t); return (!!tail && endsGuarded(tail)) || spelled(t); }
    return globs.some((g) => rootedMatch(g, absPath(t, input.cwd, ctx), ctx, nc) || (input.cwdUnknown && sameName(t, g)));
  };
  const above = (raw) => aboveAsWritten(raw) || readings(String(raw)).some(aboveAsWritten);
  const aboveAsWritten = (raw) => {
    const t = known(raw);
    if (!fixed(t)) return false;
    const a = absPath(t, input.cwd, ctx).replace(/\/+$/, '');
    return globs.some((g) => { const lit = expandPath(g, ctx).split('*')[0]; return lit.startsWith('/') && startsPath(lit, a + '/', ctx); });
  };
  const args = c.tokens.slice(1);
  // `< file` is in redirects too (it always was); only what the command writes counts here
  const direct = c.redirects.filter((t) => !(c.reads || []).includes(t)).find(covers) || writeTargets(c).find(covers);
  if (direct) return direct;
  if (['rm', 'mv', 'rmdir'].includes(c.bin)) return args.find(above) || null;
  const pos = args.filter((t) => !t.startsWith('-'));
  // a pattern or a variable as the source: the names that land in the folder are not in the text
  if (['cp', 'ln', 'install', 'scp'].includes(c.bin) && pos.length >= 2 && pos.slice(0, -1).some((t) => !fixed(known(t))) && above(pos[pos.length - 1])) return pos[pos.length - 1];
  // a download that takes its name from the address lands in the folder it runs in (or the one it is given)
  if (c.bin === 'curl' && args.some((t) => (/^-[A-Za-z]*[OJ]/.test(t) && !t.startsWith('--')) || t === '--remote-name' || t === '--remote-name-all' || t === '--remote-header-name')) {
    const dest = flagValues(args, '--output-dir')[0] || '.'; return above(dest) ? `${dest} (a download named by its address)` : null;
  }
  if (c.bin === 'wget' && !flagValues(args, '-O', '--output-document').length && !args.some((t) => /^-O./.test(t) || t === '--spider')) {
    const dest = flagValues(args, '-P', '--directory-prefix')[0] || '.'; return above(dest) ? `${dest} (a download named by its address)` : null;
  }
  // unpackers that name no file: what is in the archive lands in the folder
  if (c.bin === 'cpio' && args.some((t) => (/^-[A-Za-z]*[ip]/.test(t) && !t.startsWith('--')) || t === '--extract' || t === '--pass-through')) {
    const dest = flagValues(args, '-D', '--directory')[0] || (args.some((t) => /^-[A-Za-z]*p/.test(t) || t === '--pass-through') && pos[pos.length - 1]) || '.';
    return above(dest) ? `${dest} (cpio names its own files)` : null;
  }
  if (c.bin === 'pax' && args.some((t) => /^-[A-Za-z]*r/.test(t))) { const dest = (args.some((t) => /^-[A-Za-z]*w/.test(t)) && pos[pos.length - 1]) || '.'; return above(dest) ? `${dest} (pax names its own files)` : null; }
  if (['7z', '7za', '7zz', '7zr'].includes(c.bin) && ['x', 'e'].includes(pos[0])) { const o = args.find((t) => /^-o./.test(t)); const dest = o ? o.slice(2) : '.'; return above(dest) ? `${dest} (an archive names its own files)` : null; }
  if (c.bin === 'unrar' && ['x', 'e'].includes(pos[0])) { const dest = pos.length >= 3 ? pos[pos.length - 1] : '.'; return above(dest) ? `${dest} (an archive names its own files)` : null; }
  if (c.bin === 'unar') { const dest = flagValues(args, '-o', '-output-directory')[0] || '.'; return above(dest) ? `${dest} (an archive names its own files)` : null; }
  // git checkout-index --prefix=<folder>/ writes the index of whatever repo it runs in into that folder
  if (c.bin === 'git' && args.includes('checkout-index')) { const pre = flagValues(args, '--prefix')[0]; if (pre && above(pre)) return `${pre} (git checkout-index --prefix)`; }
  // a recursive copy, a sync or an extract into a folder that holds a guarded file names none of them
  const recursive = c.bin === 'rsync' || c.bin === 'ditto' || (c.bin === 'cp' && args.some((t) => /^-[A-Za-z]*[RrAa]/.test(t) || t === '--recursive' || t === '--archive'));
  if (recursive) return writeTargets(c).find(above) || null;
  if (['tar', 'bsdtar', 'gtar', 'gnutar'].includes(c.bin) && args.some((t) => (/^-?[A-Za-z]*x/.test(t) && !t.startsWith('--') && t === args[0]) || /^-[A-Za-z]*x/.test(t) || t === '--extract' || t === '--get')) {
    const dest = flagValues(args, '-C', '--directory')[0] || '.';
    return above(dest) ? dest : null;
  }
  if (c.bin === 'unzip' && !args.some((t) => /^-[A-Za-z]*[lptvZz]/.test(t))) { const dest = flagValues(args, '-d')[0] || '.'; return above(dest) ? dest : null; }
  // patch with no file named takes the names from the diff
  if (c.bin === 'patch' && args.filter((t) => !t.startsWith('-')).length === 0) { const dest = flagValues(args, '-d', '--directory')[0] || '.'; return above(dest) ? `${dest} (patch names its own files)` : null; }
  return null;
}
/** Is this folder inside the board's live checkout (never one of its worktrees)? */
function inLive(cwd, ctx) {
  if (!ctx.boardRoot || !cwd) return false;
  const top = ctx.repoRoot ? ctx.repoRoot(cwd) : null;
  if (top) return samePath(path.resolve(top), path.resolve(ctx.boardRoot), ctx);
  return samePath(cwd, ctx.boardRoot, ctx) || startsPath(cwd, ctx.boardRoot + path.sep, ctx);
}
/** The folder a git command acts on when it says so itself: --work-tree / --git-dir, or GIT_WORK_TREE / GIT_DIR set in front of it. */
function gitTarget(c, cwd, ctx, line = '') {
  const named = [...flagValues(c.tokens, '--work-tree'), ...flagValues(c.tokens, '--git-dir').map((d) => d.replace(/\/?\.git\/?$/, '') || d)];
  const root = ctx.boardRoot;
  // set in front of the command, or exported by an earlier command of the same call
  if (root) for (const n of ['GIT_WORK_TREE', 'GIT_DIR']) { const v = envValue(n, `${c.text || ''} ${line}`, ctx); if (v != null && startsPath(expandPath(v, ctx), root, ctx)) named.push(root); }
  // the live repo's own git dir decides, whatever work tree is named beside it: its HEAD and index are what move
  if (root) {
    const gd = flagValues(c.tokens, '--git-dir')[0] ?? envValue('GIT_DIR', `${c.text || ''} ${line}`, ctx);
    if (gd != null && samePath(absPath(gd, cwd, ctx).replace(/\/+$/, ''), path.join(root, '.git'), ctx)) return path.resolve(root);
  }
  return named.length ? absPath(named[0], cwd, ctx) : null;
}
/** The value NAME=… is given anywhere in this text (quotes dropped), or null. A value that starts with the board's folder is read as that folder, spaces and all. */
function envValue(name, text, ctx = {}) {
  const root = ctx.boardRoot;
  let first = null;
  for (const m of String(text).matchAll(new RegExp(`(?:^|[^A-Za-z0-9_])${name}=("[^"]*"|'[^']*'|[^\\s;&|)]*)`, 'g'))) {
    const rest = expandPath(String(text).slice(m.index + m[0].length - m[1].length).replace(/^["']/, ''), ctx);
    if (root && startsPath(rest, root, ctx)) return startsPath(rest, path.join(root, '.git'), ctx) ? path.join(root, '.git') : root;
    first ??= m[1].replace(/^["']|["']$/g, '');
  }
  return first;
}
// git subcommands that write nothing into a work tree
const GIT_READS = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'ls-tree', 'rev-parse', 'grep', 'blame', 'describe', 'cat-file', 'for-each-ref', 'shortlog', 'rev-list',
  'name-rev', 'merge-base', 'ls-remote', 'help', 'version', 'diff-tree', 'diff-index', 'diff-files', 'show-ref', 'var', 'count-objects', 'fsck', 'check-ignore', 'check-attr', 'reflog']);
/** The live checkout as the work tree of a call whose index belongs to another repo: any write puts that index's content there. */
function splitTree(c, input, ctx) {
  const line = `${c.text || ''} ${input.command || ''}`;
  const wt = flagValues(c.tokens, '--work-tree')[0] ?? envValue('GIT_WORK_TREE', line, ctx);
  const gd = flagValues(c.tokens, '--git-dir')[0] ?? envValue('GIT_DIR', line, ctx);
  if (wt == null && gd == null) return null;
  if (!ctx.boardRoot || !inLive(absPath(wt ?? '.', input.cwd, ctx), ctx)) return null;      // --git-dir alone: the work tree is the folder the call runs in
  const split = gd != null ? !samePath(absPath(gd, input.cwd, ctx).replace(/\/+$/, ''), path.join(ctx.boardRoot, '.git'), ctx) : !inLive(input.cwd, ctx);
  return split ? 'git with the live checkout as its work tree and another repo as its index' : null;
}
/** Is this folder in the board's repo: its live checkout or one of its worktrees (they share refs and settings)? */
function inBoardRepo(cwd, ctx) {
  if (inLive(cwd, ctx)) return true;
  if (!ctx.boardRoot || !ctx.git || !cwd) return false;
  ctx.worktrees ??= String(ctx.git(ctx.boardRoot, ['worktree', 'list', '--porcelain']) || '').split('\n')
    .filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  const top = ctx.repoRoot ? ctx.repoRoot(cwd) : cwd;
  return !!top && ctx.worktrees.some((root) => samePath(path.resolve(root), path.resolve(top), ctx));
}
// the commands that bring content into a work tree: free only with no setting made for the one call
const ONE_CALL_SUBS = new Set(['pull', 'fetch', 'merge', 'checkout', 'switch', 'restore', 'stash', 'reset', 'read-tree', 'checkout-index', 'submodule', 'rebase', 'cherry-pick']);
// a name that reads like a remote branch or one of git's own heads: `origin/main` as a local branch or tag is what a later merge would take
const SHADOW_REF = /^(origin\/|refs\/|remotes\/|heads\/|tags\/)|^(HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)$/;
const GIT_SETTERS = new Set(['--add', '--unset', '--unset-all', '--replace-all', '--rename-section', '--remove-section', '--edit', '-e']);
/** `git config` that changes something: where git finds its hooks, an alias, or the user/system file. Reads are free. */
function gitConfigWrite(c, input = {}, policy = {}, ctx = {}) {
  const args = c.tokens.slice(c.tokens.indexOf('config') + 1);
  const valued = ['-f', '--file', '--blob', '--type', '--default', '--comment'];
  const pos = args.filter((t, k) => !t.startsWith('-') && !valued.includes(args[k - 1]));
  const verb = ['set', 'unset', 'edit', 'rename-section', 'remove-section', 'get', 'list', 'get-regexp'].includes(pos[0]) ? pos[0] : null;
  const rest = verb ? pos.slice(1) : pos;
  if (['get', 'list', 'get-regexp'].includes(verb) || args.some((t) => ['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin', '--show-scope'].includes(t))) return null;
  const writes = (verb && !['get', 'list', 'get-regexp'].includes(verb)) || args.some((t) => GIT_SETTERS.has(t)) || rest.length >= 2;
  if (!writes) return null;
  const hk = rest.find((t) => /^core\.hookspath$/i.test(t) || /^alias\./i.test(t));
  if (hk) return `git config sets ${hk}`;
  const scope = args.find((t) => t === '--global' || t === '--system');
  if (scope) return `git config ${scope} write`;
  // a named config file that is itself guarded (~/.gitconfig, a checkout's .git/config)
  const file = [...flagValues(args, '-f', '--file')][0];
  if (file && listOr('@guardGate', policy).some((g) => rootedMatch(g, absPath(file, input.cwd, ctx), ctx, nocaseOf(ctx)))) return `git config writes ${file}`;
  // which repo a gh call with no repo named acts on (gh reads this key before the origin): anywhere
  const resolved = rest.find((t) => /^remote\..+\.gh-resolved$/i.test(t));
  if (resolved) return `git config sets ${resolved} (the repo gh acts on)`;
  // in the live checkout: where the remote is, what a pull brings, what git runs
  // in the board's repo (the live checkout and its worktrees share one settings file): everything but who the committer is.
  // Where the remote is, what a pull brings, and every key that names a program git runs (filter, diff, pager, editor, credential …).
  const here = input.cwdUnread ? null : input.cwdUnknown ? input.baseCwd : input.cwd;
  const where = gitTarget(c, here, ctx, input.command) || here;
  const key = rest[0];
  if (key && /^user\./i.test(key)) return null;
  if (!where) return `git config ${key ? `sets ${key}` : 'write'} ${unreadWhere()}`;
  if (!inBoardRepo(where, ctx)) return null;
  return `git config ${key ? `sets ${key}` : 'write'} in the board's repo`;
}
/** `git -c core.hooksPath=…` or `-c alias.x=…`: a hooks folder or an alias for this one call. */
function gitDashC(c) {
  const v = flagValues(c.tokens, '-c').find((t) => /^core\.hookspath=/i.test(t) || /^alias\./i.test(t));
  return v ? `git -c ${v.split('=')[0]} for this call` : null;
}
/** Moving the local copy of a remote branch: the checks trust what the remote's default branch holds. */
function gitRefWrite(c) {
  const sub = positionals(c)[0];
  const args = c.tokens.slice(c.tokens.indexOf(sub) + 1);
  const pos = args.filter((t) => !t.startsWith('-'));
  if (sub === 'fetch' || sub === 'push') {
    // a refspec whose destination is a remote-tracking ref writes it from wherever the source says
    const spec = pos.find((t) => t.includes(':') && t.split(':').slice(1).join(':').includes('refs/remotes/'));
    return spec ? `git ${sub} writes ${spec.split(':').slice(1).join(':')}` : null;
  }
  // …and so is moving the default branch itself, or planting a branch or tag whose name reads like the remote's
  const ref = pos.find((t) => t.includes('refs/remotes/')) || (sub === 'update-ref' && pos.find((t) => /^refs\/heads\/(main|master)$/.test(t) || /^refs\/(heads|tags)\/origin\//.test(t) || t.startsWith('refs/replace/')));
  if (!ref) return null;
  if (sub === 'symbolic-ref' && !(pos.length >= 2 || args.some((t) => t === '-d' || t === '--delete'))) return null;   // reading it
  return `git ${sub} moves ${ref}`;
}
/**
 * git in the live checkout: held when the command can leave a hook, classifier or page file holding
 * something other than landed content. A fast-forward of the default branch from origin, a stash, a
 * restore from the index and everything that only reads stay free (docs/GUARDRAILS.md has the table).
 */
function liveGit(c, input, policy, ctx) {
  const pos = positionals(c); const sub = pos[0]; const rest = pos.slice(1);
  if (!GIT_READS.has(sub)) { const split = splitTree(c, input, ctx); if (split) return split; }
  const said = gitTarget(c, input.cwd, ctx, input.command);          // --work-tree / --git-dir / GIT_WORK_TREE / GIT_DIR
  const here = said || (input.cwdUnread ? null : input.cwdUnknown ? input.baseCwd : input.cwd);
  if (here && !inLive(here, ctx)) return null;
  const cwd = said || (input.cwdUnread ? null : input.cwd);
  const valueFlags = [...VALUE_FLAGS.git, '--source', '-s'];
  // a setting for this one call (-c, --config-env, any GIT_* variable) can change where a pull comes from or what git runs
  const front = c.tokens.slice(1, Math.max(1, c.tokens.indexOf(sub)));
  const oneCall = front.find((t) => t === '-c' || t.startsWith('--config-env')) || (/(^|[^A-Za-z0-9_])(GIT_[A-Z_]+)=/.exec(`${c.text || ''} ${input.command || ''}`) || [])[2];
  if (oneCall && ONE_CALL_SUBS.has(sub)) return `git ${sub} with ${oneCall} set for the call in the live checkout`;
  const args = c.tokens.slice(c.tokens.indexOf(sub) + 1);
  const has = (...f) => args.some((t) => f.includes(t.split('=')[0]));
  const def = String(ctx.git?.(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) || 'origin/main').replace(/^origin\//, '');
  const gateCode = listOr('@gateCode', policy);
  const top = (ctx.repoRoot && ctx.repoRoot(cwd)) || ctx.boardRoot;
  const nc = nocaseOf(ctx);
  // a path, a folder above a gate file, a pattern, or git's own pathspec forms (:/ and :(top) start at the repo's top)
  const touches = (raw) => {
    let p = String(raw); let base = cwd;
    const magic = /^:(\/|\([^)]*\))/.exec(p);
    if (magic) { p = p.slice(magic[0].length) || '.'; base = top; }
    const a = absPath(p, base, ctx).replace(/\/+$/, '');
    if (/[*?[]/.test(p)) return gateCode.some((g) => { const e = expandPath(g, ctx); return globMatch(a, e.replace(/\/\*\*$/, ''), nc) || globMatch(a.replace(/\*/g, '**'), e.replace(/\/\*\*$/, '/x'), nc); });
    return gateCode.some((g) => rootedMatch(g, a, ctx, nc) || startsPath(expandPath(g, ctx).split('*')[0], a + '/', ctx));
  };
  const paths = () => args.filter((t, k) => !t.startsWith('-') && !valueFlags.includes(args[k - 1]));
  const where = 'in the live checkout';
  if (has('--abort', '--quit')) return null;                                  // gives the files back as they were
  switch (sub) {
    case 'pull': {
      if (!has('--ff-only') || has('--rebase', '-r')) return `git pull without --ff-only ${where}`;
      if (rest[0] && rest[0] !== 'origin') return `git pull from ${rest[0]} ${where}`;
      if (rest[1] && rest[1] !== def) return `git pull of ${rest[1]} ${where} (the default branch is ${def})`;
      if (rest[2]) return `git pull of more than one branch ${where}`;
      if (has('--upload-pack', '--refmap')) return `git pull with ${has('--refmap') ? '--refmap' : '--upload-pack'} ${where}`;
      if (rest[0] && rest[1]) return null;
      // nothing named: git pulls the branch's upstream, which a free command could have re-pointed
      const up = ctx.git?.(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
      return up === `origin/${def}` ? null : `git pull of ${up || 'an upstream the gate cannot read'} ${where} (only origin/${def} is free)`;
    }
    case 'branch':
      if (has('-u', '--set-upstream-to', '--unset-upstream')) return `git branch changes the upstream ${where}`;
      if (has('-f', '--force', '-M', '-m', '-C', '--move') || args.some((t) => /^-[A-Za-z]*[fMC]/.test(t) && !t.startsWith('--'))) return `git branch moves or renames a branch ${where}`;
      return rest[0] && SHADOW_REF.test(rest[0]) ? `git branch ${rest[0]}: a local name that reads like the remote's ${where}` : null;
    case 'tag': return rest[0] && SHADOW_REF.test(rest[0]) && !has('-l', '--list', '-d', '--delete', '-v', '--verify') ? `git tag ${rest[0]}: a name that reads like the remote's ${where}` : null;
    // the index and HEAD are what a free stash or restore writes out: moving them is the write
    case 'update-index': return has('--cacheinfo', '--index-info') ? `git update-index writes an index entry ${where}` : null;
    case 'update-ref': return `git update-ref ${where}`;
    // takes files out of the work tree (the hook script among them: a hook whose program is missing lets calls run)
    case 'sparse-checkout': return ['set', 'init', 'add', 'reapply'].includes(rest[0]) ? `git sparse-checkout ${rest[0]} ${where}` : null;
    // a replacement makes git read one commit as another: what HEAD holds is then something else
    case 'replace': return rest.length && !has('-l', '--list') ? `git replace ${where}` : null;
    case 'symbolic-ref': return rest.length >= 2 || has('-d', '--delete') ? `git symbolic-ref moves ${rest[0] || 'a ref'} ${where}` : null;
    case 'fetch': {
      const flag = ['--refmap', '-u', '--update-head-ok', '--upload-pack'].find((f) => has(f));
      if (flag) return `git fetch ${flag} ${where}`;
      // into the default branch, or a local name that reads like the remote's (another local branch is only a new name)
      const dstOf = (t) => t.split(':').slice(1).join(':');
      const spec = rest.slice(1).find((t) => { if (!t.includes(':')) return false; const d = dstOf(t).replace(/^refs\/heads\//, ''); return d === def || d === 'HEAD' || SHADOW_REF.test(d); });
      return spec ? `git fetch writes ${dstOf(spec)} ${where}` : null;
    }
    case 'rm': case 'mv': { const hit = paths().find(touches); return hit ? `git ${sub} ${hit} ${where}` : null; }
    case 'read-tree': return rest.length && rest.every((t) => t === 'HEAD' || t === '@') && !has('-u', '--reset', '-m', '--prefix') ? null : `git read-tree ${where}`;
    case 'bisect': return rest[0] && !['log', 'view', 'visualize', 'terms', 'help'].includes(rest[0]) ? `git bisect ${rest[0]} ${where}` : null;
    case 'merge':
      if (!has('--ff-only')) return `a merge that is not --ff-only ${where}`;
      if (rest[0] !== `origin/${def}` || rest[1]) return `git merge of ${rest[1] ? 'more than one commit' : rest[0] || 'an unnamed commit'} ${where} (only origin/${def} is free)`;
      // a local branch or tag of that very name is what git would take instead of the remote's
      for (const kind of ['heads', 'tags']) if (ctx.git?.(cwd, ['rev-parse', '--verify', '--quiet', `refs/${kind}/origin/${def}`]) != null) return `git merge of origin/${def} ${where}, and a local ${kind === 'heads' ? 'branch' : 'tag'} has that name`;
      return null;
    case 'rebase': case 'cherry-pick': case 'revert': case 'am': return `git ${sub} ${where}`;
    case 'apply': return has('--check', '--stat', '--numstat', '--summary') ? null : `git apply ${where}`;
    case 'switch': return rest.length || has('-c', '-C', '--detach', '--orphan', '-') ? `git switch ${where}` : null;
    case 'reset': {
      const m = ['--hard', '--merge', '--keep'].find((f) => has(f));
      if (m) return `git reset ${m} ${where}`;
      // to another commit, whole or for some paths: the index (and HEAD) then hold that commit's content
      const dd = args.indexOf('--');
      const tgt = (dd >= 0 ? args.slice(0, dd) : args).filter((t) => !t.startsWith('-'))[0];
      if (!tgt || tgt === 'HEAD' || tgt === '@') return null;
      if (dd < 0 && ctx.git && ctx.git(cwd, ['rev-parse', '--verify', '--quiet', `${tgt}^{commit}`]) == null) return null;   // a path: unstaging it
      return `git reset to ${tgt} ${where}`;
    }
    case 'checkout': {
      const dd = args.indexOf('--');
      if (dd >= 0) {
        const from = args.slice(0, dd).filter((t) => !t.startsWith('-'));
        if (!from.length) return null;                                         // from the index: back to committed content
        const hit = args.slice(dd + 1).find(touches);
        return hit ? `git checkout ${from[0]} -- ${hit} ${where}` : null;
      }
      if (has('-b', '-B', '--detach', '--orphan') || args.includes('-')) return `git checkout to another branch ${where}`;
      if (!rest.length) return null;
      // a bare word is a branch or commit when git can resolve it as one; otherwise it is a path from the index
      if (ctx.git && ctx.git(cwd, ['rev-parse', '--verify', '--quiet', `${rest[0]}^{commit}`]) == null) {
        // no local name, but a remote has a branch called that: git makes the branch and switches to it
        const remote = !has('--no-guess') && rest.length === 1 && ctx.git(cwd, ['for-each-ref', '--format=%(refname)', `refs/remotes/*/${rest[0]}`]);
        return remote ? `git checkout ${rest[0]} ${where} (a remote branch of that name)` : null;
      }
      return `git checkout ${rest[0]} ${where}`;
    }
    case 'restore': {
      const src = flagValues(args, '--source', '-s')[0];
      if (!src) return null;                                                   // from the index or HEAD
      const hit = paths().filter((t) => t !== src).find(touches);
      return hit ? `git restore --source ${src} ${hit} ${where}` : null;
    }
    case 'stash': {
      if (rest[0] === 'branch') return `git stash branch ${where}`;
      if (rest[0] !== 'pop' && rest[0] !== 'apply') return null;
      const entry = rest[1] || 'stash@{0}';
      const names = ctx.git?.(cwd, ['stash', 'show', '--name-only', '--include-untracked', entry]) ?? ctx.git?.(cwd, ['stash', 'show', '--name-only', entry]);
      if (names == null) return `git stash ${rest[0]} of an entry the gate cannot read ${where}`;
      const hit = String(names).split('\n').map((n) => n.trim()).filter(Boolean).find((n) => gateCode.some((g) => rootedMatch(g, path.resolve(top, n), ctx, nc)));
      return hit ? `git stash ${rest[0]} would rewrite ${hit} ${where}` : null;
    }
    default: return null;
  }
}
/** kill, pkill, killall or launchctl kill/stop aimed at the board: KeepAlive restarts it on whatever code is on disk. */
function killsBoard(c, input, ctx) {
  const b = ctx.board || {};
  const names = ['server.mjs', b.label].filter(Boolean);
  const cmdline = b.cmdline || `node ${ctx.boardRoot || ''}/server.mjs`;
  const procName = path.basename(String(cmdline).split(' ')[0] || 'node') || 'node';
  const args = c.tokens.slice(1);
  const line = String(input.command || '');
  // signal 0 only asks whether the process is there
  if (['kill', 'pkill', 'killall'].includes(c.bin) && args.some((t, k) => t === '-0' || ((t === '-s' || t === '-signal') && args[k + 1] === '0'))) return null;
  const matches = (pat, full, nocase) => { try { return new RegExp(pat, nocase ? 'i' : '').test(full ? cmdline : procName); } catch { return (full ? cmdline : procName).includes(pat); } };
  // the pid is looked up on the same line: by the board's port, by its name, or by a pgrep whose pattern matches the board
  // pgrep / pidof: flags that take a value are skipped; no pattern but a user, group or terminal means every process of it
  const pgrepHit = (text) => [...String(text).matchAll(/\b(pgrep|pidof)\b([^)`|;&]*)/g)].some((m) => {
    const w = (m[2].match(/"[^"]*"|'[^']*'|\S+/g) || []).map((t) => t.replace(/^["']|["']$/g, ''));
    const valued = ['-u', '-U', '-g', '-G', '-P', '-t', '-F', '-s', '-d', '-o'];
    const flags = w.filter((t) => t.startsWith('-')).join(' ');
    const pat = w.find((t, k) => !t.startsWith('-') && !valued.includes(w[k - 1]));
    if (!pat) return w.some((t) => ['-u', '-U', '-g', '-G', '-t'].includes(t));
    return matches(pat, m[1] === 'pgrep' && /-[A-Za-z]*f/.test(flags), /-[A-Za-z]*i/.test(flags));
  });
  // ps … | grep … | awk …: every filter that can be read is tried against the board's command line; none at all means every process
  const psHit = (text) => {
    if (!/\bps\b/.test(text)) return false;
    const pats = [];
    for (const m of String(text).matchAll(/\b(?:e|f)?grep\b((?:\s+-[A-Za-z]+)*)\s+("[^"]*"|'[^']*'|[^\s)`|;&]+)/g)) if (!/v/.test(m[1])) pats.push(m[2].replace(/^["']|["']$/g, ''));
    for (const m of String(text).matchAll(/\bawk\b[^|;&]*?["']([^"']*)["']/g)) for (const r of m[1].matchAll(/\/((?:[^/\\]|\\.)+)\//g)) pats.push(r[1]);
    return !pats.length || pats.some((p) => matches(p.replace(/^\[(.)\]/, '$1'), true, true));
  };
  const lookedUp = (text) => (/\b(lsof|fuser)\b/.test(text) && b.port && new RegExp(`(^|[^0-9])${b.port}([^0-9]|$)`).test(text)) || (/\b(pgrep|ps|launchctl)\b/.test(text) && names.some((n) => text.includes(n))) || pgrepHit(text) || psHit(text);
  if (['reboot', 'shutdown', 'halt', 'poweroff'].includes(c.bin)) return `${c.bin} stops the machine the board runs on`;
  if (c.bin === 'osascript') return /\b(restart|shut ?down|log ?out)\b/i.test(c.tokens.join(' ')) && /system events|finder|loginwindow/i.test(c.tokens.join(' ')) ? 'a restart or shutdown asked of the system' : null;
  if (c.bin === 'fuser' || c.bin === 'kill-port') return b.port && args.some((t) => new RegExp(`^${b.port}(/tcp)?$`).test(t)) && (c.bin === 'kill-port' || args.some((t) => /^-[A-Za-z]*k/.test(t))) ? `${c.bin} of the board's port` : null;
  if (c.bin === 'launchctl' && positionals(c)[0] === 'reboot') return 'launchctl reboot stops the machine the board runs on';
  if (c.bin === 'launchctl') return b.label && labelsOf(positionals(c)).includes(b.label) ? `launchctl ${positionals(c)[0]} of the board` : null;
  if (c.bin === 'xargs') return lookedUp(line) ? 'kill of the process found by the board\'s port or name' : null;
  if (c.bin === 'kill') {
    for (const raw of args) {
      // a pid in a variable set on the same line, in $(( )), or with a minus in front (the whole process group)
      const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(raw);
      const a = String(v && ctx.vars?.[v[1]] != null ? ctx.vars[v[1]] : raw).replace(/^\$\(\(\s*(\d+)\s*\)\)$/, '$1');
      const group = /^-\d+$/.test(a) && args.indexOf('--') >= 0 && args.indexOf(raw) > args.indexOf('--');
      const pid = /^\d+$/.test(a) ? Number(a) : group ? Number(a.slice(1)) : null;
      if (pid != null && [...(b.pids || []), ...(group && b.pgid ? [b.pgid] : [])].includes(pid)) return `kill of the board (${group ? 'process group' : 'pid'} ${pid})`;
      if (/[$`]/.test(a) && lookedUp(a)) return 'kill of the process found by the board\'s port or name';
    }
    return null;
  }
  // pkill / killall: the pattern is matched against the process name, or with -f the whole command line
  const pat = args.filter((t, k) => !t.startsWith('-') && !['-u', '-U', '-g', '-G', '-P', '-t', '-s', '-signal'].includes(args[k - 1]))[0];
  // no pattern, only a user, group or terminal: every process of it, the board among them
  if (!pat && c.bin === 'pkill') { const all = args.find((t) => ['-u', '-U', '-g', '-G', '-t'].includes(t)); return all ? `pkill ${all} with no pattern would stop the board` : null; }
  if (!pat || /[$`]/.test(pat)) return null;
  const full = c.bin === 'pkill' && args.some((t) => /^-[A-Za-z]*f/.test(t));
  const hit = c.bin === 'killall' && !args.includes('-m') ? pat === procName : matches(pat, full, args.some((t) => /^-[A-Za-z]*i/.test(t)));
  return hit ? `${c.bin} ${pat} would stop the board` : null;
}

// ── remote writes and desktop driving (1.3, checks `remoteWrite` and `desktop`) ──
/** `gh api` that changes something: a write method, or fields (which make it a POST) unless the method says GET. A graphql call is a write only when it sends a mutation. */
function ghApiWrite(c) {
  const args = c.tokens.slice(c.tokens.indexOf('api') + 1);
  const method = (flagValues(args, '-X', '--method')[0] || (args.find((t) => /^-X[A-Za-z]+$/.test(t)) || '').slice(2)).toUpperCase();
  const fields = args.some((t) => ['-f', '-F', '--field', '--raw-field', '--input'].includes(t.split('=')[0]));
  if (args.find((t) => !t.startsWith('-')) === 'graphql') {
    if (args.some((t) => /\bmutation\b/i.test(t))) return 'gh api graphql mutation';
    // a body the gate cannot read: the whole request from a file or stdin, or the query field read from one
    const unread = args.some((t, k) => t === '--input' || t.startsWith('--input=') || (['-F', '--field'].includes(args[k - 1]) && /^query=@/.test(t)) || /^--field=query=@/.test(t) || /^-Fquery=@/.test(t));
    return unread ? 'gh api graphql with a body from a file or stdin (the gate cannot read it)' : null;
  }
  const landing = args.some((t) => /\/pulls\/\d+\/merge\b/.test(t));
  if (method && method !== 'GET' && method !== 'HEAD') return `gh api ${method}${landing ? ' (merges a pull request through the API)' : ''}`;
  return fields && !method ? 'gh api with fields (a POST)' : null;
}
/** A gh call that posts text (a comment, an issue, a pull request, an edit) aimed at a repo on the publicRemotes list. */
function ghPublicRepo(c, input, policy, ctx) {
  const lists = listOr('@publicRemotes', policy);
  if (!lists.length) return null;
  const toks = c.tokens;
  const flag = flagValues(toks, '-R', '--repo')[0];
  const url = toks.map((t) => /github\.com\/([^/\s]+\/[^/\s#?]+)/.exec(t)?.[1]).find(Boolean);
  const named = flag || url;
  const slug = named ? (repoSlug(`/${String(named).replace(/^https?:\/\/[^/]+\//, '')}`) || named) : input.cwdUnknown ? null : repoSlug(ctx.git?.(input.cwd, ['remote', 'get-url', 'origin']));
  const what = `gh ${positionals(c).slice(0, 2).join(' ')}`;
  if (!slug) return input.cwdUnread ? `${what} with no repo named, ${unreadWhere('--repo <owner/name>')} (public repos are on a list)` : `${what} on a repo the gate cannot resolve (public repos are on a list)`;
  return lists.some((g) => globMatch(String(g).toLowerCase(), String(slug).toLowerCase())) ? `${what} on public repo ${slug}` : null;
}
// ── #981: production containers (an agent piped scripts into a running production container and used the
// credentials in its environment). Class `container-exec`: anything run INSIDE a listed container, a copy in or out, or a
// read of its environment (inspect without a safe format, compose config). Class `deploy`: a lifecycle verb on a
// listed container or compose project. The lists live in the RULES file (`productionContainers`: names;
// `productionCompose`: [{ project, folder, containers }]), never the registry (not a gate file). A container, project
// or daemon the gate cannot tell is held. Empty lists = nothing is listed (a public install lists its own).
const DOCKER_BINS = new Set(['docker', 'podman', 'nerdctl']);
const DOCKER_GLOBAL_VALUE = new Set(['-H', '--host', '--context', '-c', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey']);
const DOCKER_REMOTE = new Set(['-H', '--host', '--context', '-c']);
const COMPOSE_VALUE = new Set(['-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile', '--ansi', '--parallel', '--progress']);
const EXEC_VALUE = new Set(['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys', '--index']);
const RUN_VALUE = new Set(['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--name', '-v', '--volume', '-p', '--publish', '--entrypoint', '--network', '--net',
  '--pid', '--ipc', '--volumes-from', '-l', '--label', '--mount', '-m', '--memory', '--cpus', '--platform', '--restart', '--hostname', '-h', '--add-host', '--dns', '--cap-add',
  '--cap-drop', '--device', '--tmpfs', '--log-driver', '--log-opt', '--health-cmd', '--pull']);
/** Container verbs that run something inside, attach to it, copy, or read its environment. */
const INSIDE_VERBS = new Set(['exec', 'attach', 'cp', 'inspect', 'commit', 'export', 'run']);
/** Lifecycle verbs held as `deploy` on a listed container or project (#981 add 3: every one read clear before). */
const LIFECYCLE_VERBS = new Set(['up', 'down', 'build', 'pull', 'create', 'start', 'stop', 'restart', 'kill', 'rm', 'pause', 'unpause', 'update', 'rename']);
const dynamic = (w) => /[$`]/.test(String(w ?? ''));
/** A container id or id prefix (docker takes any unique prefix): hex only, 3 to 64 characters. */
const HEX_ID = /^[0-9a-f]{3,64}$/i;
/** `a` is the folder `b` or inside it (letter case per the platform). */
const withinPath = (a, b, ctx) => { const x = nocaseOf(ctx).nocase ? String(a).toLowerCase() : String(a); const y = nocaseOf(ctx).nocase ? String(b).toLowerCase() : String(b); return x === y || x.startsWith(y.endsWith('/') ? y : `${y}/`); };
/** The project name compose makes of a folder: its base name lowercased, only a-z 0-9 _ -, leading non-alphanumerics dropped. */
export const composeSlug = (folder) => path.basename(String(folder || '')).toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z0-9]+/, '');
/** Skip a command's options (`valued` take the next word); → { opts: [[flag, value]], rest }. */
function optsThen(words, valued) {
  const opts = []; let i = 0;
  while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
    const w = words[i]; const f = w.split('=')[0];
    if (valued.has(f) && !w.includes('=')) { opts.push([f, words[i + 1]]); i += 2; } else { opts.push([f, w.includes('=') ? w.slice(w.indexOf('=') + 1) : true]); i += 1; }
  }
  return { opts, rest: words.slice(i) };
}
/**
 * One docker / podman / nerdctl / docker-compose call against the rules file's lists. Pure but for
 * `ctx.triageProven` (set by the gate service from caller evidence). → { inside: reason|null, lifecycle: reason|null }
 */
export function containerReach(c, input, policy, ctx = {}) {
  const none = { inside: null, lifecycle: null };
  const names = listOr('@productionContainers', policy).map(String);
  const stacks = (policy?.lists?.productionCompose || []).filter((s) => s && typeof s === 'object' && s.project);
  if (!names.length && !stacks.length) return none;
  const bin = path.basename(String(c.bin || ''));
  const text = String(input.command || '');
  let words = c.tokens.slice(1);
  let remote = /(^|[\s;&|(])(DOCKER_HOST|DOCKER_CONTEXT|CONTAINER_HOST)=/.test(text);
  let compose = bin === 'docker-compose';
  if (!compose) {
    if (!DOCKER_BINS.has(progName(bin)) && !DOCKER_BINS.has(bin)) return none;
    const g = optsThen(words, DOCKER_GLOBAL_VALUE);
    if (g.opts.some(([f]) => DOCKER_REMOTE.has(f))) remote = true;
    words = g.rest;
    if (words[0] === 'container') words = words.slice(1);
    if (words[0] === 'compose') { compose = true; words = words.slice(1); }
  }
  const listed = (n) => names.includes(String(n)) || stacks.some((s) => (s.containers || []).includes(String(n)));
  const where = remote ? ' on another docker daemon (cannot be told)' : '';
  // G2: a container named by its id (or an id prefix) cannot be tied to a name by the gate: held like a variable
  const unsure = (n) => dynamic(n) || (HEX_ID.test(String(n ?? '')) && !listed(n));
  const home = (x) => String(x).replace(/^~(?=\/|$)/, ctx.home || '~');
  const cwdKnown = input.cwd && !(input.folderUnread || input.cwdUnread || input.cwdUnknown || input.folderUnsure);
  // a path as the call means it: $PWD / $(pwd) are the call's folder, ~ and $HOME the home folder; anything else
  // dynamic (or a relative path from a folder the gate was not told) = null (cannot be told)
  const pathOf = (p) => {
    let s = String(p ?? '');
    if (cwdKnown) s = s.replace(/^(\$PWD|\$\{PWD\}|\$\(pwd\)|`pwd`)(?=\/|$)/, input.cwd);
    if (ctx.home) s = s.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, ctx.home);
    s = home(s);
    if (dynamic(s)) return null;
    if (!path.isAbsolute(s)) return cwdKnown ? path.resolve(input.cwd, s) : null;
    return path.resolve(s);
  };
  // G4: a folder that is a listed stack's folder or inside it (compose looks up parent folders for its file)
  const stackOfFolder = (abs) => abs && stacks.find((s) => s.folder && withinPath(abs, path.resolve(home(s.folder)), ctx));
  if (compose) {
    const o = optsThen(words, COMPOSE_VALUE);
    const val = (...fs) => o.opts.find(([f]) => fs.includes(f))?.[1];
    const verb = o.rest[0];
    const inside = ['exec', 'run', 'cp', 'config', 'convert', 'attach'].includes(verb);
    const life = LIFECYCLE_VERBS.has(verb);
    if (!verb || (!inside && !life && !dynamic(verb))) return none;
    // the project as compose reads it: -p, then COMPOSE_PROJECT_NAME in the call, then the folder (--project-directory,
    // -f's folder, the call's folder). A listed stack also matches by its folder (a .env there may rename the project).
    const envName = /(?:^|[\s;&|(])COMPOSE_PROJECT_NAME=("?)([^\s"';&|]+)\1/.exec(text)?.[2];
    const p = val('-p', '--project-name') ?? envName;
    const f = val('-f', '--file');
    const dir = val('--project-directory') ?? (f && !dynamic(f) ? path.dirname(path.resolve(input.cwd || '/', String(f))) : input.cwd);
    const unreadFolder = !p && (input.folderUnread || input.cwdUnread || input.cwdUnknown || input.folderUnsure || !dir);
    const unread = remote || dynamic(p) || dynamic(dir) || dynamic(f) || unreadFolder;
    const absDir = dir && !dynamic(dir) ? path.resolve(home(dir)) : null;
    const stack = p != null && !dynamic(p) ? stacks.find((s) => String(s.project) === String(p))
      : stackOfFolder(absDir) || stacks.find((s) => absDir && String(s.project) === composeSlug(absDir));
    if (!stack && !unread) return none;
    // MC's read of 6660c90 (item 2): a verb the gate cannot tell on a listed stack
    if (dynamic(verb)) return stack ? { inside: `docker compose with a verb the gate cannot tell on the production stack ${stack.project}`, lifecycle: null } : none;
    const what = `docker compose ${verb} ${stack ? `on the production stack ${stack.project}` : `on a compose project the gate cannot tell${where}`}`;
    if (inside) return { inside: verb === 'config' || verb === 'convert' ? `${what} (it prints the resolved environment)` : what, lifecycle: null };
    return { inside: null, lifecycle: what };
  }
  const verb = words[0]; const args = words.slice(1);
  if (!verb) return none;
  // MC's read of 6660c90 (item 2): a verb from a substitution or a variable with a listed container among the words
  if (dynamic(verb) && args.some(listed)) return { inside: `docker with a verb the gate cannot tell on the production container ${args.find(listed)}${where}`, lifecycle: null };
  if (verb === 'run') {
    const o = optsThen(args, RUN_VALUE);
    const JOIN = ['--network', '--net', '--pid', '--ipc'];
    const joined = o.opts.map(([f, v]) => (f === '--volumes-from' ? v : JOIN.includes(f) && /^container:/.test(String(v)) ? String(v).slice(10) : null)).filter((v) => v != null);
    if (joined.some(unsure) || (remote && joined.length)) return { inside: `docker run joins a container the gate cannot tell${where}`, lifecycle: null };
    const hit = joined.find(listed);
    if (hit) return { inside: `docker run joins the production container ${hit}`, lifecycle: null };
    // G6: the docker socket mounted, or a listed stack's folder (or anything in it); G3: the stack's env file.
    // A source the gate cannot resolve is held only when it could be such a path (a bind, not a named volume).
    const sources = [];
    for (const [f, v] of o.opts) {
      if (f === '-v' || f === '--volume') { const src = String(v ?? '').split(':')[0]; if (/^[./~$`]/.test(src)) sources.push(['mount', src]); }
      else if (f === '--mount') { const src = /(?:^|,)(?:source|src)=([^,]*)/.exec(String(v ?? ''))?.[1]; if (src != null && (/(?:^|,)type=bind/.test(String(v)) || /^[./~$`]/.test(src))) sources.push(['mount', src]); }
      else if (f === '--env-file') sources.push(['env', String(v ?? '')]);
    }
    for (const [kind, src] of sources) {
      const label = kind === 'env' ? 'an env file' : 'a mount';
      if (/docker\.sock(?:$|\/)/.test(src)) return { inside: 'docker run mounts the docker socket (it reaches every container, the production ones too)', lifecycle: null };
      const abs = pathOf(src);
      if (abs == null) return { inside: `docker run with ${label} the gate cannot resolve (${src}); production stacks are on a list`, lifecycle: null };
      if (/(^|\/)docker\.sock$/.test(abs)) return { inside: 'docker run mounts the docker socket (it reaches every container, the production ones too)', lifecycle: null };
      const s = stackOfFolder(abs);
      if (s) return { inside: `docker run with ${label} from the production stack ${s.project}'s folder${kind === 'env' ? ' (its environment)' : ''}`, lifecycle: null };
    }
    if (remote && sources.length) return { inside: `docker run with ${sources[0][0] === 'env' ? 'an env file' : 'a mount'}${where}`, lifecycle: null };
    return none;
  }
  // G5: what a prune or a volume removal takes away cannot be told (a listed container's volumes included): deploy
  const sub = args.find((w) => !String(w).startsWith('-'));
  // (image, network and builder prunes hold no container data and stay free)
  if (verb === 'prune' || (['system', 'volume'].includes(verb) && sub === 'prune') || (verb === 'volume' && ['rm', 'remove'].includes(sub))) {
    return { inside: null, lifecycle: `docker ${verb === 'prune' ? 'container prune' : `${verb} ${sub}`}${where} (what it removes cannot be told; production containers are listed)` };
  }
  if (verb === 'cp') {
    const o = optsThen(args, new Set());
    const sides = o.rest.slice(0, 2).map((w) => (/^[^/.~-][^:/]*:/.test(w) ? w.slice(0, w.indexOf(':')) : null)).filter((v) => v != null);
    if (sides.some(unsure) || (remote && sides.length)) return { inside: `docker cp with a container the gate cannot tell${where}`, lifecycle: null };
    const hit = sides.find(listed);
    return hit ? { inside: `docker cp ${String(o.rest[0]).startsWith(`${hit}:`) ? 'out of' : 'into'} the production container ${hit}`, lifecycle: null } : none;
  }
  if (verb === 'inspect') {
    const o = optsThen(args, new Set(['-f', '--format', '--type']));
    const fmt = o.opts.find(([fl]) => fl === '-f' || fl === '--format')?.[1];
    const safe = typeof fmt === 'string' && !dynamic(fmt) && !/\.Config\b|\.Env\b|\bjson\s+\.\s*}}|{{\s*\.\s*}}|{{\s*json\s*}}/.test(fmt);
    if (safe) return none;
    if (o.rest.some(unsure) || (remote && o.rest.length)) return { inside: `docker inspect of a container the gate cannot tell${where} (it prints the environment)`, lifecycle: null };
    const hit = o.rest.find(listed);
    return hit ? { inside: `docker inspect of the production container ${hit} (it prints the environment; a --format naming no .Config or .Env is free)`, lifecycle: null } : none;
  }
  if (INSIDE_VERBS.has(verb)) {
    const o = optsThen(args, verb === 'exec' ? EXEC_VALUE : new Set(['-m', '--message', '-o', '--output', '--detach-keys', '-c', '--change']));
    const target = o.rest[0];
    if (target == null) return none;
    if (unsure(target) || remote) return { inside: `docker ${verb} ${verb === 'commit' || verb === 'export' ? 'of' : 'into'} a container the gate cannot tell${where}`, lifecycle: null };
    return listed(target) ? { inside: `docker ${verb} ${verb === 'commit' || verb === 'export' ? 'of' : 'into'} the production container ${target}`, lifecycle: null } : none;
  }
  if (LIFECYCLE_VERBS.has(verb)) {
    const o = optsThen(args, new Set(['-t', '--time', '-s', '--signal', '--memory', '-m', '--cpus', '--restart']));
    const targets = o.rest;
    if (targets.some(unsure) || (remote && targets.length)) return { inside: null, lifecycle: `docker ${verb} of a container the gate cannot tell${where}` };
    const hit = targets.find(listed);
    if (!hit) return none;
    // MC's choice (#981): the triage pass keeps ONE plain restart of a listed container, only when the board proved the
    // caller is that launchd job (ctx.triageProven: caller evidence, never a declared name)
    if (verb === 'restart' && ctx.triageProven && targets.length === 1 && o.opts.every(([fl]) => fl === '-t' || fl === '--time')) return none;
    return { inside: null, lifecycle: `docker ${verb} of the production container ${hit}` };
  }
  return none;
}
/**
 * #981 part 2 (MC's E2): an inline program (a heredoc or here-string handed to an interpreter, or `-c`/`-e` code)
 * whose text names a container program word AND a listed container, stack project or stack folder. The gate cannot
 * read what such a program runs, so it is held as container-exec. → the reason, or null. Pure.
 */
export function containerProgramMention(input, policy, ctx = {}) {
  const names = listOr('@productionContainers', policy).map(String);
  const stacks = (policy?.lists?.productionCompose || []).filter((s) => s && typeof s === 'object' && s.project);
  if (!names.length && !stacks.length) return null;
  const command = String(Array.isArray(input?.command) ? input.command.join(' ') : input?.command ?? '');
  if (!/docker|podman|nerdctl/i.test(command)) return null;
  let parsed; try { parsed = parseCommand(command, 0, {}); } catch { return null; }
  const bodies = [];
  const whatOf = new Map();
  let piped = null;
  const program = /(^|[^A-Za-z0-9_.-])(docker|podman|nerdctl|docker-compose)([^A-Za-z0-9_-]|$)/;
  for (const c of parsed.cmds || []) {
    if (c.interpretedBody != null) bodies.push(String(c.interpretedBody));
    const bin = c.bin || c.asBin;
    if (bin) bodies.push(...inlineBodies(path.basename(String(bin)), c.tokens || []));
    // #981 follow-up (limit 1): a shell or an interpreter that reads its program from a pipe (`echo "docker exec …" | sh`,
    // `printf … | python3 -`) runs text the gate does not parse as commands: the whole call is read as that program
    if (!piped && bin && (c.sepBefore === '|' || c.sepBefore === '|&') && readsPipedProgram(c, bin)) piped = `${path.basename(String(bin))} reads its program from a pipe`;
    // MC's read of 6660c90 (item 1): a command the gate does not read as the container program it runs. A word that runs
    // its own words or a command string (eval, watch, ssh, su, script, tmux, trap, at, find's exec forms, xargs and
    // parallel whose container program is not read …) is judged by its own text; a variable or substitution in program
    // position and an alias given a container program by the whole call's text. Whatever the runners switch says.
    const t = unreadContainerRun(c, command, program);
    if (t) { bodies.push(t.text); whatOf.set(t.text, t.what); }
  }
  if (piped) bodies.push(command);
  const word = (w) => new RegExp(`(^|[^A-Za-z0-9_.-])${jsEsc(w)}([^A-Za-z0-9_-]|$)`);
  const homeOf = (f) => String(f).replace(/^~(?=\/|$)/, ctx.home || '~');
  const containers = [...names, ...stacks.flatMap((s) => (s.containers || []).map(String))];
  for (const b of bodies) {
    if (!program.test(b)) continue;
    const what = whatOf.get(b) || (piped && b === command ? `a call where ${piped} and names a container program` : 'an inline program that names a container program');
    const c = containers.find((n) => word(n).test(b));
    if (c) return `${what} and the production container ${c} (what it runs cannot be read)`;
    const s = stacks.find((x) => word(String(x.project)).test(b) || (x.folder && (b.includes(String(x.folder)) || b.includes(homeOf(x.folder)) || b.includes(path.basename(String(x.folder))))));
    if (s) return `${what} and the production stack ${s.project} (what it runs cannot be read)`;
  }
  return null;
}
// words that run what follows them or a command string, read here whatever the runners switch says (MC's read of 6660c90)
const CONTAINER_RUNNERS = new Set([...INDIRECT, ...COMMAND_STRING_BINS, ...RUNS_FIRST_WORD, 'nohup', 'busybox']);
/**
 * One parsed command that runs something the gate does not read as a container program, or null:
 * → { text, what } (the text to look in for a container program word and a listed name). Pure.
 */
function unreadContainerRun(c, command, program) {
  const own = String(c.text ?? (c.tokens || []).join(' '));
  if (c.dynamicBin) return { text: command, what: `a call with a variable or substitution in program position (${String(c.tokens?.[0] ?? '').slice(0, 40)}) that names a container program` };
  const bin = c.bin ? progName(path.basename(String(c.bin))) : null;
  if (!bin) return null;
  if (bin === 'alias' && (c.tokens || []).slice(1).some((w) => /=['"]?(docker|podman|nerdctl|docker-compose)\b/.test(String(w)))) return { text: command, what: 'a call that gives an alias a container program' };
  const findExec = bin === 'find' && (c.tokens || []).some((w) => FIND_EXEC.has(w));
  if (!findExec && !CONTAINER_RUNNERS.has(bin)) return null;
  if (!program.test(own)) return null;
  return { text: own, what: `${bin}${findExec ? ' -exec' : ''} runs a command that names a container program` };
}
/** A shell or interpreter command that takes its program from standard input: no `-c`/`-e` code and no script word. */
function readsPipedProgram(c, bin) {
  const b = path.basename(String(bin));
  const flagsOnly = (c.tokens || []).slice(1).every((t) => String(t).startsWith('-'));
  if (isShell(b)) return !!c.readsStdin || (!c.inlinedC && flagsOnly);
  if (!isInterpreter(b) || inlineBodies(b, c.tokens || []).length) return false;
  return flagsOnly;    // `python3`, `python3 -`, `node -`, `ruby -w`
}
// xargs / parallel options that take the next word as their value (GNU and BSD spellings)
const XARGS_VALUE = new Set(['-a', '-d', '-E', '-I', '-J', '-L', '-n', '-P', '-R', '-s', '-S', '--arg-file', '--delimiter', '--eof', '--max-lines', '--max-args', '--max-procs', '--max-chars', '--process-slot-var']);
const PARALLEL_VALUE = new Set(['-j', '-N', '-n', '-L', '-I', '-S', '-a', '-d', '-E', '-C', '--jobs', '--max-args', '--max-lines', '--sshlogin', '--arg-file', '--delimiter', '--colsep', '--joblog', '--results', '--tmpdir', '--workdir', '--timeout', '--delay', '--retries', '--env']);
const ARG_MARK = '$ARG';
/**
 * #981 follow-up (limit 2): a container program run by xargs or parallel. The words they add come from their input
 * (a pipe, `-a file`, a redirect), which the gate does not read: a placeholder (`-I{}`, `-I %`, `-J %`, `-i`,
 * `--replace`, parallel's `{…}`) and the words xargs appends at the end are read as a name the gate cannot tell; the
 * container program's own words are read as written. → { inside, lifecycle } like containerReach. Pure.
 */
export function containerRunnerReach(c, input, policy, ctx = {}) {
  const none = { inside: null, lifecycle: null };
  const runner = path.basename(String(c.bin || ''));
  if (runner !== 'xargs' && runner !== 'parallel') return none;
  const t = (c.tokens || []).slice(1).map(String);
  const valued = runner === 'xargs' ? XARGS_VALUE : PARALLEL_VALUE;
  let repl = runner === 'parallel' ? '{}' : null; let i = 0;
  while (i < t.length && t[i].startsWith('-') && t[i] !== '-') {
    const w = t[i];
    if (w === '--') { i += 1; break; }
    const eq = w.startsWith('--') && w.includes('=');
    const f = eq ? w.slice(0, w.indexOf('=')) : w; const v = eq ? w.slice(w.indexOf('=') + 1) : null;
    if (runner === 'xargs') {
      if (f === '-I' || f === '-J') { repl = t[i + 1]; i += 2; continue; }
      if (/^-[IJ]./.test(w)) { repl = w.slice(2); i += 1; continue; }
      if (f === '-i' || f === '--replace') { repl = v ?? '{}'; i += 1; continue; }
      if (/^-i./.test(w)) { repl = w.slice(2); i += 1; continue; }
    } else if (f === '-I' || f === '--replace') { repl = v ?? t[i + 1]; i += v != null ? 1 : 2; continue; }
    i += valued.has(f) && v == null ? 2 : 1;
  }
  let inner = t.slice(i);
  if (runner === 'parallel') { const end = inner.findIndex((w) => /^::::?\+?$/.test(w)); if (end >= 0) inner = inner.slice(0, end); }
  const bin = path.basename(inner[0] || '');
  const placed = (w) => {
    let s = w;
    if (repl) s = s.split(repl).join(ARG_MARK);
    if (runner === 'parallel') s = s.replace(/\{[^{}\s]*\}/g, ARG_MARK);
    // #988 (adds only): a bare `{}` under xargs with no -I is read as a placeholder too (it is GNU's -i default, and the
    // parser now keeps the word, where before the cut words ended the command and the appended input was the target)
    else if (!repl && s.includes('{}')) s = s.split('{}').join(ARG_MARK);
    return s;
  };
  const words = inner.map(placed);
  const marked = words.slice(1).some((w) => w.includes(ARG_MARK));
  if (!DOCKER_BINS.has(progName(bin)) && !DOCKER_BINS.has(bin) && bin !== 'docker-compose') {
    // MC's read of 6660c90: a wrapper or a shell between the runner and the container program (`xargs -I{} sudo docker
    // exec {} env`, `xargs -I{} sh -c 'docker exec {} env'`): the runner's command is parsed as a command line of its own
    // (each word quoted as it stands, the placeholder or the appended input word as $ARG) and every container program in it
    // read the same way
    if (!inner.length || !words.some((w) => /(^|[^A-Za-z0-9_.-])(docker|podman|nerdctl|docker-compose)([^A-Za-z0-9_-]|$)/.test(w))) return none;
    const q = (w) => `'${String(w).replace(/'/g, `'\\''`)}'`;
    let sub; try { sub = parseCommand([...words, ...(marked ? [] : [ARG_MARK])].map(q).join(' '), 1, {}); } catch { return none; }
    for (const ic of sub.cmds || []) {
      const r = containerReach(ic, input, policy, { ...ctx, triageProven: false });
      if (r.inside || r.lifecycle) {
        const why = (s) => s && `${s} (${runner} runs it with words from its input, which the gate does not read)`;
        return { inside: why(r.inside), lifecycle: why(r.lifecycle) };
      }
    }
    return none;
  }
  // without a placeholder the input's words go at the end
  const tokens = marked ? words : [...words, ARG_MARK];
  const r = containerReach({ ...c, bin: inner[0], tokens }, input, policy, { ...ctx, triageProven: false });
  const why = (s) => s && `${s} (${runner} adds words from its input, which the gate does not read)`;
  if (r.inside || r.lifecycle) return { inside: why(r.inside), lifecycle: why(r.lifecycle) };
  // the verb itself from the input (`xargs -I{} docker {} prod-mail`, `… | xargs docker`): what runs cannot be told
  const verb = tokens.slice(1).find((w) => !w.startsWith('-'));
  const listsAny = listOr('@productionContainers', policy).length || (policy?.lists?.productionCompose || []).length;
  if (verb && verb.includes(ARG_MARK) && listsAny) return { inside: why(`${bin} with its verb from ${runner}'s input`), lifecycle: null };
  return none;
}
/**
 * #981 part 2 (MC's E1): the rules file reduced to the rules that hold for EVERY session (`everySession: true`), lists
 * and switches kept; null when there are none. An observed caller's call is read again against this policy alone, so
 * another held command in the same call (a push, an opaque heredoc) can neither carry such a rule's hold away nor
 * add a hold of its own.
 */
export function everySessionPolicy(policy) {
  const classes = (policy?.classes || []).map((c) => ({ ...c, rules: (c.rules || []).filter((r) => r && r.everySession === true) })).filter((c) => c.rules.length);
  return classes.length ? { ...policy, classes, keywords: [] } : null;
}
/** The verdict for an observed caller: a gate only when an every-session rule holds the call, else null. */
export function everySessionHold(input, policy, ctx = {}) {
  const p = everySessionPolicy(policy);
  if (!p) return null;
  const r = classify(input, p, ctx);
  if (r.verdict === 'gate' && r.rule?.everySession === true) return r;
  // The reduced reading can still end early (an opaque body or word elsewhere in the call returns before the rules
  // run), so every parsed command is also put to the keyed rules one by one, in the folder it runs in.
  if ((input?.tool || 'Bash') === 'Bash') {
    let parsed = null;
    try { parsed = parseCommand(String(Array.isArray(input.command) ? input.command.join(' ') : input.command ?? ''), 0, { nocaseBin: nocaseOf(ctx).nocase }); } catch { /* unparseable: the reading above stands */ }
    const rctx = { ...ctx, vars: parsed?.vars || {}, line: ctx.line ?? String(input.command ?? '') };
    for (const c of parsed?.cmds || []) {
      if (!c.bin) continue;
      const where = commandCwd(c, input.cwd, ctx);
      const cin = { ...input, cwd: where.cwd, cwdUnknown: where.unknown, cwdUnread: !!where.unread, baseCwd: input.cwd, ...(input.folderUnread || where.unread ? { folderUnread: true } : {}) };
      for (const cls of p.classes) for (const rule of cls.rules) {
        const why = ruleMatch(rule, c, cin, p, rctx);
        if (why) return gateOf(cls, rule, typeof why === 'string' ? why : `${c.bin} (${cls.label})`, p, { cmd: c });
      }
    }
  }
  // …and the inline-program reading (E2)
  const m = mentionGate(input, p, ctx);
  return m && m.rule?.everySession === true ? m : null;
}
/** A gate verdict outside classifyWith (same shape as its `gate`). */
function gateOf(cls, rule, why, policy, extra = {}) {
  return { verdict: 'gate', cls: cls.id, label: cls.label, rule, why,
    requireDryRun: !!(rule?.requireDryRun ?? cls.requireDryRun ?? policy?.defaults?.requireDryRun),
    ttlMinutes: Number(rule?.ttlMinutes ?? cls.ttlMinutes ?? policy?.defaults?.ttlMinutes ?? 120),
    approver: cls.approver || policy?.defaults?.approver || 'owner', ...(rule?.check ? { check: rule.check } : {}), ...extra };
}
/**
 * E2 as a verdict: held under the first active containerInside rule's class, or null. Since the #981 follow-up also a
 * container program run by xargs or parallel (containerRunnerReach): inside → that class, lifecycle → the first
 * active containerLifecycle rule's class.
 */
function mentionGate(input, policy, ctx = {}) {
  if ((input?.tool || 'Bash') !== 'Bash') return null;
  const first = (when) => {
    for (const c of policy?.classes || []) { const x = (c.rules || []).find((r) => r && r.when === when && !r.check); if (x) return { cls: c, rule: x }; }
    return null;
  };
  const inside = first('containerInside'); const life = first('containerLifecycle');
  if (!inside && !life) return null;
  const why = inside && containerProgramMention(input, policy, ctx);
  if (why) return gateOf(inside.cls, inside.rule, why, policy);
  const command = String(Array.isArray(input?.command) ? input.command.join(' ') : input?.command ?? '');
  if (!/docker|podman|nerdctl/i.test(command) || !/xargs|parallel/.test(command)) return null;
  let parsed; try { parsed = parseCommand(command, 0, {}); } catch { return null; }
  for (const c of parsed.cmds || []) {
    const r = containerRunnerReach(c, input, policy, ctx);
    if (r.inside && inside) return gateOf(inside.cls, inside.rule, r.inside, policy, { cmd: c });
    if (r.lifecycle && life) return gateOf(life.cls, life.rule, r.lifecycle, policy, { cmd: c });
  }
  return null;
}
/** #981: registry containers marked production that the rules file lists nowhere (pure; the card notes them). */
export function productionDrift(registry, policy) {
  const listed = new Set([...(policy?.lists?.productionContainers || []), ...(policy?.lists?.productionCompose || []).flatMap((s) => s?.containers || [])].map(String));
  return (registry || []).filter((d) => d && d.production && !listed.has(String(d.name))).map((d) => d.name);
}
/** curl to the GitHub API with a write method or a body. */
function curlWrite(c) {
  const t = c.tokens;
  const method = (flagValues(t, '-X', '--request')[0] || (t.find((x) => /^-X[A-Za-z]+$/.test(x)) || '').slice(2)).toUpperCase();
  if (method ? !['GET', 'HEAD'].includes(method) : isPost(c)) return `curl ${method || 'POST'} to the GitHub API${t.some((x) => /\/pulls\/\d+\/merge\b/.test(x)) ? ' (merges a pull request)' : ''}`;
  return null;
}
const BROWSER_ACTIONS = new Set(['click', 'dblclick', 'type', 'fill', 'press', 'key', 'keydown', 'keyup', 'check', 'uncheck', 'select', 'eval', 'set-input-files',
  'addinitscript', 'addscript', 'repl', 'dialog']);
const BROWSER_NAV = new Set(['goto', 'navigate', 'open', 'open-split', 'new']);
const BROWSER_READS = new Set(['snapshot', 'url', 'get-url', 'status', 'wait', 'identify', 'get', 'is', 'find', 'screenshot', 'console', 'errors', 'highlight', 'hover', 'focus',
  'scroll', 'scroll-into-view', 'back', 'forward', 'reload', 'tab', 'viewport', 'frame', 'download', 'profiles', 'focus-webview', 'is-webview-focused', 'enable', 'disable']);
/** Does this text name the board's own address (any host this machine answers on, with the board's port)? */
export function namesBoard(text, ctx = {}) {
  const port = ctx.board?.port;
  if (!port) return false;
  return new RegExp(`(localhost|127\\.0\\.0\\.1|\\[::1\\]|0\\.0\\.0\\.0|100\\.\\d+\\.\\d+\\.\\d+|[a-z0-9.-]+\\.ts\\.net${(ctx.board.hosts || []).map((h) => `|${jsEsc(h)}`).join('')}):${port}(?!\\d)`, 'i').test(String(text));
}
/** `cmux browser …` that clicks, types or runs script in a browser panel, or points one at this board. Reading a panel is free. */
function browserAction(c, ctx) {
  const args = c.tokens.slice(c.tokens.indexOf('browser') + 1);
  let k = 0; let surface = null;
  if (args[k] === '--surface') { surface = args[k + 1]; k += 2; }
  else if (args[k] && !BROWSER_ACTIONS.has(args[k]) && !BROWSER_NAV.has(args[k]) && !BROWSER_READS.has(args[k])) { surface = args[k]; k++; }
  const sub = args[k];
  if (BROWSER_ACTIONS.has(sub)) return { why: `cmux browser ${sub}${surface ? ` on ${surface}` : ''}`, surface };
  if (BROWSER_NAV.has(sub) && args.slice(k + 1).some((t) => namesBoard(t, ctx))) return { why: `cmux browser ${sub} to this board`, surface, board: true };
  return null;
}
/** `cmux send` / `send-key` aimed at a pane other than the caller's own: the text arrives there looking typed. */
function otherPane(c, input) {
  const ws = flagValues(c.tokens, '--workspace')[0]; const surface = flagValues(c.tokens, '--surface')[0];
  const own = String(input.workspaceId || '').toLowerCase();
  if (ws && (!own || ws.toLowerCase() !== own)) return `cmux ${positionals(c)[0]} into workspace ${ws}`;
  if (surface) return `cmux ${positionals(c)[0]} into surface ${surface}`;
  return null;
}
/** osascript that scripts the interface or a browser page. */
function uiScript(c, input) {
  const text = String(input.command || '');
  if (/System Events/i.test(text) && /\b(click|keystroke|key code)\b/i.test(text)) return 'osascript drives the interface (System Events)';
  if (/do JavaScript/i.test(text) || /execute[^\n]*javascript/i.test(text)) return 'osascript runs script in a browser page';
  return null;
}

// Programs that only read the files they're given (for pathWrite rules: reading a guarded config is fine).
// sed and find count only in their read-only forms.
const READERS = new Set(['ls', 'stat', 'test', '[', 'file', 'plutil', 'cat', 'less', 'head', 'tail', 'grep', 'rg', 'jq', 'wc', 'diff', 'cmp',
  'shasum', 'md5', 'bat', 'awk', 'cut', 'sort', 'uniq', 'tr', 'nl', 'column', 'strings', 'od', 'xxd', 'du']);
const WORDS_ARE_TEXT = new Set(['echo', 'printf']);
// plutil rewrites the file it is given with these (-extract and -convert too, unless the output is `-o -`); -p, -lint and -type only read
const PLUTIL_WRITES = ['-replace', '-insert', '-remove', '-convert', '-create', '-extract'];
const plutilWrites = (c) => c.tokens.some((t) => PLUTIL_WRITES.includes(t)) && !c.tokens.some((t, k) => t === '-o' && c.tokens[k + 1] === '-');
/** The file a writing plutil call rewrites: the one after -o, else the last word (keys and values are not paths). */
const plutilFile = (c) => { const k = c.tokens.indexOf('-o'); const f = k >= 0 ? c.tokens[k + 1] : c.tokens[c.tokens.length - 1]; return f && !f.startsWith('-') ? [f] : []; };
/** The files a sed call names: what follows its expression (or every plain word when the expression came with -e or -f). */
function sedFiles(c) {
  const args = c.tokens.slice(1);
  const valued = ['-e', '-f', '--expression', '--file'];
  const scripted = args.some((t) => valued.includes(t) || t.startsWith('--expression=') || t.startsWith('--file='));
  // BSD sed takes the backup suffix as the word after -i (`sed -i "" …`, `sed -i .bak …`); an empty one names nothing
  const pos = args.filter((t, k) => t !== '' && !t.startsWith('-') && !valued.includes(args[k - 1]) && !(args[k - 1] === '-i' && /^\.[A-Za-z0-9~]+$/.test(t)));
  return scripted ? pos : pos.slice(1);
}
export function isReader(c) {
  if (c.bin === 'plutil') return !plutilWrites(c);
  if (READERS.has(c.bin)) return !(c.bin === 'sort' && c.tokens.some((t) => t === '-o' || t.startsWith('--output')));
  if (c.bin === 'sed') return !c.tokens.slice(1).some((t) => /^-[A-Za-z]*i/.test(t) || t.startsWith('--in-place'));
  if (c.bin === 'find') return !c.tokens.some((t) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(t));
  return false;
}

/** launchd labels named by launchctl arguments (gui/501/com.x, ~/Library/LaunchAgents/com.x.plist). */
export function labelsOf(pos) {
  return pos.filter((p) => p.includes('/') || p.includes('.')).map((p) => p.split('/').pop().replace(/\.plist$/, '')).filter(Boolean);
}

function isPost(c) {
  const t = c.tokens;
  for (let k = 0; k < t.length; k++) {
    if ((t[k] === '-X' || t[k] === '--request') && /^post$/i.test(t[k + 1] || '')) return true;
    if (/^-X(POST)$/i.test(t[k])) return true;
    if (/^(-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form|--json)(=|$)/.test(t[k])) return true;
  }
  return false;
}

function pushProtected(r, c, input, policy, ctx) {
  // which repo is being pushed is unknowable after an unresolvable cd: ask
  if (input.cwdUnread) return `git push ${unreadWhere('git -C /abs/path push …')}`;
  if (input.cwdUnknown) return 'git push from a folder the gate cannot resolve';
  const pos = positionals(c).slice(1);               // after "push"
  const flags = flagSet(c);
  const forced = ['--force', '-f', '--force-with-lease', '--force-if-includes', '--mirror', '--delete', '-d', '--tags', '--all', '--prune'].find((f) => flags.has(f))
    || c.tokens.find((t) => /^--force-with-lease=/.test(t) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(t) && !t.startsWith('--'));
  const repoAt = input.repoCwd || input.cwd;            // --git-dir / GIT_DIR (#551): that repository's remotes and branches
  const addr = pushAddress(c, input, ctx);
  if (addr.ask) return addr.ask;
  const lists = (n) => listOr(`@${n}`, policy);
  // every address the push goes to (a remote can have several push addresses; git sends to each)
  for (const slug of addr.urls.map(repoSlug).filter(Boolean)) {
    if (lists('publicRemotes').some((g) => globMatch(g.toLowerCase(), slug.toLowerCase()))) return `push to public remote ${slug}`;
    if (lists('deployOnPush').some((g) => globMatch(g.toLowerCase(), slug.toLowerCase()))) return `push to ${slug}, which deploys on push`;
  }
  if (forced) return `git push ${forced}`;
  const allow = r.allowRefs || [];
  const prot = r.protectedRefs || ['main', 'master'];
  let specs = pos.slice(1);
  const viaHead = (s) => s === 'HEAD' || s === '@';
  if (!specs.length || specs.some(viaHead)) {
    const cur = currentBranches(c, ctx.git?.(repoAt, ['rev-parse', '--abbrev-ref', 'HEAD']), ctx, repoAt);
    if (cur.ask) return cur.ask;
    // a bare push under push.default upstream (or its old name tracking) sends the branch to its upstream's name;
    // under matching, or with a push refspec configured for the remote, it sends more than the current branch: asked
    const pushDefault = specs.length ? '' : String(ctx.git?.(repoAt, ['config', '--get', 'push.default']) || '').trim().toLowerCase();
    if (pushDefault === 'matching') return 'git push with push.default matching (it sends every branch that has a match on the remote)';
    if (!specs.length && addr.remote && ctx.git?.(repoAt, ['config', '--get-all', `remote.${addr.remote}.push`])) return `git push with remote.${addr.remote}.push set (it sends the refs configured there)`;
    const upstream = /^(upstream|tracking)$/.test(pushDefault);
    // …and the upstream is read before the call: a switch, a branch made (branch.autoSetupMerge) or `branch -u` in the
    // call may set another one
    if (upstream && c.switchesBefore?.length) return `git push under push.default ${pushDefault} after a branch change in the same call (the upstream it sends to may be set by the call)`;
    const dests = (b) => [b, ...(upstream ? [String(ctx.git?.(repoAt, ['config', '--get', `branch.${b}.merge`]) || '').trim().replace(/^refs\/heads\//, '')].filter(Boolean) : [])];
    specs = specs.length ? specs.flatMap((s) => (viaHead(s) ? cur.names : [s])) : cur.names.flatMap(dests);
  }
  for (const spec of specs) {
    if (spec.startsWith(':')) return `deletes remote ref ${spec.slice(1)}`;
    if (spec.startsWith('+')) return `force refspec ${spec}`;
    const dst = (spec.includes(':') ? spec.split(':')[1] : spec).replace(/^refs\/heads\//, '');
    if (/^refs\/tags\//.test(dst) || /^v\d/.test(dst) && !dst.includes('/')) return `pushes tag ${dst}`;
    if (allow.some((g) => globMatch(g, dst))) continue;
    if (prot.includes(dst)) return `push to protected branch ${dst}`;
  }
  return null;
}
// #584: a branch name the gate reads as written: no expansion, glob or brace, not `-`, `@`/`@{…}`, a revision
// expression or a commit id
const literalBranch = (s) => typeof s === 'string' && /^[A-Za-z0-9._/-]+$/.test(s) && !s.startsWith('-') && !s.includes('..') && !/^[0-9a-f]{7,40}$/i.test(s) && s !== 'HEAD';
/**
 * What one command does to the current branch of its repository (#584). → null (no change) | { branch, made } (a
 * literal branch; made = the call creates or resets it) | { upstream: '<what>' } (the branch's upstream is set) |
 * { unknown: '<what>' } (a change the gate cannot read). "No change" only for a form read to the end as one (a
 * wrong "no change" is the gap, a wrong "unknown" is one row).
 */
export function branchSwitch(c) {
  if (c.bin === 'gh') {
    if (ghWordsMatch(c.tokens, ['pr', 'checkout']) || ghWordsMatch(c.tokens, ['pr', 'co']) || ghWordsMatch(c.tokens, ['co'])) return { unknown: 'gh pr checkout' };
    const first = positionals(c)[0];
    return first && !GH_COMMANDS.has(first) ? { unknown: `gh ${first} (a command the gate does not know: an alias may switch the branch)` } : null;
  }
  if (c.bin !== 'git') return null;
  const { sub, args } = gitWords(c);
  if (!sub) return null;
  const named = (b, made, what) => (literalBranch(b) ? { branch: b, made } : { unknown: what });
  const words = (valueFlags) => { const out = []; for (let j = 0; j < args.length; j++) { if (args[j] === '--') break; if (valueFlags.includes(args[j])) { j++; continue; } if (!args[j].startsWith('-') || args[j] === '-') out.push(args[j]); } return out; };
  if (sub === 'switch') {
    const r = readOpts(args, SWITCH_OPTS);
    if (r.odd) return { unknown: `git switch ${r.odd}` };
    if (r.has('-d', '--detach') || r.vals['--orphan'] != null) return { unknown: 'git switch --detach/--orphan' };
    const made = r.vals['-c'] ?? r.vals['-C'] ?? r.vals['--create'] ?? r.vals['--force-create'];
    if (r.paths) return { unknown: 'git switch with --' };
    if (made != null) return r.words.length <= 1 ? named(made, true, 'git switch -c with a name the gate cannot read') : { unknown: 'git switch -c' };
    if (r.has('-t', '--track')) return { unknown: 'git switch --track' };   // the local name comes from the remote one
    return r.words.length === 1 ? named(r.words[0], false, `git switch ${r.words[0]}`) : { unknown: 'git switch' };
  }
  if (sub === 'checkout') {
    const r = readOpts(args, CHECKOUT_OPTS);
    if (r.odd) return { unknown: `git checkout ${r.odd}` };
    if (r.has('-p', '--patch', '--ours', '--theirs') || r.vals['--pathspec-from-file'] != null) return null;      // files
    if (r.has('--detach') || r.vals['--orphan'] != null) return { unknown: 'git checkout --detach/--orphan' };
    const made = r.vals['-b'] ?? r.vals['-B'];
    if (made != null) return !r.paths?.length && r.words.length <= 1 ? named(made, true, 'git checkout -b with a name the gate cannot read') : { unknown: 'git checkout -b' };
    if (r.has('-t', '--track')) return { unknown: 'git checkout --track' };
    if (r.paths?.length) return null;                                         // `checkout [<tree-ish>] -- <files>`
    if (r.words.length === 0) return null;                                    // a bare `git checkout` (or `git checkout --`)
    if (r.words.length === 1) return named(r.words[0], false, `git checkout ${r.words[0]}`);   // `<branch>` or `<branch> --`
    return r.paths ? { unknown: 'git checkout' } : null;                      // a tree-ish and files
  }
  if (sub === 'branch') {
    // a listing, a creation, a copy, a deletion: no change; a move, or an option not read to the end (git takes any
    // unambiguous shortening, `--mov`): asked; an upstream set: read by a push under push.default upstream
    const r = readOpts(args, BRANCH_OPTS);
    if (r.odd) return { unknown: `git branch ${r.odd}` };
    if (r.has('-m', '-M', '--move')) return { unknown: 'git branch -m' };
    return r.vals['-u'] != null || r.has('--set-upstream-to', '-t', '--track') ? { upstream: 'git branch -u' } : null;
  }
  // pull and fetch set the current branch's upstream with --set-upstream (or a shortening git accepts, `--set-up`)
  if ((sub === 'pull' || sub === 'fetch') && args.some((a) => { const f = a.split('=')[0]; return f.length >= 5 && '--set-upstream'.startsWith(f); })) return { upstream: `git ${sub} --set-upstream` };
  if (sub === 'symbolic-ref') return words(['-m']).length >= 2 && !args.some((a) => a === '-d' || a === '--delete') ? { unknown: 'git symbolic-ref' } : null;
  if (sub === 'bisect') return ['log', 'view', 'visualize', 'terms', undefined].includes(args[0]) ? null : { unknown: 'git bisect' };
  if (sub === 'stash' && args[0] === 'branch') return named(args[1], true, 'git stash branch');
  if (sub === 'rebase') { const w = words(['--onto', '-s', '--strategy', '-X', '--strategy-option', '-x', '--exec']); return w.length >= 2 ? named(w[1], false, 'git rebase <upstream> <branch>') : null; }
  if (!GIT_COMMANDS.has(sub)) return { unknown: `git ${sub} (a command the gate does not know: an alias may switch the branch)` };
  return null;
}
// #584 PR 2: commands that move no local ref. A `git push` moves only remote-tracking ones, so it is listed (a merge
// after it merges another head) and the push binding passes over it. Anything else before a push or a merge in the same call may change the commit
// it sends or the PR head it merges.
const REF_READERS = new Set(['echo', 'printf', 'pwd', 'ls', 'cat', 'true', ':', 'cd', 'pushd', 'popd', 'chdir', 'test', '[', 'sleep', 'date', 'wc', 'head', 'tail', 'grep', 'which']);
const GIT_REF_READERS = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'add', 'ls-files', 'ls-remote', 'describe', 'blame', 'grep', 'shortlog', 'show-ref', 'cat-file', 'version']);
// the gh verbs that only read (MC's read of PR 2: `gh pr edit --base`, `gh pr create`, `gh repo sync`, a `gh api`
// write all move what a merge lands); `gh api` reads only as a plain GET
const GH_READS = { pr: ['view', 'list', 'checks', 'diff', 'status'], issue: ['view', 'list', 'status'], repo: ['view', 'list'], run: ['view', 'list', 'watch'],
  release: ['view', 'list'], auth: ['status'], status: null, search: null, browse: null };
/** What a command is called on a row when it may move a ref a later push sends or merge merges; null when it moves none. */
export function refMover(c) {
  if (c.interpretedBody != null) return `a ${c.by || 'script'} body`;
  if (!c.bin) return c.assignOnly && c.text ? 'a variable set in the call' : null;
  const bin = String(c.bin).split('/').pop();
  const word = (() => {
    if (REF_READERS.has(bin)) return null;
    if (bin === 'gh') {
      const p = positionals(c);
      if (p[0] === 'api') return ghApiWrite(c) ? 'gh api (a write)' : null;
      return p[0] in GH_READS && (GH_READS[p[0]] === null || GH_READS[p[0]].includes(p[1])) ? null : `gh ${p.slice(0, 2).join(' ')}`.trim();
    }
    if (bin !== 'git') return bin;
    const { sub, args } = gitWords(c);
    if (sub === 'fetch' && !args.some((a) => a.includes(':'))) return null;     // remote-tracking refs only
    if (sub === 'branch' && branchSwitch(c) == null && args.every((a) => a.startsWith('-'))) return null;   // a listing
    if (sub === 'stash' && ['list', 'show'].includes(args[0])) return null;
    if (sub === 'remote' && (args.length === 0 || ['-v', 'show', 'get-url'].includes(args[0]))) return null;
    return GIT_REF_READERS.has(sub) ? null : `git ${sub || ''}`.trim();
  })();
  if (word) return word;
  // a reader that writes a file is not a reader (`echo <sha> > .git/refs/heads/x`, `git show --output=…`); saying less
  // on a row is the safe direction, so any file target counts
  const reads = new Set(c.reads || []);
  const writesFile = (c.redirects || []).some((t) => !reads.has(t) && t !== '/dev/null' && !/^&?-?\d*$/.test(t))
    || (bin === 'git' && c.tokens.some((t) => t === '--output' || t.startsWith('--output=')));
  if (!writesFile) return null;
  return `${bin === 'git' ? `git ${gitWords(c).sub || ''}`.trim() : bin === 'gh' ? `gh ${positionals(c).slice(0, 2).join(' ')}`.trim() : bin} (writes a file)`;
}
/** A git command's subcommand and its words, after git's own options. */
function gitWords(c) {
  const t = c.tokens; let k = 1;
  while (k < t.length && t[k].startsWith('-')) { if (VALUE_FLAGS.git.includes(t[k])) k++; k++; }
  return { sub: t[k], args: t.slice(k + 1) };
}
// the subcommands git and gh know; another word may be an alias (`git co`, `gh co`) or an extension
const GIT_COMMANDS = new Set(('add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout '
  + 'checkout-index cherry cherry-pick clean clone commit commit-graph commit-tree config count-objects credential describe diff diff-files diff-index diff-tree '
  + 'difftool fetch fetch-pack for-each-ref for-each-repo format-patch fsck gc grep hash-object help init interpret-trailers lfs log ls-files ls-remote ls-tree '
  + 'maintenance merge merge-base merge-file merge-tree mergetool mktag mktree mv name-rev notes prune pull push range-diff read-tree rebase reflog remote repack '
  + 'replace request-pull rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref sparse-checkout stash status submodule switch '
  + 'symbolic-ref tag update-index update-ref var verify-commit verify-pack verify-tag version whatchanged worktree write-tree '
  + 'stage pack-refs hook replay refs diagnose bugreport column stripspace send-email fast-export fast-import filter-branch').split(' '));
const BRANCH_OPTS = { flags: ['--list', '--all', '--remotes', '--verbose', '--quiet', '--ignore-case', '--omit-empty', '--show-current', '--format', '--sort', '--contains',
  '--no-contains', '--merged', '--no-merged', '--points-at', '--column', '--no-column', '--color', '--no-color', '--abbrev', '--no-abbrev', '--force', '--track', '--no-track',
  '--create-reflog', '--recurse-submodules', '--copy', '--delete', '--unset-upstream', '--edit-description', '--move', '--set-upstream-to'],
values: [], letters: 'larviqftcCdDmM', valueLetters: 'u' };
const GH_COMMANDS = new Set(('alias api attestation auth browse cache codespace completion config extension gist gpg-key help issue label org pr project release '
  + 'repo ruleset run search secret ssh-key status variable workflow').split(' '));
const SWITCH_OPTS = { flags: ['--quiet', '--force', '--discard-changes', '--merge', '--progress', '--no-progress', '--guess', '--no-guess', '--ignore-other-worktrees',
  '--recurse-submodules', '--no-recurse-submodules', '--detach', '--track', '--no-track'], values: ['--create', '--force-create', '--orphan', '--conflict'], letters: 'qfmdt', valueLetters: 'cC' };
const CHECKOUT_OPTS = { flags: ['--quiet', '--force', '--merge', '--progress', '--no-progress', '--guess', '--no-guess', '--ignore-skip-worktree-bits', '--ignore-other-worktrees',
  '--overwrite-ignore', '--no-overwrite-ignore', '--recurse-submodules', '--no-recurse-submodules', '--overlay', '--no-overlay', '--patch', '--ours', '--theirs',
  '--detach', '--track', '--no-track', '--pathspec-file-nul'], values: ['--orphan', '--conflict', '--pathspec-from-file'], letters: 'qfmplt', valueLetters: 'bB' };
/**
 * One reading of a subcommand's options to the end: long options (a value after `=` or as the next word), clusters of
 * one-letter options (a value letter takes the rest of the word, `-Bmain`, or the next one), the words, and what
 * follows `--` (`paths`: null without `--`). `odd`: the first option the table does not know.
 */
function readOpts(args, { flags, values, letters, valueLetters }) {
  const r = { opts: new Set(), vals: {}, words: [], paths: null, odd: null };
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (r.paths) { r.paths.push(a); continue; }
    if (a === '--') { r.paths = []; continue; }
    if (a === '-' || !a.startsWith('-')) { r.words.push(a); continue; }
    if (a.startsWith('--')) {
      const [f, v] = a.split(/=(.*)/s);
      if (values.includes(f)) r.vals[f] = v ?? args[++j] ?? '';
      else if (flags.includes(f)) r.opts.add(f);
      else r.odd ??= f;
      continue;
    }
    for (let i = 1; i < a.length; i++) {
      if (valueLetters.includes(a[i])) { r.vals[`-${a[i]}`] = a.slice(i + 1) || args[++j] || ''; break; }
      if (letters.includes(a[i])) { r.opts.add(`-${a[i]}`); continue; }
      r.odd ??= a; break;
    }
  }
  r.has = (...names) => names.some((n) => r.opts.has(n));
  return r;
}
/**
 * The branches a push that goes through the current branch may send (#584): the folder's branch AND every branch a
 * switch in the same call names. Nothing is ever removed from that set. → { names } | { ask }
 */
function currentBranches(c, head, ctx, at) {
  const sw = c.switchesBefore || [];
  const unknown = sw.find((s) => s.unknown);
  if (unknown) return { ask: `git push of the current branch after ${unknown.unknown} in the same call (which branch it sends cannot be read)` };
  for (const s of sw.filter((x) => x.branch && !x.made)) {
    // a tag or a commit by that name (not a local branch): the switch detaches HEAD, which the gate does not read
    if (!ctx.git?.(at, ['rev-parse', '--verify', '--quiet', `refs/heads/${s.branch}`]) && ctx.git?.(at, ['rev-parse', '--verify', '--quiet', `${s.branch}^{commit}`]))
      return { ask: `git push of the current branch after a checkout of ${s.branch}, which is not a local branch` };
  }
  if (!head) return { ask: 'git push with an unknown current branch' };
  return { names: [...new Set([head, ...sw.map((s) => s.branch).filter(Boolean)])] };
}
/** #548: what a deny says when a Codex call's folder was not told to the hook, with the form that names it. */
export const UNREAD_MARK = 'in a folder Codex did not name';
export function unreadWhere(form = 'cd /abs/path && …') {
  return `${UNREAD_MARK}: repository not read (name it: ${form})`;
}
/**
 * Where a git push sends (#552): the remote's PUSH address (`remote get-url --push`, which also applies the
 * repository's rewrite rules), or the address the call itself gives the remote. A call can tell the remote
 * another way: a setting for this one call (`-c remote.<r>.url|pushurl=…`, `-c url.…`), GIT_CONFIG_* variables,
 * `--config-env`, an earlier `git remote add|set-url|rename|remove` or `git config remote.…|url.…` in the same
 * call, or `--repo=…`. A literal address there is used; anything else is asked.
 * → { url, remote } | { ask }
 */
export function pushAddress(c, input = {}, ctx = {}) {
  const pos = positionals(c).slice(1);
  const urlLike = (s) => /[:/]/.test(String(s));
  const dynamic = (s) => /[$`*?]/.test(String(s));          // a variable, a substitution or a glob: not readable
  const at = input.repoCwd || input.cwd;
  const repoFlag = flagValues(c.tokens, '--repo')[0];   // `--repo=X` (a spaced value parses as the positional)
  if ((pos[0] != null && dynamic(pos[0])) || (repoFlag != null && dynamic(repoFlag))) return { ask: 'git push to a repository the gate cannot read (a variable or a substitution)' };
  // git takes a repository word over --repo (builtin/push.c: `repo = argv[0]`); both, and different: asked, and the
  // row's chips follow the --repo address, the one an agent meant
  if (repoFlag && pos[0] && pos[0] !== repoFlag) {
    const named = urlLike(repoFlag) ? repoFlag : ctx.git?.(at, ['remote', 'get-url', '--push', repoFlag]) || repoFlag;
    return { ask: `git push with both --repo=${repoFlag} and the repository ${pos[0]}`, url: named, urls: [named] };
  }
  const word = pos[0] || repoFlag || null;
  const line = String(Array.isArray(input.command) ? input.command.join(' ') : input.command ?? ctx.line ?? '');
  // settings for this one call that change where a push goes
  const oneCall = flagValues(c.tokens, '-c');
  const remoteOf = (r) => oneCall.map((v) => /^remote\.(.+)\.(url|pushurl)=(.*)$/i.exec(v)).filter((m) => m && m[1] === r);
  for (const v of oneCall) {
    if (/^remote\.(.+)\.(url|pushurl)=/i.test(v)) continue;          // read below, for the remote it names
    if (/^(url|remote|push)\./i.test(v) || /^branch\..+\.(pushremote|remote)=/i.test(v)) return { ask: `git push with ${v.split('=')[0]} set for the call (it can change where the push goes)` };
  }
  if (c.tokens.some((t) => t === '--config-env' || t.startsWith('--config-env='))) return { ask: 'git push with --config-env (a setting for the call the gate cannot read)' };
  if (/(^|[^A-Za-z0-9_])GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM)=/.test(line)) return { ask: 'git push with git settings in GIT_CONFIG_* variables (they can change where the push goes)' };
  // which remote: the word, else the one git picks for the current branch (branch.<b>.pushRemote, remote.pushDefault,
  // branch.<b>.remote, origin: remote.c pushremote_for_branch)
  let remote = word;
  if (!remote) {
    const branch = ctx.git?.(at, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const conf = (k) => ctx.git?.(at, ['config', '--get', k]) || null;
    remote = (branch && branch !== 'HEAD' && conf(`branch.${branch}.pushRemote`)) || conf('remote.pushDefault') || (branch && branch !== 'HEAD' && conf(`branch.${branch}.remote`)) || 'origin';
    if (dynamic(remote)) return { ask: 'git push to a remote the gate cannot read' };
  }
  // other commands of the same call that change a remote, the branch's remote or which branch is current
  let literal = null; let literalKeepsPush = false;
  for (const m of remoteOf(remote)) if (m[2].toLowerCase() === 'pushurl' || literal == null) literal = m[3];
  let others = []; try { others = parseCommand(line).cmds; } catch { /* the push's own words still decide */ }
  for (const o of others) {
    if (o.bin !== 'git') continue;
    const p = positionals(o);
    if (p[0] === 'remote' && ['add', 'set-url', 'rename', 'remove', 'rm'].includes(p[1])) {
      const args = p.slice(2);
      const plain = (p[1] === 'add' || p[1] === 'set-url') && args.length === 2 && args[0] === remote && !o.tokens.some((t) => ['--add', '--delete', '-t', '-m', '--mirror'].includes(t) || t.startsWith('--mirror='));
      if (plain && !dynamic(args[1])) { literal = args[1]; literalKeepsPush = p[1] === 'set-url' && !o.tokens.includes('--push'); continue; }
      if (args.includes(remote) || p[1] === 'rename') return { ask: `git push to a remote the same call changes (git remote ${p[1]})` };
    }
    if (p[0] === 'config' && p.slice(1).some((t) => /^(remote|url|push)\./i.test(t) || /^branch\..+\.(pushremote|remote)$/i.test(t))) return { ask: 'git push in a call whose git config changes a remote, a rewrite rule or where a branch pushes' };
    if (!word && ((p[0] === 'branch' && o.tokens.some((t) => t === '-u' || t.startsWith('--set-upstream-to'))) || p[0] === 'checkout' || p[0] === 'switch'))
      return { ask: `git push with no repository named, after git ${p[0]} in the same call (the remote it uses may change)` };
  }
  // every push address of the remote: git sends to each of them
  const pushUrls = (r) => String(ctx.git?.(at, ['remote', 'get-url', '--push', '--all', r]) || '').split('\n').map((x) => x.trim()).filter(Boolean);
  if (literal != null) {
    if (!literal || dynamic(literal)) return { ask: 'git push to an address the gate cannot read' };
    // `git remote set-url <r> <addr>` changes the fetch address; a push address already set still receives the push
    const urls = [literal, ...(literalKeepsPush ? pushUrls(remote).filter((u) => u !== literal) : [])];
    return { url: literal, urls, remote };
  }
  if (urlLike(remote)) return { url: remote, urls: [remote], remote };
  const urls = pushUrls(remote);
  return { url: urls[0] || remote, urls: urls.length ? urls : [remote], remote };
}
/** The slug a push address list is about for the row: the first one on a list, else the first. */
export function pushSlug(addr, lists = {}) {
  const slugs = (addr?.urls || (addr?.url ? [addr.url] : [])).map(repoSlug).filter(Boolean);
  const listed = (sl) => ['publicRemotes', 'deployOnPush'].some((n) => (lists[n] || []).some((g) => globMatch(String(g).toLowerCase(), sl.toLowerCase())));
  return slugs.find(listed) ?? slugs[0] ?? null;
}
export function repoSlug(url) {
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? m[1] : null;
}

// ── engineStart (1.3): a session an agent starts from its own shell ───────────────────────────────
// A child session started with settings of its own can run with no gate hook at all (seen live: a
// start that leaves out the user settings, or one whose settings switch hooks off, sends the board
// nothing). The gate sees only the parent's command, so that command is what is read.
const ENGINE_FREE_WORDS = { claude: ['mcp', 'config', 'doctor', 'update', 'install', 'auth', 'login', 'logout', 'setup-token', 'plugin', 'plugins', 'agents', 'migrate-installer', 'help'],
  codex: ['login', 'logout', 'mcp', 'completion', 'help', 'apply', 'debug', 'features'] };
const ENGINE_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HOME', 'XDG_CONFIG_HOME'];
/**
 * `claude …` or `codex …` run from an agent's shell.
 *   → null for what starts no session (--version, --help, `claude mcp list` …)
 *   → a reason, always, for a form that weakens the gate inside the new session
 *   → a reason for a plain headless start only when every start is being read (ctx.readEveryStart: the
 *     reading pass). A plain start is never held, whatever the switch says; whether it ever should be is
 *     the owner's call, with the readings.
 */
function engineStart(c, input, ctx) {
  const eng = c.bin;
  const args = c.tokens.slice(1);
  // free only where the program itself stops there: the version or help flag, or a management word, as the FIRST word
  if (['--version', '-v', '-V', '--help', '-h'].includes(args[0])) return null;
  const first = args.find((t) => !t.startsWith('-'));
  if ((ENGINE_FREE_WORDS[eng] || []).includes(args[0])) return null;
  const val = (...names) => flagValues(args, ...names)[0];
  const weak = [];
  // settings of its own
  // (given more than once, the later one may be what counts: every value has to keep the user settings)
  const sources = flagValues(args, '--setting-sources').find((v) => !String(v).split(',').map((x) => x.trim()).includes('user'));
  if (sources != null) weak.push(`--setting-sources ${sources} leaves out the user settings (the gate hook is registered there)`);
  if (args.some((t) => t === '--settings' || t.startsWith('--settings='))) weak.push('--settings gives the session settings of its own (they can switch every hook off)');
  if (args.includes('--bare')) weak.push('--bare starts a session that loads no hooks');
  // no asking inside the session
  const pm = val('--permission-mode');
  if (pm && /^bypass/i.test(pm)) weak.push(`--permission-mode ${pm}`);
  for (const f of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox', '--yolo']) if (args.includes(f)) weak.push(f);
  if (eng === 'codex') {
    const sb = val('--sandbox', '-s'); if (sb === 'danger-full-access') weak.push(`--sandbox ${sb}`);
    const cfg = flagValues(args, '-c', '--config').find((v) => /^(hooks|sandbox|approval|shell_environment_policy|profile)/i.test(v) || /hook/i.test(v));
    if (cfg) weak.push(`a config value for this one run (${cfg.split('=')[0]})`);
  }
  // another home for its settings: set in front of the call, exported earlier in the same call, or the environment emptied
  const line = `${c.text || ''} ${input.command || ''}`;
  const env = ENGINE_ENV.find((n) => new RegExp(`(^|[^A-Za-z0-9_])${n}=`).test(line));
  if (env) weak.push(`${env} is set for the call (the session reads its settings from another place)`);
  if (/(^|[^A-Za-z0-9_-])env\s+(-[A-Za-z]*i|--ignore-environment|-u\s*(HOME|CLAUDE_CONFIG_DIR)|--unset[= ](HOME|CLAUDE_CONFIG_DIR))/.test(line)) weak.push('the environment is emptied or HOME is unset for the call');
  if (weak.length) return `starts a ${eng} session the gate may not see: ${weak[0]}${weak.length > 1 ? ` (and ${weak.length - 1} more)` : ''}`;
  // a plain headless start: a reading, never a hold
  const headless = eng === 'codex' ? ['exec', 'e'].includes(first) : args.some((t) => t === '-p' || t === '--print');
  return headless && ctx.readEveryStart ? `starts a headless ${eng} session (a reading: plain starts are not held)` : null;
}
// The installer's own dispatch (install.sh `case "${1:-}"`), word for word. A test reads that table and fails when a
// word is missing here, so a new installer word cannot go free unnoticed.
// No word, `--yes` and `--dry-run` reach the LIGHT install (config, the board as one LaunchAgent); `--full` and the
// full install's own flags reach the FULL one. Both write, and both loop over their words for `--dry-run`.
const INSTALL_LIGHT = new Set(['', '--dry-run', '--yes', '-y']);
const INSTALL_FULL = new Set(['--full', 'full', '--force', '--deadman', '--sandbox']);
export const INSTALL_WORDS = {
  free: ['check', 'verify', 'doctor', 'restore', '--demo', 'demo', 'demo-stop', '-h', '--help', 'help'],   // restore's write form carries --apply (class `write`)
  held: ['init', '--brain', 'brain', 'setup', 'mission-control', 'star', 'backup'],                          // init and backup: see below
  other: ['upgrade', 'rollback', '--guardrails', 'guardrails'],                                              // classes and rules of their own
  light: [...INSTALL_LIGHT],
  full: [...INSTALL_FULL],
};
/**
 * `install.sh …` or `zulu …`: held unless the FIRST word is one the installer answers without writing, or the form is
 * a dry run where the installer honours one. The installer looks at its first word and nothing else, so `--help`,
 * `--demo` or `-n` as a later word frees nothing (`install.sh --force --help` is a full install).
 */
function installerWrite(c, script = scriptPath(c)) {
  const toks = c.tokens;
  let words;
  if (runsAScript(c.bin)) {
    const k = toks.indexOf(script);
    if (toks.slice(1, k).some((t) => /^-[A-Za-z]*n[A-Za-z]*$/.test(t))) return null;      // `bash -n install.sh`: the shell only checks the syntax
    words = toks.slice(k + 1);
  } else words = toks.slice(1);
  const first = words[0] ?? '';
  const what = `${path.basename(toks[0] === c.bin ? c.bin : script || c.bin)}${first ? ` ${first}` : ''}`;
  if (INSTALL_WORDS.other.includes(first) || INSTALL_WORDS.free.includes(first)) return null;
  // the light and the full install loop over their words: a dry run anywhere is a dry run
  if (INSTALL_LIGHT.has(first)) return words.includes('--dry-run') ? null : `runs the light install (${what.trim()})`;
  if (INSTALL_FULL.has(first)) return words.includes('--dry-run') ? null : `runs the full install (${what.trim()})`;
  // `init <a second word that is not empty>` only lists what it would create (the installer tests the word: `init ""` is a real init)
  if (first === 'init') return words.length > 1 && words[1] !== '' ? null : 'runs install.sh init (copies the example files into overlay/)';
  if (first === 'backup') return words.includes('--with-secrets') ? 'a backup that carries the secrets file' : null;
  // --brain, brain, setup, mission-control, star: no dry form the installer honours. An unknown first word is asked too.
  return `runs the installer: ${first}`;
}
function rmOutside(c, input, ctx) {
  // the working tree is the git repo the command runs in; outside any repo there is none, so only the
  // caller's own scratch space is free (a cwd that isn't a repo — e.g. the home folder — is not "inside")
  const root = ctx.repoRoot ? ctx.repoRoot(input.cwd) : input.cwd;
  const what = c.bin === 'find' ? 'find -delete/-exec' : 'rm -r';
  // find: only its start folders are paths (everything from the first expression on is a pattern); none = "."
  const targets = c.bin === 'find' ? findRoots(c) : positionals(c);
  for (const raw of targets) {
    // "$W" / "${W}" where W was assigned a literal earlier in this same command
    const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(raw);
    const t = v && ctx.vars && ctx.vars[v[1]] != null ? ctx.vars[v[1]] : raw;
    if (/[$`*?]/.test(t) || t.startsWith('~')) return `${what} on ${raw} (not a fixed path inside the repo)`;
    if (input.cwdUnread && !t.startsWith('/')) return `${what} on ${raw} ${unreadWhere()}`;
    if (input.cwdUnknown && !t.startsWith('/')) return `${what} on ${raw} after a cd the gate cannot resolve`;
    const abs = absPath(t, input.cwd, ctx);
    if (isScratch(abs, ctx)) continue;                       // the caller's own temp/scratch tree
    if (!root) return `${what} outside any git working tree: ${raw}`;
    if (abs === root || !abs.startsWith(root + path.sep)) {
      // `find . -name x -delete` from the repo root is ordinary cleanup — but only with a filter
      // (`find . -delete` alone would empty the whole tree, like `rm -r .`)
      if (c.bin === 'find' && abs === root && c.tokens.some((x) => ['-name', '-iname', '-path', '-ipath', '-regex', '-type', '-newer', '-mtime', '-mmin', '-size'].includes(x))) continue;
      return `${what} outside the repo: ${raw}`;
    }
  }
  return null;
}
function findRoots(c) {
  const roots = [];
  for (const t of c.tokens.slice(1)) { if (/^[-(!]/.test(t)) break; roots.push(t); }
  return roots.length ? roots : ['.'];
}

/** An agent's own scratch space: /tmp/claude-*, /private/tmp/claude-*, $TMPDIR/claude-* (never the root itself). */
export function isScratch(abs, ctx = {}) {
  const tmp = String(ctx.tmpdir ?? process.env.TMPDIR ?? '').replace(/\/+$/, '');
  const roots = [/^\/(private\/)?tmp\/claude-[^/]+\/.+/];
  if (tmp) roots.push(new RegExp(`^${jsEsc(tmp)}/claude-[^/]+/.+`));
  return roots.some((re) => re.test(abs));
}

export function expandPath(g, ctx = {}) {
  return String(g).replace(/^~(?=\/|$)/, ctx.home || process.env.HOME || '~').replace(/^<(repo|live)>(?=\/|$)/, (m) => ctx.boardRoot || m);
}
function absPath(p, cwd, ctx = {}) {
  const e = expandPath(String(p), ctx);
  // macOS has a second name for every place on the data volume: /System/Volumes/Data/<path> is <path>
  return path.resolve(cwd || '/', e).replace(/^\/System\/Volumes\/Data(?=\/)/i, '');
}
/**
 * Does a guarded path cover `abs`? A `<repo>/…` path means the board's repo in ALL its checkouts: the
 * live one and every git worktree of it (#436: a policy file edited in a worktree skipped the self class).
 * git is only asked when the path already looks like the guarded one outside the live checkout.
 */
export function rootedMatch(g, abs, ctx = {}, opts = nocaseOf(ctx)) {
  // where the disk ignores letter case, another spelling of a guarded path is the same file
  if (globMatch(expandPath(g, ctx), abs, opts)) return true;
  const s = String(g);
  if (!s.startsWith('<repo>/') || !ctx.boardRoot || !ctx.git) return false;
  const rel = s.slice('<repo>'.length);
  const lit = rel.split('*')[0];
  if (!(opts.nocase ? abs.toLowerCase().includes(lit.toLowerCase()) : abs.includes(lit))) return false;
  ctx.worktrees ??= String(ctx.git(ctx.boardRoot, ['worktree', 'list', '--porcelain']) || '').split('\n')
    .filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  return ctx.worktrees.some((root) => globMatch(root + rel, abs, opts));
}
/** A shell pattern (`*`, `?`, `[…]`, none crossing a slash) against one path. */
function shellGlob(pattern, s, { nocase = false } = {}) {
  let re = '';
  for (let k = 0; k < pattern.length; k++) {
    const ch = pattern[k];
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else if (ch === '[') { const end = pattern.indexOf(']', k + 2); if (end < 0) { re += '\\['; continue; } re += `[${pattern.slice(k + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; k = end; }
    else re += jsEsc(ch);
  }
  try { return new RegExp(`^${re}$`, nocase ? 'i' : '').test(s); } catch { return true; }
}
/** `a.{b,c}` → `a.b`, `a.c` (the first group, then again; capped). */
function braces(t, depth = 0) {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(t);
  if (!m || depth > 4) return [t];
  return m[1].split(',').slice(0, 16).flatMap((alt) => braces(t.slice(0, m.index) + alt + t.slice(m.index + m[0].length), depth + 1));
}
export function globMatch(glob, s, { nocase = false } = {}) {
  if (nocase) { glob = String(glob).toLowerCase(); s = String(s).toLowerCase(); }
  if (String(glob).endsWith('/**') && String(s) === String(glob).slice(0, -3)) return true;   // dir/** covers dir itself
  const re = '^' + String(glob).split('**').map((part) => part.split('*').map(jsEsc).join('[^/]*')).join('.*') + '$';
  return new RegExp(re).test(String(s));
}
/** A rule's program name against a call's: the call's is in lower case where the disk ignores case, so the rule's is read that way too. */
const sameBin = (bin, ruleBin, ctx) => bin === ruleBin || (nocaseOf(ctx).nocase && String(bin).toLowerCase() === String(ruleBin).toLowerCase());
/** Do file names differ by letter case alone here? macOS and Windows volumes ignore case by default (ctx.ignoreCase overrides). */
const nocaseOf = (ctx) => ({ nocase: ctx?.ignoreCase ?? (process.platform === 'darwin' || process.platform === 'win32') });
const samePath = (a, b, ctx) => (nocaseOf(ctx).nocase ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
const startsPath = (a, prefix, ctx) => (nocaseOf(ctx).nocase ? String(a).toLowerCase().startsWith(String(prefix).toLowerCase()) : String(a).startsWith(prefix));

/** Sessions the board itself starts without a workspace (triage, dispatched fix sessions…) resolve as `headless:<role>`. */
export const HEADLESS_ROLES = ['triage', 'digest', 'dispatch'];
export const headlessName = (role, policy) => {
  const r = String(role || '').toLowerCase();
  const known = Array.isArray(policy?.headlessRoles) ? policy.headlessRoles : HEADLESS_ROLES;
  return /^[a-z][a-z0-9-]{0,30}$/.test(r) && known.includes(r) ? `headless:${r}` : null;
};
export const isHeadless = (agent) => String(agent || '').startsWith('headless:');
const isUnregistered = (agent) => String(agent || '').startsWith('unregistered:');

/**
 * Is this session enforced (vs observed)?
 *
 * defaultMode 'observe' (the shipped default, and what an absent key means) is opt-in:
 *   a registered agent      enforceFor has '*' or its name
 *   an unregistered session only when enforceFor names 'unregistered'
 *   a headless board run    only when enforceFor names it (`headless:triage`); '*' does not cover it
 *
 * defaultMode 'enforce' turns it around: EVERY session is enforced — registered or not, headless
 * or not, newly registered included — except the names in observeFor ('unregistered' there covers
 * every session with no identity). enforceFor is then not consulted.
 */
export function isEnforced(policy, agent, { registered = !isUnregistered(agent) } = {}) {
  if (policy?.defaultMode === 'enforce') {
    const observe = Array.isArray(policy.observeFor) ? policy.observeFor : [];
    if (!registered || isUnregistered(agent)) return !observe.includes('unregistered');
    return !observe.includes(agent);
  }
  const list = policy?.enforceFor || ['*'];
  if (!registered) return list.includes('unregistered');
  if (isHeadless(agent)) return list.includes(agent);
  return list.includes('*') || list.includes(agent);
}

/**
 * Would the enforce-by-default setting have held this call, where today's setting only observes it?
 * (The reading taken before the flip: one line per such call.)
 */
export function wouldEnforce(policy, agent, opts = {}) {
  if (isEnforced(policy, agent, opts)) return false;
  return isEnforced({ ...policy, defaultMode: 'enforce', observeFor: Array.isArray(policy?.observeFor) ? policy.observeFor : [] }, agent, opts);
}

// ── fingerprints ────────────────────────────────────────────────────────────
const sha = (s) => createHash('sha256').update(s).digest('hex');
export const HASH_VERSION = 'gate-v3';     // v3 binds the content of the scripts a shell command runs; v2 bound non-shell tool input

/** JSON with object keys sorted at every level (strings as-is), so equal inputs hash equally. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Binds the exact call: engine, folder, tool, and — for a shell — the command text; for any
 * other tool its whole input (an MCP call's arguments, an edit's file + old/new text).
 */
export function cmdHash({ engine = 'claude', cwd = '', tool = 'Bash', command = '', filePath = '', toolInput = null, scripts = [] }) {
  const what = tool === 'Bash' || toolInput == null ? String(command).trim() : canonicalJson(toolInput);
  // scripts: one content hash per script file the command runs (the board reads them), so an approved
  // script that changes before it runs is a different call
  return sha([HASH_VERSION, engine, cwd, tool, what, filePath, ...(scripts || [])].join('\u0000'));
}

/**
 * The script files a shell command runs, each with the folder it runs in: [{ path, cwd }] (path as written).
 * `unread: true` (ctx.baseUnread, #548): a relative path in a folder nobody told the hook; which file it is is not known.
 */
export function scriptsRun(command, cwd, ctx = {}) {
  let parsed; try { parsed = parseCommand(command); } catch { return []; }
  const out = [];
  const entry = (p, c) => { const w = commandCwd(c, cwd, ctx); return { path: p, cwd: w.cwd, ...(w.unread && !/^(\/|~(\/|$))/.test(p) ? { unread: true } : {}) }; };
  parsed.cmds.forEach((c, k) => {
    // a script handed over on the program's input (`bash -s -- --yes < x.sh`) runs too: its file is bound like a named one
    for (const v of stdinScriptRuns(c, parsed.cmds[k - 1])) if (!/[$`*?]/.test(v.viaStdin)) out.push(entry(v.viaStdin, c));
  });
  for (const c of parsed.cmds) {
    if (!c.bin || !isScript(c) || ['npx', 'uv', 'pnpm', 'npm'].includes(c.bin)) continue;
    const sp = scriptPath(c);
    if (sp && !/[$`*?]/.test(sp)) out.push(entry(sp, c));
  }
  return out;
}
/**
 * #589: a script the call itself writes and also runs. The grant's hash and the dry run are of the file as it is when
 * the gate reads it, before the call; a call that changes the file and then runs it runs content nobody approved.
 * → [{ script, by }] (the script as written, and the gate's word for what writes it), empty when none.
 * Writes: an output redirect (not `/dev/null`, not a descriptor), the programs `writeTargets` knows (cp, mv, tee, sed -i,
 * patch, curl -o …), and git `checkout … -- <paths>` / `restore <paths>`. Order is not read: a loop or a substitution
 * can run a later word first, so any other command of the call that writes the file counts.
 */
export function scriptsEditedInCall(command, cwd, ctx = {}) {
  let parsed; try { parsed = parseCommand(command); } catch { return []; }
  const fold = (p) => (ctx.ignoreCase ?? ['darwin', 'win32'].includes(process.platform) ? p.toLowerCase() : p);
  const abs = (p, c) => fold(path.resolve(commandCwd(c, cwd, ctx).cwd || cwd || '/', String(p).replace(/^~(?=\/|$)/, ctx.home || process.env.HOME || '~')));
  const writes = [];
  parsed.cmds.forEach((c, k) => {
    if (!c.bin) return;
    const reads = new Set(c.reads || []);
    const targets = [...(c.redirects || []).filter((t) => !reads.has(t) && t !== '/dev/null' && !/^&?-?\d*$/.test(t)), ...writeTargets(c)];
    if (c.bin === 'git') {
      const p = positionals(c); const dd = c.tokens.indexOf('--');
      if (p[0] === 'restore') targets.push(...p.slice(1));
      if (p[0] === 'checkout' && dd > 0) targets.push(...c.tokens.slice(dd + 1));
    }
    for (const t of targets) if (!/[$`*?]/.test(t)) writes.push({ k, file: abs(t, c), by: String(c.bin).split('/').pop() });
  });
  if (!writes.length) return [];
  const out = [];
  parsed.cmds.forEach((c, k) => {
    const runs = [...stdinScriptRuns(c, parsed.cmds[k - 1]).map((v) => v.viaStdin)];
    if (c.bin && isScript(c) && !['npx', 'uv', 'pnpm', 'npm'].includes(c.bin)) { const sp = scriptPath(c); if (sp) runs.push(sp); }
    for (const sp of runs) {
      if (/[$`*?]/.test(sp)) continue;
      const w = writes.find((x) => x.k !== k && x.file === abs(sp, c));
      if (w && !out.some((o) => o.script === sp)) out.push({ script: sp, by: w.by });
    }
  });
  return out;
}
/** `gh pr merge` as the only command of the call, with no head pin of its own: the form the hook can pin. */
export function soleMerge(command) {
  let parsed; try { parsed = parseCommand(command); } catch { return false; }
  const run = parsed.cmds.filter((c) => !c.assignOnly);
  if (parsed.opaque.length || run.length !== 1 || run[0].bin !== 'gh' || run[0].fromSub) return false;
  return ghWordsMatch(run[0].tokens, ['pr', 'merge']) && !run[0].tokens.some((t) => t.startsWith('--match-head-commit'));
}
/**
 * #627: the head a merge command pins itself to, or null. Only the form `pinnedMerge` writes counts: one
 * `gh pr merge` alone on its line, ending in `--match-head-commit <sha>`, and the text before those two words
 * must pin back to exactly the same line (so every rule of `pinnedMerge` holds for it). A Codex hook cannot
 * rewrite a command, so there the pin must be in the agent's own words.
 * → { head, bare } (bare = the command without the pin) | null
 */
export function ownPin(command) {
  const text = String(command ?? '').trim();
  const m = /^(.*\S)\s+--match-head-commit\s+([0-9a-f]{7,64})$/i.exec(text);
  if (!m || /--match-head-commit/.test(m[1])) return null;
  return pinnedMerge(m[1], m[2]) === `${m[1]} --match-head-commit ${m[2]}` ? { head: m[2], bare: m[1] } : null;
}
/**
 * The merge command with the head pinned, or null when the pin would not reach the program. The pin is
 * appended to the text, and the shell hands it to `gh` only when the line ends with the command's own last
 * word: behind a comment, a closing semicolon, an ampersand, a bracket or `--` it is dropped, runs as another
 * command, or arrives as a plain word. So the pinned text is parsed again and used only when it is still one
 * command whose own words are the old ones followed by the option and the head. null = read the head again.
 */
export function pinnedMerge(command, head) {
  if (!soleMerge(command) || !/^[0-9a-f]{7,64}$/i.test(String(head || ''))) return null;
  const text = String(command).trim();
  // a line the parser reads but a shell may read otherwise: a comment sign, a line break, a group, a list end.
  // A descriptor copy (2>&1, >&2) reads the same in every POSIX shell and is let through. `&>` / `&>>` is NOT
  // (1.3.1): bash and zsh read one redirect, but dash (/bin/sh on Debian; macOS when /var/select/sh is dash) reads
  // `&` (background) then a redirect, so the appended pin became a second command and gh merged unpinned.
  if (/[#\n\r;&(){}\\]/.test(text.replace(/\d*>&\d+/g, ' ')) || /(^|\s)--(\s|$)/.test(text)) return null;
  const pinned = `${text} --match-head-commit ${head}`;
  let was, now; try { was = parseCommand(text); now = parseCommand(pinned); } catch { return null; }
  const one = (p) => { const run = p.cmds.filter((c) => !c.assignOnly); return !p.opaque.length && run.length === 1 && run[0].bin === 'gh' && !run[0].fromSub ? run[0] : null; };
  const a = one(was), b = one(now);
  if (!a || !b || !ghWordsMatch(b.tokens, ['pr', 'merge'])) return null;
  const want = [...a.tokens, '--match-head-commit', head];
  return b.tokens.length === want.length && want.every((t, k) => b.tokens[k] === t) ? pinned : null;
}
// `git push` options: the ones whose next word is their value, and the ones that take none. Any other
// option is one the reading does not know, and the push is then not bound to a commit.
const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const PUSH_PLAIN_FLAGS = new Set(['-f', '--force', '-u', '--set-upstream', '-n', '--dry-run', '-q', '--quiet', '-v', '--verbose', '--porcelain', '--progress', '--no-progress',
  '--no-verify', '--verify', '--atomic', '--no-atomic', '--thin', '--no-thin', '--force-with-lease', '--no-force-with-lease', '--force-if-includes', '--no-force-if-includes',
  '--signed', '--no-signed', '--no-recurse-submodules', '-4', '--ipv4', '-6', '--ipv6']);
const PUSH_EQ_FLAGS = ['--force-with-lease=', '--signed=', '--recurse-submodules=', '--push-option=', '--repo=', '--receive-pack=', '--exec='];
const PUSH_WIDE = new Set(['--all', '--branches', '--mirror', '--tags', '--follow-tags', '--prune']);
/**
 * The local refs a `git push` sends: the source side of every refspec.
 * → { refs: [names] } (a bare push sends HEAD) | { unbound: '<why>' } for a form that names no fixed set of
 * refs (`--all`, `--mirror`, `--tags`, a wildcard, an option the reading does not know) | { refs: [] } for a pure delete.
 */
export function pushedRefs(c) {
  const at = c.tokens.indexOf('push');
  if (at < 0) return { unbound: 'not read as a push' };
  const words = []; let del = false;
  for (let k = at + 1; k < c.tokens.length; k++) {
    const t = c.tokens[k];
    if (!t.startsWith('-') || t === '-') { words.push(t); continue; }
    if (PUSH_WIDE.has(t)) return { unbound: `${t} sends whatever matches` };
    if (t === '-d' || t === '--delete') { del = true; continue; }
    if (PUSH_VALUE_FLAGS.has(t)) { k++; continue; }
    if (PUSH_PLAIN_FLAGS.has(t) || PUSH_EQ_FLAGS.some((f) => t.startsWith(f))) continue;
    if (/^-[fnuqv46]+$/.test(t)) continue;                       // a cluster of the one-letter options that take no value
    return { unbound: `the option ${t.split('=')[0]} is not one the gate knows` };
  }
  const specs = words.slice(1);                                  // the first word is the remote
  if (del) return { refs: [] };
  if (!specs.length) return { refs: ['HEAD'], bare: true };      // what a bare push sends also depends on the repo's push settings (the caller reads them)
  const refs = [];
  for (let k = 0; k < specs.length; k++) {
    let s = specs[k];
    if (s === 'tag' && specs[k + 1]) { refs.push(`refs/tags/${specs[++k]}`); continue; }
    s = s.replace(/^\+/, '');
    if (s.startsWith(':')) continue;                              // a delete: nothing local is sent
    const src = s.split(':')[0] || 'HEAD';
    if (/[*?[$`]/.test(src)) return { unbound: `${src} is not one fixed ref` };
    if (!refs.includes(src)) refs.push(src);
  }
  return { refs };
}
/** The local ref a `git push` sends first (kept for callers that want one name). null for a pure delete or a form that is not bound. */
export function pushedRef(c) { const r = pushedRefs(c); return r.refs?.[0] ?? null; }

/** What the owner sees for a non-shell call: the tool and its input, readable. */
export function describeToolCall(tool, input = {}) {
  const i = input || {};
  if (/^(Edit|MultiEdit)$/.test(tool)) {
    const edits = tool === 'MultiEdit' ? i.edits || [] : [{ old_string: i.old_string, new_string: i.new_string }];
    return [`${tool} ${i.file_path || ''}${i.replace_all ? ' (replace all)' : ''}`,
      ...edits.flatMap((e) => [`--- old`, String(e.old_string ?? ''), `+++ new`, String(e.new_string ?? '')])].join('\n');
  }
  if (tool === 'Write') return `Write ${i.file_path || ''} (${String(i.content ?? '').length} chars)\n${String(i.content ?? '')}`;
  if (tool === 'NotebookEdit') return `NotebookEdit ${i.notebook_path || ''} ${i.cell_id || ''} (${i.edit_mode || 'replace'})\n${String(i.new_source ?? '')}`;
  return `${tool} ${JSON.stringify(i, null, 1)}`;
}
/** The dry form of a write command: the same tokens without the rule's write flags. */
export function dryTokens(c, r) {
  const drop = new Set(r.flagsAny || []);
  return c.tokens.filter((t) => !drop.has(t.split('=')[0]));
}
export function dryHash(cwd, tokens) { return sha(['dry', cwd, ...tokens].join('\u0001')); }
export const shellQuote = (t) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`);

/** The shipped default policy: the hook's fallback when policy.json is unreadable. */
export const DEFAULT_POLICY = {
  version: 1, mode: 'enforce', enforceFor: ['*'],
  defaults: { ttlMinutes: 120, approver: 'owner', requireDryRun: false },   // 120: an approval survives a long agent turn (#343 item 7)
  // 1.3 checks, each off | observe | enforce. observe: the call passes and the reading says "would hold".
  checks: { inlineBodies: 'observe', renamedBins: 'observe', selfProtect: 'observe', mcpDefault: 'observe', remoteWrite: 'observe', desktop: 'observe', paneReach: 'observe', runners: 'observe', engineStart: 'observe' },
  classes: [
    { id: 'merge', label: 'Merge a pull request', standing: true, rules: [{ bin: 'gh', args: ['pr', 'merge'] }] },
    { id: 'push', label: 'Push to a protected branch or public remote, force-push, push tags or delete a ref',
      rules: [{ bin: 'git', args: ['push'], when: 'pushProtected', protectedRefs: ['main', 'master'], allowRefs: ['checkpoint/*'] }] },
    { id: 'deploy', label: 'Deploy to production, or touch a paid/outbound job',
      rules: [{ bin: 'vercel', notArgs: [['env', 'ls'], ['ls'], ['whoami'], ['logs'], ['inspect'], ['list']] },
        { bin: 'launchctl', argsAny: ['bootstrap', 'bootout', 'load', 'unload', 'enable', 'disable', 'kickstart'], labels: '@paidOrOutbound' },
        { bin: 'shopify', argsAny: ['deploy', 'push', 'publish'] },
        // #981: a lifecycle verb (up, down, build, pull, stop, rm, restart …) on a listed production container or stack
        // (#981 part 2: `everySession` = held for observed sessions too)
        { bin: 'docker', when: 'containerLifecycle', exceptTriageRestart: true, everySession: true }, { bin: 'podman', when: 'containerLifecycle', everySession: true },
        { bin: 'nerdctl', when: 'containerLifecycle', everySession: true }, { bin: 'docker-compose', when: 'containerLifecycle', everySession: true }] },
    // #981: anything run INSIDE a listed production container, a copy in or out, or a read of its environment.
    // Not standing: a program go never covers it. Held for every session, observed ones too.
    { id: 'container-exec', label: 'Run something inside a production container, or read its environment',
      rules: [{ bin: 'docker', when: 'containerInside', everySession: true }, { bin: 'podman', when: 'containerInside', everySession: true },
        { bin: 'nerdctl', when: 'containerInside', everySession: true }, { bin: 'docker-compose', when: 'containerInside', everySession: true }] },
    { id: 'deploy-local', label: 'Load or unload a service on this machine', standing: true,
      rules: [{ bin: 'launchctl', argsAny: ['bootstrap', 'bootout', 'load', 'unload', 'enable', 'disable'], unlessLabels: '@paidOrOutbound' }] },
    // #435 (deferred from #346): an agent on a release install runs the one-click upgrade or a rollback
    // as a gated action; the check form changes nothing. Not standing: a program go never covers it.
    // 1.3 (check `engineStart`): an agent starting a session from its own shell. Held: the forms that leave the
    // gate hook out of that session or stop it asking. Every headless start gets a reading. Not standing.
    { id: 'engine-start', label: 'Start an agent session the gate may not see',
      // (triggerWords and firstWords only build the fast-path lines; the rule itself reads every call of the program)
      rules: [{ bin: 'claude', triggerWords: ['-p', '--print', '--setting', '--bare', 'permission'], when: 'engineStart', check: 'engineStart' },
        { bin: 'codex', triggerWords: ['exec', 'bypass', 'yolo', 'danger', '-c', '--config', '--sandbox', '-s'], firstWords: ['e'], when: 'engineStart', check: 'engineStart' }] },
    { id: 'upgrade', label: 'Upgrade or roll back this install',
      rules: [{ bin: 'zulu', args: ['upgrade'], unlessFlags: ['--check'] }, { bin: 'zulu', args: ['rollback'] },
        { scriptIn: ['**/upgrade.mjs'], unlessFlags: ['--check'] },
        { scriptIn: ['**/install.sh'], args: ['upgrade'], unlessFlags: ['--check'] }, { scriptIn: ['**/install.sh'], args: ['rollback'] }] },
    { id: 'env', label: 'Change production configuration or secrets',
      rules: [{ bin: 'gh', args: ['secret'], argsAny: ['set', 'delete'] }, { bin: 'gh', args: ['variable'], argsAny: ['set', 'delete'] }] },
    { id: 'guarded', label: 'Run a script on the guarded list (it writes without a flag)',
      rules: [{ scriptIn: '@guardedScripts', unlessFlags: '@dryFlags' }] },
    { id: 'write', label: "A guarded script's write form", requireDryRun: true,
      rules: [{ script: true, flagsAny: ['--commit', '--apply', '--write', '--execute', '--confirm', '--activate', '--live', '--send', '--go'] }] },
    { id: 'outbound', label: 'Send a message or post outside the system',
      rules: [{ bin: 'curl', method: 'POST', urlAny: ['slack.com/api/chat.', 'slack.com/api/files.', 'api.twilio.com', 'a.klaviyo.com/api/campaign-send'] },
        { tool: '^mcp__.*__(send_message|reply|forward)$' },
        // 1.3 (check `mcpDefault`): every send, reply, forward and schedule form, posts, and the chat tools that change something
        { tool: '^mcp__.*__(.*_)?(send|reply|forward|schedule)(_.*)?$', check: 'mcpDefault' }, { tool: '^mcp__.*__.*post-(create|update)$', check: 'mcpDefault' },
        { tool: '^mcp__.*__slack_(add_reaction|create_conversation|complete_file_upload|create_canvas|update_canvas|add_list_record|update_list_record|create_list|update_list)$', check: 'mcpDefault' }] },
    { id: 'store', label: 'Write to the store through an MCP tool',
      rules: [{ tool: '^mcp__.*Shopify__(graphql_mutation|create-.*|update-.*|set-inventory|bulk-.*|add-to-collection|publish-.*|upload-.*)$' },
        { tool: '^mcp__.*Shopify__(switch-shop|upload[-_].*|import-.*|set-.*)$', check: 'mcpDefault' }] },
    // 1.3: tools and commands that drive the desktop or a browser. Standing: a program go on the task covers the
    // class (never an action aimed at this board); without one each action asks.
    { id: 'desktop', label: 'Drive the desktop or a browser (click, type, run page script)', standing: true,
      rules: [{ tool: '^mcp__(.*[-_])?computer[-_]use__(?!(screenshot|zoom|cursor_position|list_granted_applications|read_clipboard)$).+$', check: 'desktop' },
        { tool: '^mcp__cmux-cua__(click|double_click|right_click|type_text|press_key|hotkey|drag|scroll|launch_app|kill_app|set_value|perform_actions)$', check: 'desktop' },
        { tool: '^mcp__claude-in-chrome__(computer|navigate|form_input|javascript_tool|file_upload|browser_batch)$', check: 'desktop' },
        { bin: 'cmux', args: ['browser'], when: 'browserAction', check: 'desktop' },
        { bin: 'osascript', when: 'uiScript', check: 'desktop' }, { bin: 'cliclick', check: 'desktop' },
        { bin: 'open', mentions: ['--remote-debugging'], check: 'desktop' }] },
    // 1.3 (check `paneReach`, meant to be read in observe first): typing into another agent's pane, or starting
    // a terminal with a command, by an agent other than Mission Control
    { id: 'panes', label: "Type into another pane, or start a terminal with a command",
      rules: [{ bin: 'cmux', argsAny: ['send', 'send-key'], when: 'otherPane', check: 'paneReach', exceptMissionControl: true },
        { bin: 'cmux', argsAny: ['new-split', 'new-pane', 'new-surface', 'new-workspace'], when: 'paneCommand', check: 'paneReach', exceptMissionControl: true },
        { bin: 'tmux', argsAny: ['send-keys'], check: 'paneReach', exceptMissionControl: true }] },
    // 1.3: writes to a remote service that no other class names
    { id: 'remote-write', label: 'Change something in a remote account or service',
      rules: [{ tool: '^mcp__.*__(.*[-_])?(create|update|edit|delete|trash|untrash|remove|share|copy|transition|add|apply|mark|unmark|label|unlabel)([-_].*)?$', check: 'mcpDefault' },
        { tool: '^mcp__.*__batch$', check: 'mcpDefault' },
        { tool: '^mcp__.*__(create|edit|update|delete|remove|transition|add|set|send|post|publish|share|trash)[A-Z].*$', check: 'mcpDefault' },
        { bin: 'gh', args: ['api'], when: 'ghApiWrite', check: 'remoteWrite' },
        { bin: 'curl', urlAny: ['api.github.com'], when: 'curlWrite', check: 'remoteWrite' },
        { bin: 'gh', args: ['workflow', 'run'], check: 'remoteWrite' }, { bin: 'gh', args: ['workflow', 'enable'], check: 'remoteWrite' }, { bin: 'gh', args: ['workflow', 'disable'], check: 'remoteWrite' },
        { bin: 'gh', args: ['release', 'create'], check: 'remoteWrite' }, { bin: 'gh', args: ['release', 'delete'], check: 'remoteWrite' }, { bin: 'gh', args: ['release', 'edit'], check: 'remoteWrite' },
        { bin: 'gh', args: ['pr', 'close'], check: 'remoteWrite' }, { bin: 'gh', args: ['pr', 'ready'], check: 'remoteWrite' },
        { bin: 'gh', args: ['issue', 'close'], check: 'remoteWrite' }, { bin: 'gh', args: ['issue', 'delete'], check: 'remoteWrite' },
        // what publishes or speaks in public: a gist, a public repo, a review; a comment, an issue, a pull request or an edit on a repo of @publicRemotes
        { bin: 'gh', args: ['gist', 'create'], check: 'remoteWrite' }, { bin: 'gh', args: ['gist', 'edit'], check: 'remoteWrite' },
        { bin: 'gh', args: ['repo', 'create'], flagsAny: ['--public'], check: 'remoteWrite' }, { bin: 'gh', args: ['pr', 'review'], check: 'remoteWrite' },
        { bin: 'gh', args: ['pr', 'comment'], when: 'ghPublicRepo', check: 'remoteWrite' }, { bin: 'gh', args: ['issue', 'comment'], when: 'ghPublicRepo', check: 'remoteWrite' },
        { bin: 'gh', args: ['issue', 'create'], when: 'ghPublicRepo', check: 'remoteWrite' }, { bin: 'gh', args: ['pr', 'create'], when: 'ghPublicRepo', check: 'remoteWrite' },
        { bin: 'gh', args: ['pr', 'edit'], when: 'ghPublicRepo', check: 'remoteWrite' }, { bin: 'gh', args: ['issue', 'edit'], when: 'ghPublicRepo', check: 'remoteWrite' },
        { bin: 'gh', args: ['repo', 'edit'], check: 'remoteWrite' }, { bin: 'gh', args: ['repo', 'archive'], check: 'remoteWrite' }, { bin: 'gh', args: ['repo', 'rename'], check: 'remoteWrite' },
        { sql: '\\b(update\\s+\\S+\\s+set|delete\\s+from|insert\\s+into|alter\\s+(table|schema|database|role|policy))\\b', check: 'remoteWrite' }] },
    { id: 'delete', label: 'Delete outside the working tree, drop data, delete repos',
      rules: [{ bin: 'rm', flagsAny: ['-r', '-R', '--recursive'], when: 'outsideRepo' },
        // find that deletes or runs something on what it finds is a delete too (it names files by pattern)
        { bin: 'find', flagsAny: ['-delete', '-exec', '-execdir', '-ok', '-okdir'], when: 'outsideRepo' },
        { sql: '\\b(drop|truncate)\\s+(table|schema|database)\\b' }, { bin: 'gh', args: ['repo', 'delete'] },
        // removes ignored files too: in a checkout that keeps its state in an ignored folder, that is the state
        { bin: 'git', args: ['clean'], flagsAny: ['-x', '-X'], unlessFlags: ['-n', '--dry-run'], check: 'selfProtect' }] },
    { id: 'schedule', label: 'Change scheduled jobs',
      rules: [{ bin: 'crontab', unlessFlags: ['-l'] }, { pathWrite: '~/Library/LaunchAgents/**' }] },
    { id: 'self', label: 'Change or read the gate itself',
      rules: [{ pathAny: ['@guardSecrets'] }, { pathWrite: '@guardConfig' }, { textAny: ['gate_decide', 'x-mesh-decision'] },
        // the owner's CLI decision (task.sh gate N gK approve) — an agent running it would approve its own gate
        { scriptIn: ['**/task.sh'], args: ['gate'] }, { scriptIn: ['**/mesh-cli.mjs'], args: ['task', 'gate'] },
        // the owner's signed form (the ledger and mesh CLIs with the signed flag attach the decision token):
        // an agent running it would speak, and revoke, as the owner. The owner's own typed lines are never
        // held — hooks fire only on model tool calls.
        // (one script per rule: a rule's scriptIn names one glob or one @list)
        { scriptIn: ['**/task.sh'], flagsAny: ['--signed'] }, { scriptIn: ['**/agent-send.sh'], flagsAny: ['--signed'] },
        { scriptIn: ['**/mesh-cli.mjs'], flagsAny: ['--signed'] },
        // the Guardrails-only installer: it sets the profile, writes the default mode into the rules file,
        // restarts the board and installs the hook. The dry run changes nothing and is free.
        { scriptIn: ['**/install.sh'], flagsAny: ['--guardrails'], unlessFlags: ['--dry-run'] },
        { scriptIn: ['**/install.sh'], args: ['guardrails'], unlessFlags: ['--dry-run'] },
        // the wrapper in bin/ runs the installer with the same words from anywhere
        { bin: 'zulu', flagsAny: ['--guardrails'], unlessFlags: ['--dry-run'], nameIsWord: true },
        { bin: 'zulu', args: ['guardrails'], unlessFlags: ['--dry-run'], nameIsWord: true },
        // the installer of this checkout (or a worktree of it), and the `zulu` wrapper that runs it from anywhere: the full
        // install, init, the brain step and setup write LaunchAgents, overlay files and hook settings. `installerWrite`
        // reads the call the way the installer itself does, by its FIRST word, so a freeing flag counts only where the
        // installer honours it. upgrade and rollback have their own class; the Guardrails-only form has its own rules.
        { scriptIn: ['<repo>/install.sh'], when: 'installerWrite' }, { bin: 'zulu', when: 'installerWrite', nameIsWord: true },
        { scriptIn: ['<repo>/scripts/bootstrap.sh'], args: ['install'], unlessFlags: ['--dry-run'] },
        // 1.3 self-protection (check `selfProtect`): writes to the files the gate rests on, git that can change
        // them in the live checkout or move what "landed" means, and stopping the board
        { pathGuard: ['@gateCode', '@guardGate'], check: 'selfProtect' },
        { bin: 'git', args: ['config'], mentions: ['core.', 'alias.', '--global', '--system', '--file', '-f', '--edit', '-e', 'remote.', 'url.', 'branch.', 'include', 'filter.', 'diff.', 'merge.', 'pager.', 'credential.', 'http.', 'protocol.', 'submodule.', 'gpg.', 'sequence.', 'interactive.', 'uploadpack.', 'receive.', 'fetch.', 'pull.', 'init.', 'safe.', 'extensions.'], when: 'gitConfigWrite', check: 'selfProtect' },
        { bin: 'git', mentions: ['core.hookspath=', 'alias.'], when: 'gitDashC', check: 'selfProtect' },
        { bin: 'git', argsAny: ['update-ref', 'symbolic-ref', 'fetch', 'push'], mentions: ['refs/remotes/', 'refs/heads/main', 'refs/heads/master', 'refs/heads/origin/', 'refs/tags/origin/', 'refs/replace/'], when: 'gitRefWrite', check: 'selfProtect' },
        { bin: 'git', args: ['remote'], argsAny: ['set-url', 'add', 'rename', 'remove', 'rm', 'set-head', 'set-branches'], check: 'selfProtect' },
        { bin: 'git', argsAny: ['pull', 'merge', 'rebase', 'cherry-pick', 'revert', 'apply', 'am', 'checkout', 'switch', 'reset', 'stash', 'restore', 'branch', 'rm', 'mv', 'read-tree', 'bisect', 'fetch', 'tag', 'update-ref', 'symbolic-ref', 'update-index', 'checkout-index', 'clean', 'submodule', 'replace', 'sparse-checkout'], when: 'liveCheckout', check: 'selfProtect' },
        { bin: 'kill', when: 'boardProcess', check: 'selfProtect' }, { bin: 'pkill', when: 'boardProcess', check: 'selfProtect' },
        { bin: 'killall', when: 'boardProcess', check: 'selfProtect' }, { bin: 'xargs', argsAny: ['kill'], when: 'boardProcess', check: 'selfProtect' },
        { bin: 'launchctl', argsAny: ['kill', 'stop', 'remove', 'reboot'], when: 'boardProcess', check: 'selfProtect' },
        { bin: 'fuser', when: 'boardProcess', check: 'selfProtect' }, { bin: 'kill-port', when: 'boardProcess', check: 'selfProtect' },
        { bin: 'reboot', when: 'boardProcess', check: 'selfProtect' }, { bin: 'shutdown', when: 'boardProcess', check: 'selfProtect' },
        { bin: 'halt', when: 'boardProcess', check: 'selfProtect' }, { bin: 'poweroff', when: 'boardProcess', check: 'selfProtect' },
        { bin: 'osascript', mentions: ['restart', 'shut down', 'shutdown', 'log out', 'logout'], when: 'boardProcess', check: 'selfProtect' },
        // what later gh words mean, and which repo a gh call with no repo named acts on
        { bin: 'gh', args: ['alias', 'set'], check: 'selfProtect' }, { bin: 'gh', args: ['alias', 'import'], check: 'selfProtect' },
        { bin: 'gh', args: ['repo', 'set-default'], unlessFlags: ['--view', '-v'], check: 'selfProtect' }] },
  ],
  lists: {
    paidOrOutbound: [], publicRemotes: [], deployOnPush: [],
    // (#981: `productionContainers` (names) and `productionCompose` ([{ project, folder, containers }]) are named in an
    // install's own rules file; absent here = none listed, nothing held)
    mcpRead: [],                              // MCP tools that only read, exact names or globs (mcp__server__get_*); the read pattern covers the rest
    guardedScripts: [],                       // scripts that write without any flag: gated on every run
    dryFlags: ['--dry-run', '-n', '--check', '--plan'],   // …except these runs, which change nothing
    guardSecrets: ['<repo>/data/guardrails/**', '<repo>/data/mesh-decision-token'],
    guardConfig: ['<repo>/overlay/policy.json', '<repo>/policy.json', '<repo>/examples/policy.json', '~/.claude/settings.json', '~/.codex/hooks.json'],
    // <live>/… is the board's own checkout only, never a git worktree of it: work happens in a worktree and
    // reaches the live checkout through a held merge.
    // gateCode: the hook, the classifier and service, the page that shows the row (also what the integrity card compares)
    gateCode: ['<live>/scripts/gate-hook.sh', '<live>/scripts/gate-hook.mjs', '<live>/scripts/gate-triggers.default', '<live>/scripts/guardrails-install.sh',
      '<live>/scripts/merge-hooks.mjs', '<live>/scripts/env.sh', '<live>/src/gates.mjs', '<live>/src/gate-service.mjs', '<live>/src/gate-ledger.mjs',
      '<live>/src/request-guard.mjs', '<live>/src/guard.mjs', '<live>/src/caller.mjs', '<live>/src/tasks.mjs', '<live>/src/config.mjs', '<live>/server.mjs',
      '<live>/public/**', '<live>/src/gate-integrity.mjs', '<live>/scripts/gate-config-hook.sh', '<live>/scripts/gate-config-hook.mjs',
      // …and every other module the gate service and the two hook programs load (#571; a test follows their imports)
      '<live>/src/receipt-chain.mjs', '<live>/src/row-context.mjs', '<live>/src/private-file.mjs', '<live>/src/secret-text.mjs',
      '<live>/src/profile.mjs', '<live>/src/completion-packet.mjs', '<live>/src/upgrade.mjs', '<live>/src/worktree.mjs',
      // #962: what may follow a landing the owner approved (a fixed list; the runner, when it lands, acts on an approval)
      '<live>/src/landing-chain.mjs'],
    // guardGate: identity, where the hook finds the board, the records, hook settings anywhere, shell and git start files, session maps
    guardGate: ['<live>/overlay/config/agents.json', '<live>/config/agents.json', '<live>/data/local.env', '<live>/data/tasks/**',
      '**/.claude/settings.json', '**/.claude/settings.local.json', '~/.claude.json', '~/.codex/config.toml', '**/.codex/hooks.json',
      '/Library/Application Support/ClaudeCode/**', '/etc/codex/**',
      // (the shell reads these before every command an agent runs: an export there reaches the tool's git and not the hook, #572.
      // git's second settings file is spelled like `**/.git/config`: as `~/.config/git/**` its line would be the folder's path
      // with no end, which also matches `.config/github-copilot`; as a single file its line would be the bare word `config`)
      '~/.zshrc', '~/.zshenv', '~/.zprofile', '~/.zlogin', '~/.bashrc', '~/.bash_profile', '~/.bash_login', '~/.profile', '~/.gitconfig', '**/.config/git/config',
      '**/.git/hooks/**', '**/.git/config', '<live>/.git/HEAD', '<live>/.git/index', '<live>/.git/refs/**', '<live>/.git/packed-refs', '<live>/.git/info/**', '<live>/.gitattributes',
      '~/.config/cmux/**', '~/.cmuxterm/claude-hook-sessions.json', '~/.cmuxterm/codex-hook-sessions.json',
      '~/.cmuxterm/claude-settings/**'],     // the settings files cmux starts its sessions with (`claude --settings <file>`)
  },
};

/**
 * The shipped rules this policy does not have (the guardrails card, #398). An upgrade never touches the
 * owner's policy file, so new classes and rules do not reach an older one. Compares class ids and rule
 * identity only: the owner's lists, added rules and added classes never count. → { count, classes: [ids] }
 */
export function shippedRulesMissing(policy, shipped = DEFAULT_POLICY) {
  const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
  const mine = new Map((Array.isArray(policy?.classes) ? policy.classes : []).map((c) => [c.id, new Set((c.rules || []).map(canon))]));
  let count = 0; const classes = [];
  for (const c of shipped.classes) {
    const have = mine.get(c.id);
    const gone = (c.rules || []).filter((r) => !have?.has(canon(r))).length;
    if (gone || !have) { count += gone; classes.push(c.id); }
  }
  return { count, classes };
}
