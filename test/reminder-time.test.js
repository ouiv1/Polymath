import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReminderTime } from '../src/utils/reminderTime.js';

const now = Date.parse('2027-01-01T00:00:00.350Z');

test('relative reminders combine weeks, days, hours, minutes and seconds', () => {
    for (const [value, seconds] of [['20s', 20], ['1w', 604800], ['1d 2h30m', 95400], [' 1 H 5s ', 3605]]) {
        assert.equal(parseReminderTime(value, now), now + seconds * 1000);
    }
});

test('absolute reminders default to UTC and honor explicit offsets across day boundaries', () => {
    const dueAt = Date.parse('2028-02-29T23:30:00Z');
    for (const input of ['2028-02-29 23:30', '2028-02-29 23:30 UTC', '2028-02-29T23:30:00Z',
        '2028-03-01T00:30+01:00', '2028-02-29 18:30-0500']) {
        assert.equal(parseReminderTime(input, now), dueAt);
    }
});

test('Unix seconds and Discord timestamps identify the same instant', () => {
    for (const input of ['1900000000', '<t:1900000000>', '<t:1900000000:R>', '<t:1900000000:F>']) {
        assert.equal(parseReminderTime(input, now), 1900000000000);
    }
});

test('reminders reject invalid dates, partial matches, overflows and nonfuture times', () => {
    for (const input of [null, '', '0m', '-5m', '2.5h', '5m later', '1h30', '999999999999999999w',
        '1900000000000', '<t:1900000000:x>', '2027-02-29 10:30', '2028-02-30T00:30+01:00',
        '2028-13-10 12:00', '2028-01-01 24:00', '2028-01-01T12:60Z', '2028-01-01T10:30+25:00',
        '2027-01-01T00:00:00.350Z', '2026-12-31 18:30', '<t:1234567890>']) {
        assert.throws(() => parseReminderTime(input, now), RangeError, String(input));
    }
});
