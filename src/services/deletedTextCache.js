import { MessageFlags } from 'discord.js';
import { redactedExcerpt } from '../utils/logPrivacy.js';
import { getGuildConfig } from './config/guildConfig.js';
import { EVENT_TYPES, getIgnoreList, isEventEnabled, isPrivateAudit, resolveLogChannel } from './loggingService.js';

// Discord may evict the original message before it delivers the deletion event.
const entries = new Map();
const lifetime = 10 * 60_000;
const limit = 1000;

function discard(entry) {
  if (!entry || entries.get(entry.key) !== entry) return;
  entries.delete(entry.key);
  clearTimeout(entry.timer);
}

export function clearText(guildId) {
  for (const entry of entries.values()) {
    if (entry.guildId === guildId) discard(entry);
  }
}

async function destination(message, entry) {
  const config = await getGuildConfig(message.client, entry.guildId);
  const auditId = resolveLogChannel(config, 'audit');
  const ignore = getIgnoreList(config);
  if (!auditId || auditId === entry.channelId || config.logging?.deletedText !== true ||
      ignore.users?.includes(entry.authorId) || ignore.channels?.includes(entry.channelId) ||
      message.client.isSecurityLocked?.(entry.guildId) || message.channel?.nsfw || message.channel?.parent?.nsfw ||
      !(isEventEnabled(config, EVENT_TYPES.MESSAGE_DELETE) || isEventEnabled(config, EVENT_TYPES.MESSAGE_BULK_DELETE))) return null;
  return isPrivateAudit(message.guild.channels.cache.get(auditId)) ? auditId : null;
}

export async function rememberText(message) {
  const guildId = message.guild?.id;
  if (!guildId || !message.id) return;
  const key = `${guildId}:${message.id}`;
  discard(entries.get(key));
  const channelId = message.channelId ?? message.channel?.id;
  const authorId = message.author?.id;
  if (!channelId || !authorId || !message.content || message.partial || message.flags?.has(MessageFlags.Ephemeral)) return;
  if (entries.size >= limit) discard(entries.values().next().value);
  const entry = { key, guildId, channelId, authorId, expires: Date.now() + lifetime };
  entry.timer = setTimeout(() => discard(entry), lifetime).unref();
  entries.set(key, entry);
  // Register pending work before reading the settings so instant deletions can wait for it.
  entry.ready = destination(message, entry).then(auditId => {
    if (!auditId || entries.get(key) !== entry || !message.content) return discard(entry);
    entry.snapshot = { authorId, bot: !!message.author?.bot, text: redactedExcerpt(message.content, 1500), auditId };
  }).catch(() => discard(entry));
  await entry.ready;
}

// Read the last known version before an edit replaces the deletion snapshot.
export function previousText(message) {
  const entry = entries.get(`${message.guild?.id}:${message.id}`);
  if (!entry || entry.channelId !== (message.channelId ?? message.channel?.id) ||
      entry.authorId !== message.author?.id || Date.now() >= entry.expires) return null;
  return entry.snapshot ?? null;
}

export async function takeText(message) {
  const entry = entries.get(`${message.guild?.id}:${message.id}`);
  if (!entry || entry.channelId !== (message.channelId ?? message.channel?.id)) return null;
  if (!message.partial) {
    discard(entry);
    return null;
  }
  try {
    await entry.ready;
    if (!entry.snapshot || entry.snapshot.auditId !== await destination(message, entry) ||
        entries.get(entry.key) !== entry || Date.now() >= entry.expires) return null;
    return entry.snapshot;
  } catch {
    return null;
  } finally {
    discard(entry);
  }
}
