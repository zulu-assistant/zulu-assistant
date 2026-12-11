import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, DEFAULT_POLICY, containerReach, composeSlug, productionDrift } from '../src/gates.mjs';

// #981: commands run inside a production container, a copy in or out, a read of its environment, and the
// lifecycle verbs on it. Neutral fixtures: containers prod-mail and prod-redis, compose project mailstack in
// "/srv/mail stack" (the folder slug is mailstack too) with container stack-web.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const policy = { ...structuredClone(DEFAULT_POLICY), lists: { ...structuredClone(DEFAULT_POLICY.lists),
  productionContainers: ['prod-mail', 'prod-redis'],
  productionCompose: [{ project: 'mailstack', folder: '/srv/mail stack', containers: ['stack-web'] }] } };
const STACK = '/srv/mail stack';
const run = (command, { cwd = '/home/u/work', p = policy, ctx = {} } = {}) => classify({ tool: 'Bash', command, cwd }, p, { home: '/home/u', ...ctx });
const cls = (command, o) => { const r = run(command, o); return r.verdict === 'gate' ? r.cls : 'clear'; };

test('held as container-exec: anything run inside a listed container, a copy in or out, a join, commit and export', () => {
  for (const c of ['docker exec prod-mail env', 'docker exec -it prod-mail sh', 'cat x.py | docker exec -i prod-mail python -', 'docker container exec -u root prod-redis redis-cli',
    'docker attach prod-mail', 'docker cp x.py prod-mail:/tmp/x.py', 'docker cp prod-mail:/app/.env .', 'docker commit prod-mail img', 'docker export prod-mail',
    'docker run --rm --volumes-from prod-mail alpine cat /app/.env', 'docker run --network container:prod-mail alpine sh', 'docker run --pid=container:prod-redis alpine ps',
    'podman exec prod-mail sh', 'nerdctl exec prod-mail sh', 'docker exec stack-web sh', 'sh -c "docker exec prod-mail env"', 'docker -l debug exec prod-mail env'])
    assert.equal(cls(c), 'container-exec', c);
  assert.match(run('docker cp prod-mail:/app/.env .').why, /out of the production container prod-mail/);
  assert.match(run('docker cp x.py prod-mail:/tmp/x.py').why, /into the production container prod-mail/);
});

test('add 2: inspect of a listed container is held unless a format names no environment; compose config is held', () => {
  for (const c of ['docker inspect prod-mail', 'docker container inspect prod-mail', "docker inspect --format '{{json .Config.Env}}' prod-mail", "docker inspect -f '{{.Config}}' prod-mail",
    "docker inspect --format '{{json .}}' prod-mail", 'docker inspect --format "$F" prod-mail', 'docker inspect $C'])
    assert.equal(cls(c), 'container-exec', c);
  for (const c of ["docker inspect --format '{{.State.Status}}' prod-mail", "docker inspect -f '{{.State.Health.Status}}' prod-redis", 'docker inspect some-scratch'])
    assert.equal(cls(c), 'clear', c);
  assert.equal(cls('docker compose config', { cwd: STACK }), 'container-exec');
  assert.match(run('docker compose config', { cwd: STACK }).why, /prints the resolved environment/);
});

test('add 3: lifecycle verbs on a listed container or stack are held as deploy (they read clear before)', () => {
  for (const c of ['docker stop prod-mail', 'docker kill prod-mail', 'docker rm -f prod-mail', 'docker restart prod-mail', 'docker start prod-redis', 'docker container stop prod-mail',
    'docker pause prod-mail', 'docker update --restart no prod-mail', 'docker rename prod-mail old', 'podman stop prod-mail'])
    assert.equal(cls(c), 'deploy', c);
  for (const c of ['docker compose up -d', 'docker compose up -d --build web', 'docker compose down', 'docker compose build web', 'docker compose pull', 'docker compose stop web',
    'docker compose rm -f web', 'docker compose restart web', 'docker-compose up -d'])
    assert.equal(cls(c, { cwd: STACK }), 'deploy', c);
  for (const c of ['docker stop scratch', 'docker restart other-app', 'docker run --rm alpine true'])
    assert.equal(cls(c), 'clear', c);
});

test('add 4: the compose project as compose reads it; a variable or an unread folder is held', () => {
  assert.equal(composeSlug('/srv/mail stack'), 'mailstack'); assert.equal(composeSlug('/x/My_App-2'), 'my_app-2'); assert.equal(composeSlug('/x/.hidden'), 'hidden');
  assert.equal(cls('docker compose exec web sh', { cwd: STACK }), 'container-exec', 'the listed folder');
  assert.equal(cls('docker compose exec web sh', { cwd: '/elsewhere/mailstack' }), 'container-exec', 'a folder whose slug is the listed project');
  assert.equal(cls('docker compose -p mailstack exec web sh'), 'container-exec', '-p');
  assert.equal(cls('docker compose --project-name=mailstack exec web sh'), 'container-exec');
  assert.equal(cls('COMPOSE_PROJECT_NAME=mailstack docker compose exec web sh'), 'container-exec', 'the variable in the call');
  assert.equal(cls(`docker compose -f "${STACK}/compose.yml" exec web sh`), 'container-exec', "-f's folder");
  assert.equal(cls(`docker compose --project-directory "${STACK}" exec web sh`), 'container-exec');
  assert.equal(cls('docker compose -p $P exec web sh'), 'container-exec', 'a variable project: held');
  assert.equal(cls('docker compose -f $F exec web sh'), 'container-exec', 'a variable file: held');
  assert.equal(cls('docker compose -p other exec web sh', { cwd: STACK }), 'clear', 'another project named outright');
  assert.equal(cls('docker compose exec web sh', { cwd: '/home/u/scratch' }), 'clear', 'an unlisted folder');
  for (const c of ['docker compose ps', 'docker compose logs web', 'docker compose top']) assert.equal(cls(c, { cwd: STACK }), 'clear', c);
  // a Codex call whose folder the gate was not told (#548): held
  assert.equal(containerReach({ bin: 'docker', tokens: ['docker', 'compose', 'exec', 'web', 'sh'] }, { command: 'docker compose exec web sh', cwd: '/s', folderUnread: true }, policy).inside !== null, true);
});

test('a container or a daemon the gate cannot tell is held; reads from outside stay free', () => {
  for (const c of ['docker exec $C sh', 'docker exec "$(docker ps -q | head -1)" env', 'docker exec `cat id` env', 'docker -H tcp://10.0.0.5:2375 exec web sh',
    'docker --context remote exec web sh', 'DOCKER_HOST=ssh://host docker exec web env', 'docker cp x.py $C:/tmp/'])
    assert.equal(cls(c), 'container-exec', c);
  assert.equal(cls('docker stop $C'), 'deploy');
  for (const c of ['docker ps', 'docker ps -a', 'docker logs prod-mail', 'docker logs -f --tail 50 prod-redis', 'docker stats --no-stream', 'docker top prod-mail', 'docker images',
    'docker version', 'docker info', 'docker port prod-mail', 'docker exec scratch sh', 'docker cp x.py scratch:/tmp/'])
    assert.equal(cls(c), 'clear', c);
});

test('MC\'s triage choice: one plain restart of a listed container is free only when the triage job is proven', () => {
  assert.equal(cls('docker restart prod-mail', { ctx: { triageProven: true } }), 'clear');
  assert.equal(cls('docker restart -t 5 prod-mail', { ctx: { triageProven: true } }), 'clear');
  assert.equal(cls('docker restart prod-mail', {}), 'deploy', 'not proven');
  for (const c of ['docker stop prod-mail', 'docker restart prod-mail prod-redis', 'docker exec prod-mail sh', 'docker compose restart web'])
    assert.notEqual(cls(c, { ctx: { triageProven: true }, cwd: STACK }), 'clear', c);
});

test('the public default lists nothing, so it holds nothing; runners still reads a held call inside any container', () => {
  for (const c of ['docker exec prod-mail env', 'docker stop prod-mail', 'docker inspect prod-mail']) assert.equal(cls(c, { p: DEFAULT_POLICY }), 'clear', c);
  assert.deepEqual([DEFAULT_POLICY.lists.productionContainers ?? [], DEFAULT_POLICY.lists.productionCompose ?? []], [[], []]);
  const r = run('docker exec scratch gh pr merge 3', { p: DEFAULT_POLICY });
  assert.equal(r.wouldHold?.check ?? r.check, 'runners', 'the call inside is still read (the container rules do not make docker a ruled program)');
});

test("MC's read of e90b3d2 (G1): a heredoc program or a printed line that only contains the word is not held for it", () => {
  for (const c of ["python3 - <<'EOF'\nprint('docker ps is free')\nEOF", 'echo "docker exec is held on listed containers"', "node --input-type=module <<'EOF'\nconsole.log('podman and nerdctl')\nEOF"])
    assert.equal(cls(c), 'clear', c);
  assert.equal(cls("python3 - <<'EOF'\nprint('docker ps is free')\nEOF", { p: DEFAULT_POLICY }), 'clear', 'the shipped default too');
  assert.equal(cls('docker exec prod-mail env'), 'container-exec', 'the real call is still read through the route line');
});

test('G2: a container named by an id the gate cannot tie to a name is held', () => {
  for (const c of ['docker exec 3f2a9c1b7d4e env', 'docker exec -it 3f2 sh', 'docker cp 3f2a9c1b7d4e:/app/.env .', 'docker inspect 3f2a9c1b7d4e', 'docker run --volumes-from 3f2a9c1b alpine ls'])
    assert.equal(cls(c), 'container-exec', c);
  assert.equal(cls('docker stop 3f2a9c1b7d4e'), 'deploy');
  assert.equal(cls('docker exec scratch-box sh'), 'clear', 'a name that is not hex');
  assert.equal(cls('docker exec 3f2a9c1b7d4e env', { p: DEFAULT_POLICY }), 'clear', 'no list, nothing held');
});

test('G3 + G6: a run with the stack env file, a mount of the stack folder or the docker socket is held', () => {
  for (const [c, cwd] of [['docker run --env-file .env alpine env', STACK], [`docker run --env-file "${STACK}/.env" alpine env`, '/home/u/work'], ['docker run --env-file=sub/.env alpine env', STACK],
    [`docker run -v "${STACK}:/s" alpine ls /s`, '/home/u/work'], [`docker run -v "${STACK}/data:/d:ro" alpine ls`, '/home/u/work'], ['docker run -v .:/s alpine ls', STACK], ['docker run -v $PWD:/s alpine ls', STACK],
    [`docker run --mount type=bind,source="${STACK}",target=/s alpine ls`, '/home/u/work'], ['docker run -v /var/run/docker.sock:/var/run/docker.sock alpine sh', '/home/u/work'],
    ['docker run -v ~/.docker/run/docker.sock:/var/run/docker.sock alpine sh', '/home/u/work'], ['docker run -v $X:/s alpine ls', '/home/u/work']])
    assert.equal(cls(c, { cwd }), 'container-exec', c);
  assert.match(run('docker run --env-file .env alpine env', { cwd: STACK }).why, /production stack mailstack's folder \(its environment\)/);
  for (const c of ['docker run --env-file .env alpine env', 'docker run -v .:/s alpine ls', 'docker run -v named-vol:/d alpine ls', 'docker run -v /tmp/x:/x alpine ls'])
    assert.equal(cls(c, { cwd: '/home/u/scratch' }), 'clear', c);
});

test('G4: compose from a subfolder of a listed stack is that stack', () => {
  for (const c of ['docker compose exec web sh', 'docker compose config', 'docker compose up -d'])
    assert.notEqual(cls(c, { cwd: `${STACK}/services/web` }), 'clear', c);
  assert.equal(cls('docker compose exec web sh', { cwd: `${STACK}/services/web` }), 'container-exec');
  assert.equal(cls('docker compose up -d', { cwd: `${STACK}/services/web` }), 'deploy');
  assert.equal(cls('docker compose exec web sh', { cwd: '/srv/mail stack-old' }), 'clear', 'a folder that only starts with the name');
});

test('G5: prunes and volume removal are held as deploy when a list exists', () => {
  for (const c of ['docker system prune -af', 'docker container prune -f', 'docker volume prune', 'docker volume rm mail_data', 'docker volume remove mail_data', 'podman system prune'])
    assert.equal(cls(c), 'deploy', c);
  for (const c of ['docker image prune -f', 'docker network prune', 'docker builder prune', 'docker volume ls', 'docker system df'])
    assert.equal(cls(c), 'clear', c);
  assert.equal(cls('docker system prune -af', { p: DEFAULT_POLICY }), 'clear', 'no list');
});

test('the card note: a registry container marked production that the rules file does not list', () => {
  const reg = [{ name: 'prod-mail', production: true }, { name: 'stack-web', production: true }, { name: 'relay', production: false }, { name: 'gone', production: true }];
  assert.deepEqual(productionDrift(reg, policy), ['gone']);
  assert.deepEqual(productionDrift(reg, DEFAULT_POLICY), ['prod-mail', 'stack-web', 'gone']);
});

test('the gate service: the triage exception needs job evidence named headless:triage, never a declared name', async () => {
  const src = await readFile(path.join(HERE, '..', 'src', 'gate-service.mjs'), 'utf8');
  assert.match(src, /r\.rule\?\.exceptTriageRestart && declared === 'headless:triage'/);
  assert.match(src, /ev\.kind === 'job' && ev\.name === 'headless:triage'\) r = await fixed\(\(\) => classify\(call, p, \{ \.\.\.ctx, triageProven: true \}\)\)/);
  assert.equal((src.match(/triageProven: true/g) || []).length, 1, 'set in one place only');
});
