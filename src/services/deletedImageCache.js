import { discordImageUpload, downloadImage } from '../commands/Tools/modules/embedImages.js';
import { getGuildConfig } from './config/guildConfig.js';
import { EVENT_TYPES, getIgnoreList, isEventEnabled, isPrivateAudit, resolveLogChannel } from './loggingService.js';

const entries = new Map();
const maxAge = 10 * 60_000;
const maxFile = 2 * 1024 * 1024;
const maxBytes = 32 * 1024 * 1024;
const maxEntries = 500;
let reserved = 0;
let downloading = 0;

function uploads(message) {
  const files = [];
  for (const file of message.attachments?.values() ?? []) {
    const spoiler = file.spoiler || file.name?.startsWith('SPOILER_');
    const name = `${spoiler ? 'SPOILER_' : ''}deletion-${message.id}-${files.length + 1}`;
    const upload = discordImageUpload(file, name);
    if (upload && !file.ephemeral && !upload.url.includes('/ephemeral-attachments/')) {
      files.push({ ...upload, id: file.id });
    }
  }
  return files;
}

export function imageCount(message) {
  return uploads(message).length;
}

function discard(entry) {
  if (entries.get(entry.key) !== entry) return;
  entries.delete(entry.key);
  clearTimeout(entry.timer);
  reserved -= entry.bytes;
}

export function clearImages(guildId) {
  for (const entry of entries.values()) {
    if (entry.guildId === guildId) discard(entry);
  }
}

async function allowedDestination(message, entry) {
  const config = await getGuildConfig(message.client, entry.guildId);
  const ignore = getIgnoreList(config);
  const audit = resolveLogChannel(config, 'audit');
  if (!audit || audit === entry.channelId || config.logging?.deletedImages !== true
      || ignore.users?.includes(entry.authorId) || ignore.channels?.includes(entry.channelId)
      || message.channel?.nsfw || message.channel?.parent?.nsfw
      || message.client.isSecurityLocked?.(entry.guildId)
      || !(isEventEnabled(config, EVENT_TYPES.MESSAGE_DELETE)
        || isEventEnabled(config, EVENT_TYPES.MESSAGE_BULK_DELETE))) return null;
  return isPrivateAudit(message.guild.channels.cache.get(audit)) ? audit : null;
}

async function capture(message, entry, files) {
  entry.audit = await allowedDestination(message, entry);
  if (!entry.audit || entries.get(entry.key) !== entry || downloading >= 8) return;
  const size = files.reduce((sum, file) => sum + file.size, 0);
  for (const old of entries.values()) {
    if (reserved + size <= maxBytes) break;
    if (old.bytes) discard(old);
  }
  if (reserved + size > maxBytes) return;
  // A replacement or opt-out can discard the entry while downloads are pending.
  // Keep their bytes reserved until the requests actually finish.
  reserved += size;
  downloading++;
  try {
    const results = await Promise.allSettled(files.map(downloadImage));
    if (entries.get(entry.key) !== entry) return;
    for (const [i, result] of results.entries()) {
      if (result.status !== 'fulfilled') continue;
      // Keep only the identity needed to exclude images removed in an edit.
      entry.images.push({ id: files[i].id ?? files[i].url, upload: result.value });
      entry.bytes += result.value.attachment.length;
    }
  } finally {
    downloading--;
    reserved -= size - entry.bytes;
  }
}

export async function rememberImages(message) {
  if (!message.guild?.id || !message.id) return;
  const key = `${message.guild.id}:${message.id}`;
  const previous = entries.get(key);
  if (previous) discard(previous);
  const channelId = message.channelId ?? message.channel?.id;
  if (!channelId || !message.author?.id) return;
  const files = uploads(message).filter(file => file.size <= maxFile).slice(0, 3);
  if (!files.length) return;
  if (entries.size >= maxEntries) discard(entries.values().next().value);
  const entry = {
    key, guildId: message.guild.id, channelId, authorId: message.author.id,
    expires: Date.now() + maxAge, images: [], bytes: 0,
  };
  entry.timer = setTimeout(() => discard(entry), maxAge).unref();
  entries.set(key, entry);
  // A fast deletion can arrive before even the configuration read finishes.
  entry.ready = capture(message, entry, files).catch(() => {}).finally(() => {
    if (!entry.bytes) discard(entry);
  });
  await entry.ready;
}

export async function takeImages(message) {
  const entry = entries.get(`${message.guild?.id}:${message.id}`);
  if (!entry || entry.channelId !== (message.channelId ?? message.channel?.id)) return [];
  await entry.ready;
  if (entries.get(entry.key) !== entry) return [];
  try {
    if (entry.audit !== await allowedDestination(message, entry)
        || entries.get(entry.key) !== entry || Date.now() >= entry.expires) return [];
    const current = message.partial ? null : new Set(uploads(message).map(file => file.id ?? file.url));
    return entry.images.filter(({ id }) => !current || current.has(id)).map(({ upload }) => upload);
  } catch {
    return [];
  } finally {
    discard(entry);
  }
}
