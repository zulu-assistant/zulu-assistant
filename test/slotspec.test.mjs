import './temp-root.mjs';   // first: one temp folder per test process, removed at exit (#665)
import test from 'node:test';
import assert from 'node:assert/strict';
import { lastDueSlot, nextSlot, slotsInWindow } from '../src/status.mjs';

// daily with two times (#968): the business monitors run at daily:00:40,16:05 (a dashboard plist test misread it once)
test('daily with two times: each slot is its own, before, between and after them', () => {
  const spec = 'daily:00:40,16:05';
  assert.deepEqual(lastDueSlot(spec, new Date(2026, 11, 5, 0, 30)), new Date(2026, 11, 4, 16, 5), 'before the first: yesterday\'s second');
  assert.deepEqual(lastDueSlot(spec, new Date(2026, 11, 5, 9, 0)), new Date(2026, 11, 5, 0, 40), 'between: today\'s first');
  assert.deepEqual(lastDueSlot(spec, new Date(2026, 11, 5, 18, 0)), new Date(2026, 11, 5, 16, 5), 'after: today\'s second');
  assert.deepEqual(nextSlot(spec, new Date(2026, 11, 5, 9, 0)), new Date(2026, 11, 5, 16, 5));
  assert.deepEqual(nextSlot(spec, new Date(2026, 11, 5, 18, 0)), new Date(2026, 11, 6, 0, 40));
  // the 24 h timeline shows both marks inside ±12 h of noon
  assert.deepEqual(slotsInWindow(spec, new Date(2026, 11, 5, 12, 0)).map(Number).sort(), [new Date(2026, 11, 5, 0, 40), new Date(2026, 11, 5, 16, 5)].map(Number));
});

// monthly:D:HH:MM — added for com.example.monthly-job (monthly:1:05:17)

test('monthly lastDueSlot: mid-month points back to this month\'s slot', () => {
  const due = lastDueSlot('monthly:1:05:17', new Date(2026, 7, 18, 12, 0));
  assert.deepEqual(due, new Date(2026, 7, 1, 5, 17));
});

test('monthly lastDueSlot: before the slot on day 1 points to previous month', () => {
  const due = lastDueSlot('monthly:1:05:17', new Date(2026, 7, 1, 4, 0));
  assert.deepEqual(due, new Date(2026, 6, 1, 5, 17));
});

test('monthly lastDueSlot: day 28 never rolls over a short month', () => {
  const due = lastDueSlot('monthly:28:09:00', new Date(2026, 2, 5, 12, 0));
  assert.deepEqual(due, new Date(2026, 1, 28, 9, 0));
});

test('monthly nextSlot: finds the next month within horizon', () => {
  const next = nextSlot('monthly:1:05:17', new Date(2026, 7, 18, 12, 0));
  assert.deepEqual(next, new Date(2026, 8, 1, 5, 17));
});

test('monthly slotsInWindow: slot appears only when inside ±12h', () => {
  assert.equal(slotsInWindow('monthly:1:05:17', new Date(2026, 7, 18, 12, 0)).length, 0);
  const near = slotsInWindow('monthly:1:05:17', new Date(2026, 7, 1, 10, 0));
  assert.equal(near.length, 1);
  assert.deepEqual(near[0], new Date(2026, 7, 1, 5, 17));
});
