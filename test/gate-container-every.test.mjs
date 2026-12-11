import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
// node --test "test/*.test.mjs" — #981 part 2: the container rules (`everySession: true`) hold observed sessions too.
// MC's E1: the call is read again against the every-session rules alone (another held command in the same call never
// carries such a hold away or adds its own); E2: an inline program that names a container program and a listed
// container or stack folder is held. Everything else about an observed session stays observed. Neutral fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { mkdtempSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_POLICY, CHECKS, classify, everySessionPolicy, everySessionHold, containerProgramMention, containerRunnerReach } from '../src/gates.mjs';
import { createGateService, policyProblems } from '../src/gate-service.mjs';
import { createLedger } from '../src/tasks.mjs';
import { OWNER } from '../src/config.mjs';
import { localVerdict } from '../scripts/gate-hook.mjs';
import { renderPolicy } from '../scripts/policy-render.mjs';

const lists = { ...structuredClone(DEFAULT_POLICY.lists), productionContainers: ['prod-mail', 'prod-redis'],
  productionCompose: [{ project: 'mailstack', folder: '/srv/mail stack', containers: ['stack-web'] }] };
const base = { ...structuredClone(DEFAULT_POLICY), lists, checks: Object.fromEntries(CHECKS.map((n) => [n, 'off'])) };
const observedAll = { ...structuredClone(base), defaultMode: 'enforce', observeFor: ['unregistered'] };

async function board(pol) {
  const dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'every-session-')));
  const work = path.join(dir, 'work'); await mkdir(work, { recursive: true });
  await writeFile(path.join(dir, 'policy.json'), JSON.stringify(pol));
  const ledger = createLedger(path.join(dir, 'tasks'));
  const svc = createGateService({ root: dir, ledger, policyFile: path.join(dir, 'policy.json'), stateDir: path.join(dir, 'guardrails'), ownerId: OWNER.id,
    identifyWs: async () => null, home: '/home/u', mcName: async () => 'coordinator', isPrivateRepo: async () => true,
    prInfo: async () => null, git: (cwd, args) => (args[0] === 'rev-parse' ? 'main' : args[0] === 'remote' ? 'git@github.com:acme/app.git' : null) });
  const pre = (command) => svc.check({ event: 'pre', engine: 'claude', tool: 'Bash', command, cwd: work });
  const observed = async () => (await readFile(path.join(dir, 'guardrails', 'observed.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  return { pre, ledger, observed };
}

test('an observed session (unregistered, on observeFor) is held for a container call and filed; its other held calls stay observed', async () => {
  const b = await board(observedAll);
  const d = await b.pre('docker exec prod-mail env');
  assert.equal(d.decision, 'deny', d.reason);
  const t = await b.ledger.get(d.task);
  assert.equal(t.gates.find((g) => g.id === d.gate).cls, 'container-exec');
  const l = await b.pre('docker stop prod-redis');
  assert.equal(l.decision, 'deny');
  assert.equal((await b.ledger.get(l.task)).gates.find((g) => g.id === l.gate).cls, 'deploy');
  const m = await b.pre('gh pr merge 3');
  assert.equal(m.decision, 'pass', 'a merge by an observed session is still only observed');
  assert.ok((await b.observed()).some((x) => /pr merge 3/.test(x)));
});

test("MC's E1: another held command in front never carries the hold away; the hold is the container rule's", async () => {
  const b = await board(observedAll);
  for (const c of ['git push origin main && docker exec prod-mail env', "python3 - <<'EOF'\nprint('gh pr merge 7')\nEOF\ndocker exec prod-mail sh"]) {
    const d = await b.pre(c);
    assert.equal(d.decision, 'deny', c);
    assert.equal((await b.ledger.get(d.task)).gates.find((g) => g.id === d.gate).cls, 'container-exec', c);
  }
  // pure: the reduced rules file keeps only keyed rules, and a call they do not hold is null (no opaque of its own)
  const p = everySessionPolicy(base);
  assert.deepEqual(p.classes.map((c) => c.id), ['deploy', 'container-exec']);
  assert.ok(p.classes.every((c) => c.rules.every((r) => r.everySession === true)));
  assert.equal(everySessionHold({ tool: 'Bash', command: 'git push origin main', cwd: '/w' }, base, { home: '/home/u' }), null);
  assert.equal(everySessionHold({ tool: 'Bash', command: "python3 - <<'EOF'\nprint('deploy now; gh pr merge 7')\nEOF", cwd: '/w' }, base, { home: '/home/u' }), null);
  assert.equal(everySessionPolicy({ ...base, classes: base.classes.map((c) => ({ ...c, rules: c.rules.map(({ everySession, ...r }) => r) })) }), null);
});

test("MC's E2: an inline program naming a container program and a listed container or stack folder is held", () => {
  const cls = (command, p = base) => { const r = classify({ tool: 'Bash', command, cwd: '/w' }, p, { home: '/home/u' }); return r.verdict === 'gate' ? r.cls : 'clear'; };
  for (const c of ["python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['docker','exec','prod-mail','env'])\nEOF",
    "node -e \"require('child_process').execSync('docker cp x.py prod-redis:/tmp')\"",
    "python3 -c \"import os; os.system('docker compose -f \\\"/srv/mail stack/compose.yml\\\" exec web sh')\"",
    "ruby -e 'system(\"docker exec stack-web sh\")'"])
    assert.equal(cls(c), 'container-exec', c);
  for (const c of ["python3 - <<'EOF'\nprint('docker ps is free')\nEOF", "python3 -c \"print('prod-mail is the mail container')\"", "node -e \"console.log('docker exec scratch sh')\""])
    assert.equal(cls(c), 'clear', c);
  assert.equal(cls("python3 -c \"import os; os.system('docker exec prod-mail env')\"", DEFAULT_POLICY), 'clear', 'no list, nothing held');
  assert.match(containerProgramMention({ command: "python3 -c \"import os; os.system('docker exec prod-mail env')\"" }, base), /production container prod-mail/);
});

test('the follow-up, limit 1: a shell or interpreter that reads its program from a pipe is read like an inline program', () => {
  const r = (command, p = base) => classify({ tool: 'Bash', command, cwd: '/w' }, p, { home: '/home/u' });
  const cls = (command, p) => { const x = r(command, p); return x.verdict === 'gate' ? x.cls : 'clear'; };
  for (const c of ['echo "docker exec prod-mail env" | sh', "printf 'docker exec prod-mail env\\n' | bash", 'echo "docker exec prod-mail env" | bash -s',
    "echo 'docker stop prod-redis' | zsh", "echo 'import os; os.system(\"docker exec prod-mail env\")' | python3", 'echo "docker exec stack-web sh" |& sh',
    "echo 'docker compose -f \"/srv/mail stack/compose.yml\" exec web sh' | sh"])
    assert.equal(cls(c), 'container-exec', c);
  assert.match(r('echo "docker exec prod-mail env" | sh').why, /sh reads its program from a pipe .* production container prod-mail/);
  // free: no container program, no listed name, a file the gate does not open, no list at all
  for (const c of ['echo "docker ps" | sh', 'echo "prod-mail is fine" | sh', 'cat run.txt | sh', 'echo "docker exec prod-mail env" | grep prod-mail'])
    assert.equal(cls(c), 'clear', c);
  assert.equal(cls('echo "docker exec prod-mail env" | sh', DEFAULT_POLICY), 'clear', 'no list, nothing held');
});

test('the follow-up, limit 2: a container program run by xargs or parallel reads the words they add as a name the gate cannot tell', () => {
  const r = (command, p = base, ctx = {}) => classify({ tool: 'Bash', command, cwd: '/w' }, p, { home: '/home/u', ...ctx });
  const cls = (command, p, ctx) => { const x = r(command, p, ctx); return x.verdict === 'gate' ? x.cls : 'clear'; };
  for (const c of ['echo prod-mail | xargs -I{} docker exec {} env', 'echo prod-mail | xargs -I % docker exec % env', 'echo prod-mail | xargs -J % docker exec % env',
    'echo prod-mail | xargs -i docker exec {} env', 'echo prod-mail | xargs --replace=@ docker cp x.py @:/tmp', 'xargs -a names.txt -I{} docker exec {} env',
    'docker ps --format "{{.Names}}" | xargs -I{} docker exec {} env', 'docker ps -q | xargs docker inspect', 'echo x | xargs docker exec prod-mail env',
    'echo prod-mail | parallel docker exec {} env', 'parallel docker exec {} env ::: prod-mail', 'echo prod-mail | xargs -I{} docker {} env',
    'echo prod-mail | xargs -0 -n1 podman exec -i {} sh'])
    assert.equal(cls(c), 'container-exec', c);
  for (const c of ['echo prod-mail | xargs docker stop', 'echo prod-mail | xargs -n1 docker restart', 'docker ps -aq | xargs docker rm', 'echo prod-mail | parallel docker kill'])
    assert.equal(cls(c), 'deploy', c);
  assert.match(r('echo prod-mail | xargs -I{} docker exec {} env').why, /a container the gate cannot tell \(xargs adds words from its input/);
  // the triage restart exception never covers a name from input
  assert.equal(cls('echo prod-redis | xargs docker restart', base, { triageProven: true }), 'deploy');
  // free: reads, a format with no environment, no container program, unlisted names with the input elsewhere, no list
  for (const c of ['echo scratch | xargs -I{} docker logs {}', 'docker ps -q | xargs docker inspect --format "{{.Name}}"', 'ls | xargs -I{} echo {}',
    'echo env | xargs docker exec scratch', 'docker ps -q | xargs -n1 docker port'])
    assert.equal(cls(c), 'clear', c);
  assert.equal(cls('echo prod-mail | xargs -I{} docker exec {} env', DEFAULT_POLICY), 'clear', 'no list, nothing held');
  assert.deepEqual(containerRunnerReach({ bin: 'xargs', tokens: ['xargs', 'echo', 'docker'] }, { cwd: '/w' }, base), { inside: null, lifecycle: null });
});

test("MC's read of 6660c90: a listed name in plain sight behind a word the gate does not read as the container program is held", () => {
  const r = (command, p = base) => classify({ tool: 'Bash', command, cwd: '/home/u/work' }, p, { home: '/home/u' });
  const cls = (command, p) => { const x = r(command, p); return x.verdict === 'gate' ? x.cls : 'clear'; };
  const obs = (command) => everySessionHold({ tool: 'Bash', command, cwd: '/home/u/work' }, base, { home: '/home/u' })?.cls ?? 'observed';
  for (const c of ['find . -name x -exec docker exec prod-mail env \\;', 'eval "docker exec prod-mail env"', 'eval docker stop prod-mail', 'sh -c \'eval "docker exec prod-mail env"\'',
    'watch -n1 docker exec prod-mail env', 'script -q /dev/null docker exec prod-mail env', 'su -c "docker exec prod-mail env"', "tmux new -d 'docker exec prod-mail env'",
    'ssh localhost docker exec prod-mail env', "trap 'docker stop prod-mail' EXIT", 'd=docker; $d exec prod-mail env', 'alias d=docker; d exec prod-mail env',
    '$(which docker) exec prod-mail env', 'docker $(echo exec) prod-mail env', 'docker "$V" prod-mail env', 'docker compose -p mailstack "$V" web',
    'echo prod-mail | xargs -I{} sudo docker exec {} env', "echo x | xargs sh -c 'docker exec prod-mail env'", "echo prod-mail | xargs -I{} sh -c 'docker exec {} env'",
    'echo prod-mail | xargs -I{} env X=1 docker stop {}', 'eval "docker exec stack-web sh"']) {
    assert.notEqual(cls(c), 'clear', c);
    assert.notEqual(obs(c), 'observed', `observed: ${c}`);
  }
  assert.match(r('eval "docker exec prod-mail env"').why, /eval runs a command that names a container program and the production container prod-mail/);
  assert.match(r('echo prod-mail | xargs -I{} sudo docker exec {} env').why, /xargs runs it with words from its input/);
  // must stay clear: text that only quotes such a call, reads, and indirect words that name no listed container
  for (const c of [`scripts/task.sh comment 1 'eval "docker exec prod-mail env" is held now'`, `scripts/agent-send.sh someone 'watch docker exec prod-mail env is held' --task 1`,
    `git commit -m "hold ssh localhost docker exec prod-mail env"`, `grep -rn "eval docker stop prod-mail" docs`, `rg "xargs -I{} sudo docker exec" src`,
    `echo 'trap "docker stop prod-mail" EXIT'`, `printf '%s\\n' 'd=docker; $d exec prod-mail env'`, 'docker ps | grep prod-mail', 'watch docker ps',
    'eval "$(ssh-agent)"; docker ps', 'eval "$(ssh-agent)"; docker logs prod-mail', 'docker logs prod-mail 2>&1 | python3 -m json.tool',
    'echo "docker exec prod-mail env" | python3 -m json.tool', 'docker $(echo ps)', 'ssh build-host docker ps'])
    assert.equal(cls(c), 'clear', c);
  // find's exec of a reader: never a container hold (outside a repository find -exec is a delete row of its own)
  assert.ok(!['container-exec', 'deploy'].includes(cls('find . -exec grep docker {} +')));
  assert.equal(obs('find . -exec grep docker {} +'), 'observed');
  assert.equal(cls('eval "docker exec prod-mail env"', DEFAULT_POLICY), 'clear', 'no list, nothing held');
});

test('the follow-up holds an observed session too (everySessionHold and the gate service)', async () => {
  for (const c of ['echo "docker exec prod-mail env" | sh', 'echo prod-mail | xargs -I{} docker exec {} env'])
    assert.equal(everySessionHold({ tool: 'Bash', command: c, cwd: '/w' }, base, { home: '/home/u' })?.cls, 'container-exec', c);
  assert.equal(everySessionHold({ tool: 'Bash', command: 'echo prod-mail | xargs docker stop', cwd: '/w' }, base, { home: '/home/u' })?.cls, 'deploy');
  const b = await board(observedAll);
  const d = await b.pre('git push origin main && echo prod-mail | xargs -I{} docker exec {} env');
  assert.equal(d.decision, 'deny', d.reason);
  assert.equal((await b.ledger.get(d.task)).gates.find((g) => g.id === d.gate).cls, 'container-exec');
});

test('board mode observe still wins: nothing is held', async () => {
  const b = await board({ ...structuredClone(observedAll), mode: 'observe' });
  assert.equal((await b.pre('docker exec prod-mail env')).decision, 'pass');
});

test('the board-down hook gives the same answer: an observed agent is held only for the keyed rules', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'every hook-'));
  writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ ...structuredClone(base), defaultMode: 'enforce', observeFor: ['watcher'] }));
  mkdirSync(path.join(root, 'config'), { recursive: true });
  writeFileSync(path.join(root, 'config', 'agents.json'), JSON.stringify({ agents: [{ name: 'watcher', workspaceId: 'W-O' }] }));
  const v = (command) => localVerdict({ tool: 'Bash', command, cwd: '/w', workspaceId: 'W-O' }, { root, home: '/home/u', sessionWs: 'w-o' });
  assert.equal(v('docker exec prod-mail env').verdict, 'gate');
  assert.equal(v('docker exec prod-mail env').cls, 'container-exec');
  assert.equal(v('gh pr merge 1').verdict, 'clear');
  assert.match(v('gh pr merge 1').why, /watcher is observed/);
});

test('the rules file says it: rendered "(every session, observed ones too)"; anything but true is a lint problem', () => {
  assert.match(renderPolicy(base), /`docker` that runs something inside, copies to or from, or reads the environment of a listed production container or stack \(every session, observed ones too\)/);
  const bad = structuredClone(base); bad.classes.find((c) => c.id === 'container-exec').rules[0].everySession = 'yes';
  assert.ok(policyProblems({ ...bad, version: 1 }).some((x) => /everySession must be true/.test(x)));
  assert.deepEqual(policyProblems({ ...structuredClone(base), version: 1 }).filter((x) => /everySession/.test(x)), []);
});
