import assert from 'node:assert/strict';
import { activeBreak, breakOccurrence, validBreaks, MAX_BREAK_MESSAGE_LENGTH } from '../src/lib/breaks.js';

const schedule = [{ time: '09:05', message: 'Stretch and drink water.' }, { time: '13:30', message: 'Lunch break' }];
assert.equal(validBreaks(schedule), true);
for (const invalid of [null, {}, [{ time: '9:05', message: 'text' }], [{ time: '24:00', message: 'text' }], [{ time: '09:60', message: 'text' }], [{ time: '09:05', message: '  ' }], [schedule[0], schedule[0]], [{ ...schedule[0], message: 4 }]]) {
    assert.equal(validBreaks(invalid), false, JSON.stringify(invalid));
}
assert.equal(validBreaks([{ time: '09:05', message: 'x'.repeat(MAX_BREAK_MESSAGE_LENGTH) }]), true);
assert.equal(validBreaks([{ time: '09:05', message: 'x'.repeat(MAX_BREAK_MESSAGE_LENGTH + 1) }]), false);
/** @param {string} iso */
const date = (iso) => Date.parse(iso);
assert.deepEqual(activeBreak(schedule, date('2026-01-01T01:05:00.000Z'), 'Asia/Manila'), schedule[0]);
assert.deepEqual(activeBreak(schedule, date('2026-01-01T01:05:09.999Z'), 'Asia/Manila'), schedule[0]);
assert.equal(activeBreak(schedule, date('2026-01-01T01:05:10.000Z'), 'Asia/Manila'), null);
assert.equal(activeBreak(schedule, date('2026-01-01T01:05:59.000Z'), 'Asia/Manila'), null);
assert.equal(activeBreak(schedule, date('2026-01-01T01:06:00.000Z'), 'Asia/Manila'), null);
assert.equal(activeBreak(schedule, date('2026-01-01T01:05:05.000Z'), 'UTC'), null);
assert.equal(activeBreak(schedule, date('2026-01-01T13:30:02.000Z'), 'UTC')?.message, 'Lunch break');
assert.equal(activeBreak(schedule, null, 'Asia/Manila'), null);
assert.equal(activeBreak(schedule, date('2026-01-01T01:05:01Z'), null), null);
assert.equal(activeBreak({ malformed: true }, date('2026-01-01T01:05:01Z'), 'Asia/Manila'), null);
const folded = [{ time: '01:30', message: 'Fall break' }];
const first = date('2026-11-01T05:30:05Z');
const second = date('2026-11-01T06:30:05Z');
assert.deepEqual(activeBreak(folded, first, 'America/New_York', date('2026-11-01T05:00:00Z')), folded[0]);
assert.equal(activeBreak(folded, second, 'America/New_York', date('2026-11-01T05:00:00Z')), null);
assert.deepEqual(activeBreak(folded, second, 'America/New_York', date('2026-11-01T05:30:06Z')), folded[0]);
assert.deepEqual(activeBreak(folded, second, 'America/New_York', date('2026-11-01T06:00:00Z')), folded[0]);
assert.equal(activeBreak(folded, second + 10_000, 'America/New_York', date('2026-11-01T06:00:00Z')), null);
assert.equal(breakOccurrence(schedule, date('2026-01-01T01:05:09.999Z'), 'Asia/Manila', date('2026-01-01T00:00:00Z'), null), '2026-01-01T09:05');
assert.equal(breakOccurrence(schedule, date('2026-01-01T01:05:10Z'), 'Asia/Manila', date('2026-01-01T00:00:00Z'), null), null);
assert.equal(breakOccurrence(schedule, date('2026-01-01T01:05:01Z'), 'Asia/Manila', date('2026-01-01T02:00:00Z'), null), null);
assert.equal(breakOccurrence(schedule, date('2026-01-01T01:05:01Z'), 'Asia/Manila', date('2026-01-01T00:00:00Z'), date('2026-01-01T01:05:01Z')), null);
assert.equal(breakOccurrence(folded, first, 'America/New_York', date('2026-11-01T05:00:00Z'), null), '2026-11-01T01:30');
assert.equal(breakOccurrence(folded, second, 'America/New_York', date('2026-11-01T05:00:00Z'), null), null);
console.log('Break schedule tests passed.');
