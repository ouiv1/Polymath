import { randomBytes } from 'node:crypto';
import { createEmbed } from '../utils/embeds.js';
import { REMINDER_PREFIX, getReminderKey, getReminderPrefix } from '../utils/database/keys.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { isCommandEnabled } from './commandAccessService.js';
import { targetEmbed } from './embedColors.js';
import { resolveReminderChannel } from './reminderPermissions.js';

const maxPending = 10;
const overdueLimit = 7 * 24 * 60 * 60 * 1000;
const awaitingCleanup = new Set();
const pendingAdvances = new Map();

async function save(db, item) {
    if (!await db.set(getReminderKey(item), item)) {
        throw new Error('Could not save reminder');
    }
}

export async function scheduleReminder(guild, item) {
    const db = guild.client.db;
    const scope = getReminderPrefix(guild.id, item.ownerId);
    await resolveReminderChannel(guild, item);
    await Mutex.runExclusive(scope, async () => {
        if ((await db.list(scope)).length >= maxPending) {
            throw new RangeError(`You have ${maxPending} pending reminders here. Cancel one before adding another.`);
        }
        await save(db, { ...item, guildId: guild.id });
    });
}

export async function listReminders(db, guildId, ownerId) {
    const items = await db.getReminderSummaries(guildId, ownerId);
    return items.filter(item => !awaitingCleanup.has(getReminderKey(item))).sort((a, b) => a.dueAt - b.dueAt);
}

// Lock before listing because a delivery moves the key to its next deadline.
export async function cancelReminders(db, guildId, ownerId, id = null) {
    const scope = getReminderPrefix(guildId, ownerId);
    return Mutex.runExclusive(scope, async () => {
        let count = 0;
        for (const key of await db.list(scope)) {
            if (id !== null && key.split(':').at(-1) !== id) continue;
            if (!await db.delete(key)) throw new Error('Could not cancel reminder');
            pendingAdvances.delete(key);
            if (!awaitingCleanup.delete(key)) count++;
        }
        return count;
    });
}

export function reminderPing({ roleId, userId }) {
    if (roleId) return `<@&${roleId}>`;
    if (userId) return `<@${userId}>`;
    return undefined;
}

function payload(item) {
    const { id, guildId, ownerId, userId, roleId, message, imageUrl, imageData } = item;
    const embed = createEmbed({
        title: '⏰ Reminder',
        description: message,
        image: imageUrl,
        fields: [{ name: 'Scheduled by', value: `<@${ownerId}>` }],
        timestamp: new Date(item.dueAt),
    });
    return {
        content: reminderPing(item),
        allowedMentions: { parse: [], users: userId ? [userId] : [], roles: roleId ? [roleId] : [] },
        embeds: [targetEmbed(embed, 'reminder', guildId)],
        files: imageData ? [{ name: imageUrl.slice('attachment://'.length), attachment: Buffer.from(imageData, 'base64') }] : [],
        // Retries share a nonce, distinct occurrences get fresh ones.
        nonce: item.nonce ?? id,
        enforceNonce: true,
    };
}

async function deliver(guild, key, now) {
    const client = guild.client;
    const item = await client.db.get(key);
    if (!item || getReminderKey(item) !== key || item.retryAt > now || client.isSecurityLocked(guild.id)) return;
    try {
        if (!await isCommandEnabled(client, guild.id, 'reminder set', 'Tools')) {
            throw new RangeError('Reminders disabled');
        }
        const channel = await resolveReminderChannel(guild, item);
        await channel.send(payload(item));
    } catch (error) {
        if (client.isSecurityLocked(guild.id)) return;
        const permanent = error instanceof RangeError || [400, 403, 404].includes(error.status);
        const attempts = (item.attempts ?? 0) + 1;
        const retry = !permanent && attempts < 3;
        logger.warn('Reminder delivery failed', { id: item.id, code: error.code, attempts, retry });
        if (retry) {
            await save(client.db, { ...item, attempts, retryAt: now + 30_000 });
            return;
        }
        return clearProcessed(client.db, key);
    }
    if (item.interval && item.remaining !== 1) {
        const elapsed = Math.max(now, Date.now()) - item.dueAt;
        const dueAt = item.dueAt + (Math.floor(elapsed / item.interval) + 1) * item.interval;
        if (dueAt < Date.UTC(10000, 0, 1)) {
            const changes = { dueAt, remaining: item.remaining == null ? null : item.remaining - 1,
                nonce: randomBytes(12).toString('hex') };
            pendingAdvances.set(key, { nextKey: getReminderKey({ ...item, dueAt }), changes });
            return advance(client.db, key);
        }
    }
    await clearProcessed(client.db, key);
}

async function advance(db, key) {
    const { nextKey, changes } = pendingAdvances.get(key);
    await db.advanceReminder(key, nextKey, changes);
    pendingAdvances.delete(key);
}

// If storage fails just after a ping, subsequent ticks retry only the deletion.
async function clearProcessed(db, key) {
    awaitingCleanup.add(key);
    if (!await db.delete(key)) throw new Error('Could not clear processed reminder');
    awaitingCleanup.delete(key);
}

export async function checkReminders(client, now = Date.now()) {
    if (!client.isReady()) return;
    for (const key of await client.db.list(REMINDER_PREFIX)) {
        const [, guildId, ownerId, deadline] = key.split(':');
        const overdue = now - Number(deadline);
        if (!Number.isFinite(overdue) || overdue < 0) continue;
        try {
            await Mutex.runExclusive(getReminderPrefix(guildId, ownerId), async () => {
                if (pendingAdvances.has(key)) return advance(client.db, key);
                if (awaitingCleanup.has(key) || overdue > overdueLimit) return clearProcessed(client.db, key);
                const guild = client.guilds.cache.get(guildId);
                if (guild?.available && !client.isSecurityLocked(guildId)) await deliver(guild, key, now);
            });
        } catch (error) {
            logger.warn('Reminder storage failed', { guildId, code: error.code });
        }
    }
}
