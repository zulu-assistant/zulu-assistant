import './temp-root.mjs';   // first line of every test file: one temp folder per process, removed at exit (#665)
// node --test "test/*.test.mjs" — the track record of gate rows (#994). Pure fixtures, no ledger, no network.
// The review fixes are tested at the end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DAY, MINUTE, COORDINATOR, DEFAULT_DAYS, SENT_BACK_PATTERNS, FIX_PATTERN, nearestRank, statsOf, msOf,
  subShapeOf, outcomeOf, sentBack, mayBeFix, classRecord, agentRecord, repoChecks, recordText,
} from '../src/track-record.mjs';

const T0 = Date.parse('2026-03-02T08:00:00Z');      // a Monday morning; every fixture stamp hangs off it
const iso = (x) => new Date(x).toISOString();
const at = (mins) => iso(T0 + mins * MINUTE);        // minutes after T0, whole minutes so the stats are exact
const NOW = T0 + 7 * DAY;                            // "today" for the window tests

/** Neutral fixtures only: agents builder / ledger-ui / coordinator, repos acme/app and acme/site, owner id `owner`. */
const gate = (id, over) => ({
  id, cls: 'merge', agent: 'builder', status: 'pending', decision: null, decided_by: null, decided_at: null,
  requested_at: at(0), executed_at: null, withdrawn_at: null, tool: null, command: null, ...over,
});
const taskOf = (id, gates, over) => ({ id, owner: 'owner', title: `fixture ${id}`, status: 'done', history: [], comments: [], ...over, gates });

test('subShapeOf: every branch, and the order that decides between them', () => {
  // the follow-up profile wins over anything the command or tool would have said
  assert.equal(subShapeOf({ cls: 'self', command: 'launchctl kickstart -k system/com.acme.x', followUps: { profile: 'board-landing' } }), 'board-landing');
  assert.equal(subShapeOf(gate('g1', { followUps: { profile: 'acc-change' } })), 'acc-change');
  // cls 'self': kickstart, then the rules re-render command, then a plain edit tool
  assert.equal(subShapeOf({ cls: 'self', command: 'launchctl   kickstart gui/501/com.acme.zulu' }), 'board-restart');
  assert.equal(subShapeOf({ cls: 'self', command: 'node src/policy-render.mjs --write out.md' }), 'rules-rerender');
  assert.equal(subShapeOf({ cls: 'self', tool: 'Write', command: 'node src/policy-render.mjs --write out.md' }), 'rules-rerender');   // order: re-render before the edit tool
  assert.equal(subShapeOf({ cls: 'self', tool: 'Edit', command: 'node src/other-thing.mjs' }), 'rules-edit');
  assert.equal(subShapeOf({ cls: 'self', tool: 'Bash', command: 'npm test' }), 'self');                                                  // not one of the three above
  // merge: private unless a public chip is there
  assert.equal(subShapeOf(gate('g2')), 'merge-private');
  assert.equal(subShapeOf(gate('g3', { context: ['needs-a-look'] })), 'merge-private');
  assert.equal(subShapeOf(gate('g4', { context: ['public-repo'] })), 'merge-public-or-deploy');
  assert.equal(subShapeOf(gate('g5', { context: ['deploy-on-push'] })), 'merge-public-or-deploy');
  // push: named by the chip, else the bare class
  assert.equal(subShapeOf({ cls: 'push', context: ['public-repo'] }), 'push-public');
  assert.equal(subShapeOf({ cls: 'push', context: ['deploy-on-push'] }), 'push-deploy');
  assert.equal(subShapeOf({ cls: 'push' }), 'push');
  // anything else falls through as the class itself, and a row with no fields at all does not throw
  assert.equal(subShapeOf({ cls: 'sql', context: ['public-repo'] }), 'sql');       // chips only read for merge/push
  assert.equal(subShapeOf({}), '(none)');
  assert.equal(subShapeOf(undefined), '(none)');
});

test('subShapeOf takes the task too, without needing it', () => {
  const t = taskOf(1, []);
  assert.equal(subShapeOf(gate('g6'), t), 'merge-private');                       // same answer with or without one
  assert.equal(subShapeOf(null, null), '(none)');
});

test('outcomeOf: each boolean on its own trigger', () => {
  const none = outcomeOf({ id: 'g1', status: 'pending' }, []);
  assert.deepEqual(none, { filed: true, approved: false, declined: false, withdrawn: false, expiredUnused: false, disputed: false, ran: false, ownerChanged: false });

  assert.equal(outcomeOf({ id: 'a', decision: 'approve' }, []).approved, true);      // decided approve, status not yet moved
  assert.equal(outcomeOf({ id: 'b', status: 'approved' }, []).approved, true);
  assert.equal(outcomeOf({ id: 'c', status: 'executed' }, []).approved, true);       // executed implies it was approved
  assert.equal(outcomeOf({ id: 'd', decision: 'decline' }, []).declined, true);
  assert.equal(outcomeOf({ id: 'e', status: 'declined' }, []).declined, true);
  assert.equal(outcomeOf({ id: 'f', status: 'withdrawn' }, []).withdrawn, true);

  const expired = { id: 'g2', status: 'expired' };
  assert.equal(outcomeOf(expired, []).expiredUnused, true);                          // nobody ever released it
  assert.equal(outcomeOf({ ...expired, executed_at: at(5) }, []).expiredUnused, false);

  const receipts = [
    { seq: 1, at: iso(T0), task: 1, gate: 'g3', event: 'requested' },
    { seq: 2, at: iso(T0 + MINUTE), task: 1, gate: 'g3', event: 'disputed' },
    { seq: 3, at: iso(T0 + 2 * MINUTE), task: 1, gate: 'g8', event: 'changed-outside-decision' },
    { seq: 4, at: iso(T0 + 3 * MINUTE), task: 1, gate: 'g5', event: 'released' },
  ];
  assert.equal(outcomeOf({ id: 'g3', status: 'pending' }, receipts).disputed, true);   // a receipt line says so
  assert.equal(outcomeOf({ id: 'g8', status: 'pending' }, receipts).disputed, true);   // changed outside the decision counts too
  assert.equal(outcomeOf({ id: 'g5', status: 'pending' }, receipts).disputed, false);  // another row's line is not ours
  assert.equal(outcomeOf({ id: 'g3', status: 'disputed' }, []).disputed, true);
  assert.equal(outcomeOf({ id: 'z', status: 'needs_focus' }, receipts).disputed, false);   // an unknown status counts nothing

  assert.equal(outcomeOf({ id: 'h', executed_at: at(9) }, []).ran, true);
  assert.equal(outcomeOf({ id: 'i', executed_at: null }, []).ran, false);

  const owner = { id: 'j', status: 'declined' };
  assert.equal(outcomeOf(owner, []).ownerChanged, true);                                // B2: declined
  assert.equal(outcomeOf({ ...owner, disowned: [{ at: iso(T0), by: 'builder' }] }, []).ownerChanged, true);   // …or disowned
  assert.equal(outcomeOf({ id: 'k', status: 'withdrawn', disowned: [] }, []).ownerChanged, false);            // empty is not an entry
  const overruled = { id: 'l', proposal: { kind: 'standing-go', overruled_at: iso(T0) } };
  assert.equal(outcomeOf({ ...overruled, status: 'withdrawn' }, []).ownerChanged, true);   // overruled + ended declined/withdrawn
  assert.equal(outcomeOf({ ...overruled, status: 'declined' }, []).ownerChanged, true);
  assert.equal(outcomeOf({ ...overruled, status: 'approved' }, []).ownerChanged, false);   // an overruled proposal that ran anyway is not a change of owner's call
  assert.equal(outcomeOf({ id: 'm', proposal: { kind: 'standing-go' } , status: 'declined' }, []).ownerChanged, true);
});

test('outcomeOf on empty and half-shaped input does not throw', () => {
  assert.deepEqual(Object.keys(outcomeOf(undefined, undefined)).sort(), ['approved', 'declined', 'disputed', 'expiredUnused', 'filed', 'ownerChanged', 'ran', 'withdrawn']);
  assert.equal(outcomeOf({ id: 'g1' }, [{ gate: 'g1', event: null }]).disputed, false);
});

test('sentBack: the MC stamps decide whenever a task carries them', () => {
  const g = gate('g1');                                        // requested at T0, never ran → window is T0 … now
  const withStamps = (reads) => taskOf(2, [], { mc_reads: reads, comments: [{ who: COORDINATOR, at: at(45), text: 'not accepted — one fix before the push' }] });
  assert.equal(sentBack(withStamps([{ head: 'h1', base: 'b1', at: at(30), by: COORDINATOR, verdict: 'accepted' }]), g, { now: at(60) }), 0);   // stamps win over a matching comment
  assert.equal(sentBack(withStamps([]), g, { now: at(60) }), 1);                                                          // no stamp at all → the patterns count
  const read = [{ head: 'h1', base: 'b1', at: at(30), by: COORDINATOR, verdict: 'sent_back' }];
  assert.equal(sentBack(withStamps(read), g, { now: at(60) }), 1);
  const ran = gate('g2', { executed_at: at(120) });
  assert.equal(sentBack(withStamps(read), ran, { now: at(600) }), 1);          // inside requested … executed
  assert.equal(sentBack(withStamps([{ ...read[0], at: at(-5) }]), g, { now: at(60) }), 1);   // before the row was filed: MC reads first (12-06)
  assert.equal(sentBack(withStamps([{ ...read[0], at: at(200) }]), ran, { now: at(600) }), 0);   // after it ran
});

test('sentBack (MC 12-06): a count from the previous row of the class ran, or the task began, until this row ran', () => {
  const stamp = (mins, verdict = 'sent_back') => ({ head: `h${mins}`, base: 'b', at: at(mins), by: COORDINATOR, verdict });
  const push1 = gate('g1', { cls: 'push', requested_at: at(10), executed_at: at(20) });
  const merge1 = gate('g2', { cls: 'merge', requested_at: at(30), executed_at: at(40) });
  const push2 = gate('g3', { cls: 'push', requested_at: at(100), executed_at: at(110) });
  const t = taskOf(7, [push1, merge1, push2], { created_at: at(-60),
    mc_reads: [stamp(-90), stamp(-30), stamp(5), stamp(25), stamp(50), stamp(60, 'accepted'), stamp(90), stamp(120)] });
  assert.equal(sentBack(t, push1, { now: at(600) }), 2, 'from the task start (-60) to its run (20): -30 and 5, never -90');
  assert.equal(sentBack(t, push2, { now: at(600) }), 3, 'from push1 ran (20) to its run (110): 25, 50, 90; the merge row does not reset it');
  assert.equal(sentBack(t, merge1, { now: at(600) }), 3, 'no earlier merge row: from the task start to its run (40): -30, 5, 25');
  const open = gate('g4', { cls: 'push', requested_at: at(115) });
  assert.equal(sentBack({ ...t, gates: [...t.gates, open] }, open, { now: at(130) }), 1, 'not run: from push2 ran (110) to now: 120');
  assert.equal(classRecord([t], [], { now: at(600), days: 30 }).reduce((s, r) => s + r.sentBack, 0), 8, 'rows add their counts');
});

test('sentBack: without stamps a coordinator comment counts, and only inside the window', () => {
  const bare = (comments) => taskOf(3, [], { comments });                // no mc_reads key at all → the fallback path
  const say = (who, mins, text) => [{ who, at: at(mins), text }];
  assert.equal(sentBack(bare(say(COORDINATOR, 45, 'not accepted')), gate('g3'), { now: at(60) }), 1);
  assert.equal(sentBack(bare(say('builder', 45, 'not accepted')), gate('g3'), { now: at(60) }), 0);   // the agent's own words are not MC's read
  const ran = gate('g4', { executed_at: at(120) });
  assert.equal(sentBack(bare(say(COORDINATOR, 200, 'hold the push')), ran, { now: at(600) }), 0);      // after it ran: outside the window
  assert.equal(sentBack(bare(say(COORDINATOR, -30, 'hold the push')), ran, { now: at(600) }), 1);       // before it was filed counts (MC reads first, 12-06)
  assert.equal(sentBack(bare(say(COORDINATOR, 120, 'fix before the push')), ran, { now: at(600) }), 1);   // on the edge is inside
  assert.equal(sentBack(bare(say(COORDINATOR, 30, 'looks fine to me')), gate('g5'), { now: at(60) }), 0);
  assert.equal(sentBack(undefined, undefined, {}), 0);                        // nothing shaped like a task or row
});

test('the exported SENT_BACK_PATTERNS drive the fallback on their own', () => {
  const examples = ['not accepted by MC', 'fix before the push, then re-file', 'this is not ready to push yet', 'one fix before you land it', 'hold the push for now'];
  assert.equal(SENT_BACK_PATTERNS.length, examples.length);
  SENT_BACK_PATTERNS.forEach((re, i) => {
    const bare = [{ who: COORDINATOR, at: at(10), text: examples[i] }];
    assert.ok(re.test(examples[i]), `pattern ${i} should match its own example`);
    assert.equal(sentBack(taskOf(4, [], { comments: bare }), gate('g6'), { now: at(60) }), 1);
  });
});

test('mayBeFix: a later same-class row within 24 h whose agent wrote fix wording', () => {
  const comment = (who, mins, text) => ({ who, at: at(mins), text });
  const first = gate('g1', { cls: 'self', executed_at: at(60) });            // ran an hour after T0
  const later = gate('g2', { cls: 'self', agent: 'ledger-ui', requested_at: at(60 + 360) });    // filed 6 h after the run
  const t = taskOf(5, [first, later], { comments: [comment('ledger-ui', 60 + 120, 'fixed the revert note')] });
  assert.equal(mayBeFix(t, first), true);
  assert.ok(FIX_PATTERN.test('fixes it') && FIX_PATTERN.test('fixed earlier') && FIX_PATTERN.test('revert it'));   // the pattern is exported, so a caller can reuse the exact wording
  assert.equal(FIX_PATTERN.test('the reverted merge'), false);                // \b needs a boundary: 'reverted' has none after "revert" — the brief's pattern, not mine to widen
  const noWording = taskOf(5, [first, later], { comments: [comment('ledger-ui', 60 + 120, 'landed the change')] });
  assert.equal(mayBeFix(noWording, first), false);                            // in between, but nothing about a fix
  const otherAgent = taskOf(5, [first, later], { comments: [comment('builder', 60 + 120, 'fixed it')] });
  assert.equal(mayBeFix(otherAgent, first), false);                             // the later row's agent did not write it

  const far = gate('g3', { cls: 'self', requested_at: at(60 + 48 * 60) });       // filed two days after the run
  const outside = taskOf(6, [first, far], { comments: [comment('ledger-ui', 60 + 120, 'fixed it')] });
  assert.equal(mayBeFix(outside, first), false);                                  // outside the 24 h window
  const otherCls = taskOf(7, [first, gate('g4', { cls: 'push', requested_at: at(60 + 10) })], { comments: [comment('builder', 60 + 5, 'fixed it')] });
  assert.equal(mayBeFix(otherCls, first), false);                                   // a different class is not the same row's follow-up
  const edge = taskOf(8, [first, gate('g5', { cls: 'self', agent: 'ledger-ui', requested_at: at(60 + 24 * 60) })], { comments: [comment('ledger-ui', 60 + 10, 'fix')] });
  assert.equal(mayBeFix(edge, first), true);                                         // exactly 24 h is still inside
  const neverRan = gate('g6', { cls: 'self' });                                        // no executed_at → nothing to measure from
  assert.equal(mayBeFix(taskOf(9, [neverRan], { comments: [] }), neverRan), false);
  assert.equal(mayBeFix(undefined, undefined), false);                                   // empty input does not throw
});

test('mayBeFix looks only at rows of the same class on the same task', () => {
  const first = gate('g1', { cls: 'merge', executed_at: at(0) });
  const other = gate('g2', { cls: 'merge', agent: 'ledger-ui', requested_at: at(60) });
  assert.equal(mayBeFix(taskOf(10, [first], { comments: [{ who: 'ledger-ui', at: at(30), text: 'fix' }] }), first), false);   // no later row on this task
  assert.equal(mayBeFix({ id: 11, gates: [], comments: [] }, first), false);
  assert.ok(other.id === 'g2');
});

test('the time helpers are pure nearest-rank percentiles', () => {
  assert.deepEqual([nearestRank([], 50), nearestRank([7], 50), nearestRank([7], 90)], [null, 7, 7]);          // one value
  assert.deepEqual([nearestRank([20, 10], 50), nearestRank([10, 20], 90)], [10, 20]);                        // two values: lower median, upper p90
  const five = [40, 10, 30, 20, 100];
  assert.deepEqual([nearestRank(five, 50), nearestRank(five, 90)], [30, 100]);                                 // five values
  assert.equal(nearestRank(Array.from({ length: 10 }, (_, i) => i + 1), 90), 9);                                  // same rule as the weekly reading
  assert.deepEqual(statsOf([]), { median: null, p90: null });
  assert.deepEqual(statsOf([3]), { median: 3, p90: 3 });
  assert.equal(msOf('2026-03-02T08:00:00Z'), T0);
  assert.ok([msOf('not a stamp'), msOf(null), undefined].every((x) => Number.isNaN(msOf(x))));   // an unusable stamp is NaN, never thrown or defaulted to the clock
});

/** Rows of one group, each a gate that was filed `mins` before NOW; `over` fills the rest. */
const row = (id, mins, over) => gate(id, { requested_at: iso(NOW - mins * MINUTE), ...over });

test('classRecord: the window edge is inclusive, and rows group by [cls, subShape]', () => {
  const from = NOW - DEFAULT_DAYS * DAY;
  const gates = [
    row('a', DEFAULT_DAYS * 24 * 60),                                              // exactly at the lower edge → in
    gate('b', { cls: 'push', context: ['public-repo'], requested_at: iso(from - MINUTE) }),   // one minute before the edge → out
    row('c', 10, { cls: 'self', tool: 'Edit' }),
    row('d', 20, { cls: 'self', tool: 'Write' }),                                     // same group as c: rules-edit
    row('e', 30, { context: ['deploy-on-push'] }),                                      // merge-public-or-deploy
    row('f', 60, { agent: 'ledger-ui' }),                                              // a second agent on the private merges
  ];
  const rows = classRecord([taskOf(20, gates)], [], { now: NOW, days: DEFAULT_DAYS });
  assert.deepEqual(rows.map((r) => [r.cls, r.subShape]), [['merge', 'merge-private'], ['self', 'rules-edit'], ['merge', 'merge-public-or-deploy']]);   // filed desc, then cls
  const priv = rows[0];
  assert.deepEqual([priv.filed, priv.agents], [2, 2]);                                   // a and f
  assert.deepEqual([rows[1].filed, rows[1].agents], [2, 1]);                               // c and d, both by builder
  assert.equal(rows[0].decideMinutes.median, null);                                          // nothing decided yet → no stats invented
  const empty = classRecord([], [], { now: NOW });
  assert.deepEqual(empty, []);                                                                 // an empty ledger gives no rows, not a row of zeroes
  const noRows = classRecord([taskOf(21, [])], [], { now: NOW });
  assert.deepEqual(noRows, []);
});

test('classRecord sorts by filed count first, then the class name', () => {
  const gates = [row('a', 10), row('b', 10), row('c', 10),                       // merge-private ×3
    row('d', 20, { cls: 'sql' }), row('e', 20, { cls: 'sql' }),                   // sql ×2
    row('f', 30, { cls: 'self', tool: 'Edit' })];                                  // rules-edit ×1
  assert.deepEqual(classRecord([taskOf(22, gates)], [], { now: NOW }).map((r) => [r.cls, r.filed]), [['merge', 3], ['sql', 2], ['self', 1]]);
});

test('agentRecord counts the same things per [agent, cls]', () => {
  const gates = [row('a', 5), row('b', 6, { status: 'executed', executed_at: iso(NOW - 60e3) }),                       // builder on merge ×2
    row('c', 7, { agent: 'ledger-ui' }), row('d', 8, { cls: 'sql', agent: 'ledger-ui' })];                                 // ledger-ui on two classes
  const rows = agentRecord([taskOf(27, gates)], [], { now: NOW });
  assert.deepEqual(rows.map((r) => [r.agent, r.cls, r.filed]), [['builder', 'merge', 2], ['ledger-ui', 'merge', 1], ['ledger-ui', 'sql', 1]]);
  const b = rows[0];
  assert.deepEqual([b.agents, b.ran], [1, 1]);
  assert.equal(agentRecord([], [], { now: NOW }).length, 0);
});


test('receipt lines reach the counts through outcomeOf', () => {
  const gates = [row('a', 5), row('b', 6, { cls: 'sql' })];                     // two groups, so each count stands alone
  const receipts = [{ seq: 1, at: iso(NOW), task: 28, gate: 'b', event: 'changed-outside-decision' }];
  const rows = classRecord([taskOf(28, gates)], receipts, { now: NOW });
  assert.deepEqual(rows.map((r) => [r.cls, r.disputed]), [['merge', 0], ['sql', 1]]);   // only the row with the line is disputed
});

test('classRecord measures time to decision over the rows that have both stamps', () => {
  const mk = (mins) => gate(`d${mins}`, { status: 'executed', requested_at: iso(T0), decided_at: at(mins) });   // filed at T0, decided n minutes later
  const five = classRecord([taskOf(23, [mk(10), mk(20), mk(30), mk(40), mk(100)])], [], { now: NOW }).at(-1);
  assert.deepEqual(five.decideMinutes, { median: 30, p90: 100 });                            // nearest rank on five values
  const one = classRecord([taskOf(24, [mk(45), row('x', 0)])], [], { now: NOW }).at(-1);
  assert.deepEqual(one.decideMinutes, { median: 45, p90: 45 });                                 // a single value is both the median and the p90
  const two = classRecord([taskOf(25, [mk(10), mk(70), row('y', 0)])], [], { now: NOW }).at(-1);
  assert.deepEqual(two.decideMinutes, { median: 10, p90: 70 });                                    // two values: nearest rank takes the lower one
  const pending = classRecord([taskOf(26, [row('p', 5)])], [], { now: NOW }).at(-1);
  assert.deepEqual(pending.decideMinutes, { median: null, p90: null });                             // an undecided row is not a zero-minute decision
});

test('repoChecks splits the merge-private rows by what checksByRepo says about their repo', () => {
  const ref = (repo) => ({ kind: 'pr', repo, number: 4, head: 'abc1234' });
  const say = (mins, text) => [{ who: COORDINATOR, at: iso(NOW - mins * MINUTE), text }];
  const built = [
    { task: taskOf(31, [], { comments: [] }), gate: row('a', 5, { ref: ref('acme/app'), status: 'executed', executed_at: iso(NOW - MINUTE) }) },
    { task: taskOf(32, [], { comments: say(3, 'hold the push') }), gate: row('b', 6, { agent: 'ledger-ui', ref: ref('acme/app') }) },   // sent back by MC, inside that row's window
    { task: taskOf(33, [], { comments: [] }), gate: row('c', 7, { ref: ref('acme/site'), status: 'declined', decision: 'decline' }) },       // B2's owner change
    { task: taskOf(34, [], { comments: [] }), gate: row('d', 8, { ref: ref('acme/not-in-the-map') }) },                                          // absent from the map
    { task: taskOf(35, [], { comments: [] }), gate: row('e', 9) },                                                                                          // no ref at all
    { task: taskOf(36, [], { comments: say(20, 'hold the push') }), gate: row('f', 10, { cls: 'push', context: ['public-repo'], ref: ref('acme/app') }) },   // not merge-private → ignored
  ];
  const out = repoChecks(built, { 'acme/app': true, 'acme/site': false }, { now: NOW });
  assert.deepEqual(out.withChecks.map((r) => [r.repo, r.filed]), [['acme/app', 2]]);        // the push row on acme/app does not join it
  assert.deepEqual(out.withoutChecks.map((r) => [r.repo, r.ownerChanged]), [['acme/site', 1]]);
  assert.deepEqual(out.unknown.map((r) => r.repo).sort(), ['(no ref)', 'acme/not-in-the-map']);   // a repo missing from the map is unknown, never assumed
  const app = out.withChecks[0];
  assert.deepEqual([app.ownerChanged, app.sentBack], [0, 1]);                                       // only task #32's coordinator comment counts here
});

test('repoChecks: nothing mapped yet puts every repo in unknown', () => {
  const ref = (repo) => ({ kind: 'push', repo, number: null, head: 'def5678' });
  const built = [
    { task: taskOf(40, [], { comments: [{ who: COORDINATOR, at: iso(NOW - MINUTE), text: 'not accepted' }] }), gate: row('a', 5, { ref: ref('acme/app'), status: 'declined' }) },
    { task: taskOf(41, [], {}), gate: row('b', 6, { agent: 'ledger-ui', ref: ref('acme/site'), disowned: [{ at: iso(NOW), by: 'builder' }] }) },   // B2 through a disowned entry
  ];
  const all = repoChecks(built, {}, { now: NOW });
  assert.deepEqual(all.unknown.map((r) => [r.repo, r.filed, r.ownerChanged, r.sentBack]).sort(), [
    ['acme/app', 1, 1, 1], ['acme/site', 1, 1, 0]]);                                    // a declined row and a disowned row are both owner changes
  assert.deepEqual([all.withChecks.length, all.withoutChecks.length], [0, 0]);
  const mapped = repoChecks(built, { 'acme/app': true }, { now: NOW });
  assert.equal(mapped.withChecks[0].repo, 'acme/app');
  assert.equal(mapped.unknown.length, 1);
  assert.deepEqual(repoChecks([], {}, { now: NOW }), { withChecks: [], withoutChecks: [], unknown: [] });
});

test('recordText: the reading line, with no title, command or comment text in it', () => {
  const tasks = [
    taskOf(50, [gate('g1', { status: 'executed', decision: 'approve', requested_at: at(0), decided_at: at(30), executed_at: at(45) })]),   // approved + ran, decided in 30 min
    { id: 51, owner: 'owner', title: 'SECRET-TITLE', status: 'done', history: [], comments: [{ who: COORDINATOR, at: iso(T0 + 10 * MINUTE), text: 'SECRET-COMMENT hold the push' }],
      gates: [gate('g2', { agent: 'ledger-ui', status: 'declined', decision: 'decline', requested_at: at(0), decided_at: at(60) })] },       // declined → owner changed, sent back by MC
  ];
  const rows = classRecord(tasks, [], { now: T0 + 24 * 60 * MINUTE, days: 7 });      // window wide enough for both coordinator comments
  assert.deepEqual(rows.length, 1);
  const text = recordText(rows, { days: 7 });
  const lines = text.split('\n');
  assert.equal(lines[0], 'TRACK RECORD (last 7 days)');
  assert.equal(lines.length, 2);                                                         // one line per row and nothing else
  assert.equal(lines[1], 'merge/merge-private: filed 2 · approved 1 · ran 1 · declined 1 · withdrawn 0 · expired unused 0 · disputed 0'
    + ' · owner changed 1 · sent back by MC before it 1 · may be a fix 0 · decided in median 30 min (p90 60)');   // the exact line, and B2 side by side
  const pos = (needle) => lines[1].indexOf(needle);
  assert.ok(pos('owner changed') < pos('sent back by MC before it') && pos('sent back by MC before it') < pos('may be a fix'));   // B2's pair is always side by side, in this order
  for (const secret of ['SECRET-TITLE', 'SECRET-CMD', 'SECRET-COMMENT']) assert.ok(!text.includes(secret), `${secret} leaked into the reading`);
  const cmd = JSON.stringify(rows.map((r) => [r.cls, r.subShape]));
  assert.ok(!cmd.includes('SECRET'), 'no row carries free text');
});

test('recordText: no measured times read as a dash, and an empty record is just the heading', () => {
  const rows = classRecord([taskOf(52, [row('p', 5)])], [], { now: NOW });                // one pending row: nothing decided yet
  assert.match(recordText(rows, { days: 14 }), /^TRACK RECORD \(last 14 days\)\nmerge\/merge-private: filed 1 · approved 0 · ran 0 · declined 0 · withdrawn 0 · expired unused 0 · disputed 0 · owner changed 0 · sent back by MC before it 0 · may be a fix 0 · decided in median — min \(p90 —\)$/);
  assert.equal(recordText([], { days: 3 }), 'TRACK RECORD (last 3 days)');
  assert.match(recordText(rows), /^TRACK RECORD \(last 7 days\)/);                        // the default window when none is given
});

test('recordText says nothing about what to do next', () => {
  const rows = classRecord([taskOf(53, [row('a', 5), row('b', 6, { cls: 'sql' })])], [], { now: NOW });
  const text = recordText(rows, { days: 7 }).toLowerCase();
  for (const word of ['safe', 'recommend', 'eligible', 'should', 'approve it', 'standing go']) assert.ok(!text.includes(word), `the reading nudges with "${word}"`);   // the owner decides from counts alone
});

test('track-record.mjs itself: node built-ins only, no file, network, environment or clock reads', () => {
  const src = readFileSync(new URL('../src/track-record.mjs', import.meta.url), 'utf8');
  for (const bad of ['readFile', 'child_process', 'fetch(', 'process.env', 'Date.now(', 'new Date(']) assert.ok(!src.includes(bad), `the module contains ${bad}`);   // no file, network, environment or clock read anywhere in it
  const imports = [...src.matchAll(/^import .*$/gm)].map((m) => m[0]);                      // this module needs none at all
  for (const line of imports) {
    const spec = /from ['"]([^'"]+)['"]/.exec(line)?.[1];
    assert.ok(spec?.startsWith('node:'), `import ${spec} is not a node built-in`);
  }
  assert.equal(imports.length, 0, 'the module imports nothing, so nothing can drift in');
  const firstLine = readFileSync(new URL('./track-record.test.mjs', import.meta.url), 'utf8').split('\n')[0];
  assert.match(firstLine, /^import '\.\/temp-root\.mjs';/, 'the first line of every test file is the temp-root import');   // repo convention
});

test('every documented shape survives being handed half of its fields', () => {
  const bare = [{ id: 60, gates: [{}], comments: undefined }, { id: 61 }];                   // no gates key, a gate with nothing in it
  assert.doesNotThrow(() => classRecord(bare, [], { now: NOW }));
  assert.doesNotThrow(() => agentRecord(bare, undefined, {}));                               // no options either → the default window
  assert.doesNotThrow(() => repoChecks([{ task: bare[1], gate: { id: 'x', cls: 'merge' } }], {}, {}));
  assert.doesNotThrow(() => recordText(classRecord(bare, [], { now: NOW }), undefined));
  const unknownStatus = classRecord([taskOf(62, [row('z', 10, { status: 'needs_focus', decision: null })])], [], { now: NOW });   // a status the brief does not list
  assert.deepEqual([unknownStatus.length, unknownStatus[0].filed], [1, 1]);                    // counted as filed and nothing more
});

// ── the wiring: never read by the gate code, never a write, counts only ──
test('wiring: no gate file imports the track record; the module imports nothing; the page builds no HTML from data', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  for (const f of ['../src/gates.mjs', '../src/gate-service.mjs', '../src/gate-ledger.mjs', '../src/receipt-chain.mjs', '../scripts/gate-hook.mjs', '../src/tasks.mjs'])
    assert.doesNotMatch(read(f), /track-record/, `${f} must never import the track record`);
  assert.doesNotMatch(read('../src/track-record.mjs'), /^\s*import\b/m, 'the module imports nothing');
  const page = read('../public/record.js');
  assert.doesNotMatch(page, /innerHTML|insertAdjacentHTML|outerHTML/, 'the page renders text nodes only');
  assert.doesNotMatch(page, /method:\s*['"](POST|PATCH|PUT|DELETE)/i, 'the page only reads');
  assert.match(read('../server.mjs'), /if \(url\.pathname === '\/api\/track-record' && req\.method === 'GET'\)/);
});

// ── review fixes ──
test('review: a rules re-render filed as class write (as the live rows are) reads rules-rerender', () => {
  assert.equal(subShapeOf({ cls: 'write', tool: 'Bash', command: 'cd /x && node scripts/policy-render.mjs --write overlay/POLICY.md overlay/policy.json' }), 'rules-rerender');
  assert.equal(subShapeOf({ cls: 'write', tool: 'Bash', command: 'node scripts/other.mjs --write x' }), 'write');
});
test('review: a receipt line counts only for its own task (gate ids like g1 repeat across tasks; MC\'s flag)', () => {
  const t1 = taskOf(1, [gate('g1', { status: 'executed', decision: 'approve', executed_at: at(5) })]);
  const t2 = taskOf(2, [gate('g1', { status: 'executed', decision: 'approve', executed_at: at(5) })]);
  const rows = classRecord([t1, t2], [{ seq: 1, at: at(6), task: 2, gate: 'g1', event: 'disputed', status: 'disputed' }], { now: NOW, days: 30 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].filed, 2);
  assert.equal(rows[0].disputed, 1, 'task 2\'s dispute does not reach task 1\'s g1');
  const one = classRecord([t1], [{ seq: 1, at: at(6), task: 2, gate: 'g1', event: 'disputed' }], { now: NOW, days: 30 });
  assert.equal(one[0].disputed, 0);
});

test('review: the comment fallback reads Mission Control by the names the caller passes (the board\'s are not "coordinator")', () => {
  const g = gate('g1', { requested_at: at(0) });
  const t = taskOf(3, [g], { comments: [{ who: 'mission-control-main', at: at(2), text: 'not accepted yet: one fix before the push' }] });
  assert.equal(sentBack(t, g, { now: NOW }), 0, 'the default name is the fixture one');
  assert.equal(sentBack(t, g, { now: NOW, mcNames: ['mission-control', 'mission-control-main'] }), 1);
  assert.equal(classRecord([t], [], { now: NOW, days: 30, mcNames: ['mission-control-main'] })[0].sentBack, 1);
  // stamps still win over any comment
  assert.equal(sentBack({ ...t, mc_reads: [{ head: 'a', base: 'b', verdict: 'accepted', at: at(1) }] }, g, { now: NOW, mcNames: ['mission-control-main'] }), 0);
});
