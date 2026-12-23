import { ChannelType, Events } from 'discord.js';
import { getGuildConfig } from './config/guildConfig.js';
import { EVENT_TYPES, getIgnoreList, isEventEnabled, isPrivateAudit, resolveLogChannel } from './loggingService.js';

const permissions = ['ViewChannel', 'SendMessages', 'EmbedLinks'];
const groups = {
  deletions: [EVENT_TYPES.MESSAGE_DELETE, EVENT_TYPES.MESSAGE_BULK_DELETE],
  voice: [EVENT_TYPES.VOICE_JOIN, EVENT_TYPES.VOICE_LEAVE, EVENT_TYPES.VOICE_MOVE],
  edits: [EVENT_TYPES.MESSAGE_EDIT],
  purges: [EVENT_TYPES.MODERATION_PURGE],
};

export function inspectLogging(guild, config) {
  const audit = resolveLogChannel(config, 'audit');
  const channel = audit && guild.channels.cache.get(audit);
  const me = guild.members.me;
  const perms = channel && me && channel.permissionsFor(me);
  const missing = permissions.filter(p => !perms?.has(p));
  const destination = !audit ? 'unset' : !channel ? 'unavailable' :
    channel.type !== ChannelType.GuildText ? 'wrong type' : missing.length ? 'missing ' + missing.join(', ') : 'ready';
  const ignore = getIgnoreList(config);
  const logging = config.logging ?? {};
  const namedLogs = [...guild.channels.cache.values()].filter(c =>
    c.type === ChannelType.GuildText && /^logs?$/i.test(c.name));
  const match = namedLogs.some(c => c.id === audit) ? 'selected' :
    namedLogs.length ? 'different' : 'none';
  const categories = Object.entries(groups).map(([name, events]) =>
    name + ' ' + events.filter(type => isEventEnabled(config, type)).length + '/' + events.length);
  const summary = [
    logging.enabled ? 'enabled' : 'disabled', 'audit ' + destination, 'logs match ' + match,
    ...categories, 'ignored users ' + (ignore.users?.length ?? 0), 'ignored channels ' + (ignore.channels?.length ?? 0),
    'private ' + isPrivateAudit(channel), 'text ' + !!(logging.deletedText || process.env.LOG_MESSAGE_CONTENT === 'true'),
    'edit previews ' + !!((logging.editedText ?? logging.deletedText) || process.env.LOG_MESSAGE_CONTENT === 'true'),
    'images ' + !!logging.deletedImages, 'attach ' + !!perms?.has('AttachFiles'),
  ].join(' · ');
  return { summary, audit, destination, categories };
}

// Inspect only the bot's own audit titles. Never store or log the message bodies.
export async function recentAudit(guild, audit) {
  const channel = guild.channels.cache.get(audit);
  const me = guild.members.me;
  if (!channel || !me || !channel.permissionsFor(me)?.has('ReadMessageHistory')) return 'History unavailable';
  const messages = await channel.messages.fetch({ limit: 50, cache: false });
  let voice = 0, deleted = 0, edits = 0;
  for (const message of messages.values()) {
    if (message.author?.id !== me.id) continue;
    const title = message.embeds?.[0]?.title;
    if (['Joined voice channel', 'Left voice channel', 'Moved between voice channels'].includes(title)) voice++;
    if (['Message deleted', 'Bulk message deletion'].includes(title)) deleted++;
    if (title === 'Message edited') edits++;
  }
  return `Last ${messages.size} posts · voice logs ${voice} · deletion logs ${deleted} · edit logs ${edits}`;
}

// Only capabilities and counts go to the host. No channel names, IDs or message data.
export async function loggingHealth(client) {
  const counts = new Map();
  for (const guild of client.guilds.cache.values()) {
    const config = await getGuildConfig(client, guild.id);
    const { summary } = inspectLogging(guild, config);
    counts.set(summary, (counts.get(summary) ?? 0) + 1);
  }
  const listeners = [Events.MessageDelete, Events.MessageBulkDelete, Events.MessageUpdate, Events.VoiceStateUpdate]
    .filter(name => client.listenerCount(name) === 0);
  return [listeners.length ? 'Missing handlers ' + listeners.join(', ') : 'Handlers loaded',
    ...Array.from(counts, ([status, count]) => count + ' server(s) · ' + status)].join(' | ');
}

export function loggingReport(interaction, config) {
  const { audit, destination, categories } = inspectLogging(interaction.guild, config);
  const ignore = getIgnoreList(config);
  const lines = [
    '**Audit logging check**',
    audit ? `Destination <#${audit}> · ${destination}` : 'No Audit channel is selected.',
    config.logging?.enabled ? 'Audit logging is on.' : 'Turn on **Audit Logging** in `/logging dashboard`.',
    'Enabled events · ' + categories.join(' · '),
  ];
  if (destination !== 'ready') lines.push('Choose a text channel with `/logging channel destination:Audit`. Give Polymath View Channel, Send Messages and Embed Links.');
  if (ignore.users?.includes(interaction.user.id)) lines.push('Your account is on the ignore list.');
  if (ignore.channels?.includes(interaction.channelId)) lines.push('This channel is on the ignore list.');
  if (audit === interaction.channelId) lines.push('Edits and deletions inside the audit channel are skipped. Check a different channel.');
  if (!interaction.channel?.permissionsFor(interaction.guild.members.me)?.has('ViewChannel')) lines.push('Polymath cannot view this source channel.');
  lines.push('Use **Event Categories** and **Ignore Filters** in `/logging dashboard`. Check previews with `/logging edited` or `/logging deleted`.',
    'This check does not post a test message. Ordinary new chat messages are not mirrored.');
  return lines.join('\n');
}
