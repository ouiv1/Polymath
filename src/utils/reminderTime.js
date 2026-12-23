const seconds = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
const dateTime = /^(\d{4}-\d{2}-\d{2})[ T]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?)(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d| UTC)?$/i;

export function parseReminderTime(input, now = Date.now()) {
    const value = typeof input === 'string' ? input.trim() : '';
    const unix = value.match(/^(\d{1,12})$/) ?? value.match(/^<t:(\d{1,12})(?::[tTdDfFR])?>$/);
    const date = value.match(dateTime);
    let dueAt;

    if (unix) {
        dueAt = Number(unix[1]) * 1000;
    } else if (date) {
        const [, day, time, zone] = date;
        // Check the calendar day before applying the offset. Date.parse can roll Feb 30 into March.
        const midnight = new Date(day + 'T00:00:00Z');
        if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(day)) {
            throw new RangeError('Choose a valid calendar date.');
        }
        const offset = zone && /^[+-]/.test(zone) ? zone : 'Z';
        dueAt = Date.parse(`${day}T${time}${offset}`);
    } else if (/^(?:\d+\s*[wdhms]\s*)+$/i.test(value)) {
        dueAt = now;
        for (const [, count, unit] of value.toLowerCase().matchAll(/(\d+)\s*([wdhms])/g)) {
            dueAt += Number(count) * seconds[unit] * 1000;
        }
    } else {
        throw new RangeError('Use a duration like 1h30m, a date like YYYY-MM-DD HH:mm (UTC), or a Discord or Unix timestamp in seconds.');
    }

    if (!Number.isSafeInteger(dueAt) || dueAt >= Date.UTC(10000, 0, 1)) {
        throw new RangeError('Choose a reminder time before the year 10000.');
    }
    if (dueAt <= now) throw new RangeError('Choose a reminder time in the future.');
    return dueAt;
}
