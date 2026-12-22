import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { createEmbed } from '../../utils/embeds.js';
import { targetEmbed } from '../embedColors.js';
import { Mutex } from '../../utils/mutex.js';
import { logger } from '../../utils/logger.js';
import { creatorId, platforms, searchLive, twitch, watchLink, youtube } from './providers.js';
import { alertMention } from './mentions.js';

const key = guildId => 'guild:' + guildId + ':creator_alerts';
const matches = (a, b) => a.platform === b.platform && a.creator === b.creator;
export const listAlerts = (client, guildId) => client.db.get(key(guildId), []);
export const hasRelay = () => /^[!-~]{32,256}$/.test(process.env.ALERTS_WEBHOOK_SECRET ?? '');
const hasTwitch = () => Boolean(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET);

export function alertMode(platform, events) {
    if (platform === 'youtube') {
        if (process.env.YOUTUBE_API_KEY) return 'YouTube API and public feed';
        if (events === 'video') return 'Public feed only';
        if (hasRelay()) return 'Public feed for uploads, relay for live streams';
        if (events === 'both') return 'Uploads only. Set YOUTUBE_API_KEY for live streams.';
        return null;
    }
    if (platform === 'twitch' && hasTwitch()) return 'Twitch API';
    return hasRelay() ? 'Relay only' : null;
}

async function save(client, guildId, subscriptions) {
    if (!await client.db.set(key(guildId), subscriptions)) throw new Error('Unable to save alerts');
}

export function updateAlert(client, guildId, source, settings, validate) {
    return Mutex.runExclusive(key(guildId), async () => {
        const subscriptions = structuredClone(await listAlerts(client, guildId));
        const index = subscriptions.findIndex(sub => matches(source, sub));
        if (!settings) {
            if (index === -1) return 'No matching alert found.';
            subscriptions.splice(index, 1);
        } else {
            if (index === -1 && subscriptions.length >= 20) return 'Remove an alert first. Each server can follow 20 creators.';
            // Validate the merged settings under the same lock as delivery. In
            // particular, moving a creator must recheck any saved pings there.
            const previous = subscriptions[index] ?? { ...source, events: 'both', since: Date.now(), seen: [] };
            const next = { ...previous, ...settings };
            const issue = validate?.(next);
            if (issue) return issue;
            if (index === -1) subscriptions.push(next);
            else subscriptions[index] = next;
        }
        await save(client, guildId, subscriptions);
        return null;
    });
}

// Test posts use the current destination and audience without ever recording
// a synthetic event or consuming a later notification.
export function withTestAlert(client, guildId, source, post) {
    return Mutex.runExclusive(key(guildId), async () => {
        const subscriptions = await listAlerts(client, guildId);
        return post(subscriptions.find(item => matches(source, item)));
    });
}

export function alertEmbed(source, event, { test = false, description } = {}) {
    const name = (event.name || source.creator || 'Example creator').slice(0, 60);
    const label = event.kind === 'live' ? 'Live now' : 'New video';
    const title = [test && 'TEST', label, name, event.title].filter(Boolean).join(' • ');
    const url = event.id ? watchLink(source, event) : null;
    if (!url && !test) return null;
    const embed = createEmbed({ title, description, url, author: platforms[source.platform], timestamp: true });
    return targetEmbed(embed, 'alerts');
}

function skipReason(sub, event) {
    if (!sub || (sub.events !== 'both' && sub.events !== event.kind)) return 'unmatched';
    if (sub.seen.includes(event.kind + ':' + event.id)) return 'duplicate';
    if (sub.platform === 'youtube' && event.kind === 'video' && sub.seen.includes('live:' + event.id)) {
        return 'duplicate';
    }
    if ('published' in event && event.kind === 'video' && !(event.published > sub.since)) return 'old';
    return null;
}

// Keep lookup and deduplication inside the same lock as edits. A slow API
// request must never restore a deleted subscription or post to its old channel.
export function deliver(client, guildId, source, event) {
    return Mutex.runExclusive(key(guildId), async () => {
        const subscriptions = structuredClone(await listAlerts(client, guildId));
        const sub = subscriptions.find(item => matches(source, item));
        const reason = skipReason(sub, event);
        if (reason) return reason;
        const embed = alertEmbed(sub, event);
        if (!embed) return 'invalid';
        // Check again here in case the guild locked while a provider request
        // was in flight. Leave the event unseen so it can be retried later.
        if (await client.isSecurityLocked?.(guildId)) return 'locked';
        const channel = client.guilds.cache.get(guildId)?.channels.cache.get(sub.channelId);
        if (!channel?.isSendable()) throw new Error('Announcement channel unavailable');
        // Only a saved target can enter message content. Provider data stays in the embed.
        const { content, allowedMentions, issue } = alertMention(channel, sub[event.kind + 'Ping']);
        if (issue) logger.warn('Sending creator alert without a ping. ' + issue, { guildId, channelId: sub.channelId });
        await channel.send({ content, embeds: [embed], allowedMentions });
        sub.seen = [...sub.seen.slice(-99), event.kind + ':' + event.id];
        await save(client, guildId, subscriptions);
        return 'sent';
    });
}

const relaySchema = z.object({
    guildId: z.string().regex(/^\d{17,20}$/),
    platform: z.enum(['youtube', 'twitch', 'tiktok']),
    creator: z.string().max(32),
    kind: z.enum(['live', 'video']),
    id: z.string().max(24),
    title: z.string().max(160).regex(/^(?!.*(?:https?:|www\.|discord\.gg|<|>|\[|\]|@))[\p{L}\p{M}\p{N}\p{P}\p{S} ]*$/iu).optional(),
}).strict();

export async function alertsWebhook(req, res, client, parseBody) {
    if (!hasRelay()) return res.sendStatus(404);
    const auth = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from('Bearer ' + process.env.ALERTS_WEBHOOK_SECRET);
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return res.sendStatus(401);
    if (parseBody) {
        if (!req.is('application/json')) return res.sendStatus(415);
        await parseBody(req, res);
    }
    const parsed = relaySchema.safeParse(req.body);
    if (!parsed.success) return res.sendStatus(400);
    const event = parsed.data;
    event.creator = creatorId(event.platform, event.creator);
    if (!watchLink(event, event)) return res.sendStatus(400);
    if (!client.isReady()) return res.sendStatus(503);
    try {
        const result = await deliver(client, event.guildId, event, event);
        if (result === 'locked') return res.sendStatus(503);
        return res.sendStatus(result === 'unmatched' ? 404 : 204);
    } catch {
        logger.warn('Could not deliver alert relay for guild ' + event.guildId);
        return res.sendStatus(503);
    }
}

export async function pollAlerts(client, searchIndex = null) {
    if (!client.isReady()) return;
    // Group subscriptions so each source is requested only once per pass.
    const sources = new Map();
    for (const guildId of client.guilds.cache.keys()) {
        const subscriptions = await listAlerts(client, guildId);
        if (!subscriptions.length || await client.isSecurityLocked?.(guildId)) continue;
        for (const sub of subscriptions) {
            if (sub.platform === 'tiktok' || (sub.platform === 'twitch' && !hasTwitch())) continue;
            const id = sub.platform + ':' + sub.creator;
            if (!sources.has(id)) sources.set(id, {
                platform: sub.platform, creator: sub.creator, subscriptions: new Map(), live: false,
            });
            const source = sources.get(id);
            source.subscriptions.set(guildId, sub);
            if (sub.events !== 'video') source.live = true;
        }
    }
    const live = [...sources.values()].filter(sub => sub.platform === 'youtube' && sub.live);
    async function run(source, provider) {
        try {
            const events = await provider(source.creator);
            for (const event of events) {
                for (const [guildId, sub] of source.subscriptions) {
                    // Avoid one PostgreSQL round trip per old feed entry.
                    if (skipReason(sub, event)) continue;
                    try {
                        await deliver(client, guildId, source, event);
                    } catch {
                        logger.warn('Failed to post creator alert for guild ' + guildId);
                    }
                }
            }
        } catch (error) {
            const status = typeof error.cause === 'number' ? ' HTTP ' + error.cause : '';
            logger.warn('Could not check ' + source.platform + ' creator ' + source.creator + status);
        }
    }
    if (searchIndex !== null && process.env.YOUTUBE_API_KEY && live.length) {
        await run(live[searchIndex % live.length], searchLive);
    }
    for (const source of sources.values()) {
        await run(source, source.platform === 'youtube' ? youtube : twitch);
    }
}

const started = new WeakSet();
export function startAlerts(client) {
    if (started.has(client)) return;
    started.add(client);
    let tick = 0;
    async function poll() {
        try {
            await pollAlerts(client, tick % 6 === 0 ? tick / 6 : null);
        } catch {
            logger.warn('Could not load creator alerts');
        } finally {
            tick++;
            setTimeout(poll, 180000).unref();
        }
    }
    void poll();
}
