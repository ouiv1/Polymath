import { EVENT_TYPES, isPrivateAudit, logEvent } from './loggingService.js';
import { imageCount, takeImages } from './deletedImageCache.js';
import { takeText } from './deletedTextCache.js';
import { redactedExcerpt } from '../utils/logPrivacy.js';
import { formatLogLine } from '../utils/logging/logEmbeds.js';

function authorOf(message, backup) {
  const author = message.author;
  if (!author && backup) return `<@${backup.authorId}> · ${backup.bot ? 'Bot' : 'Member'} · \`${backup.authorId}\``;
  if (!author) return 'Unknown (uncached)';
  return `${author} · ${author.bot ? 'Bot' : 'Member'} · \`${author.id}\``;
}

function deletionDetails({ message, backup }, files, text) {
  const lines = [
    formatLogLine('Message author', authorOf(message, backup)),
    formatLogLine('Message ID', `\`${message.id}\``),
  ];
  if (Number.isFinite(message.createdTimestamp)) {
    lines.push(formatLogLine('Message created', `<t:${Math.floor(message.createdTimestamp / 1000)}:f>`));
  }
  if (text && message.attachments?.size) lines.push(formatLogLine('Attachments', message.attachments.size));
  const count = Math.max(imageCount(message), files.length);
  if (count) lines.push(formatLogLine('Images', `${count} · ${files.length} available`));
  return lines.join('\n');
}

function preview({ message, files, backup }, text, images, limit) {
  const authorId = message.author?.id ?? backup?.authorId;
  const lines = [`**Deleted message** · ${authorId ? '<@' + authorId + '>' : 'Unknown author'}`];
  if (text) {
    const body = message.content || (message.author?.bot && message.embeds?.map(e =>
      [e.title, e.description].filter(Boolean).join(' ')).join(' '));
    const excerpt = body ? redactedExcerpt(body, limit) : backup?.text;
    if (excerpt) lines.push('> ' + (excerpt.length > limit ? excerpt.slice(0, limit - 1) + '…' : excerpt));
    else if (!message.attachments?.size && !files.length) lines.push('*No cached text was available.*');
  }
  if (images && imageCount(message) > files.length) {
    lines.push('*Some images were unavailable or outside the cache limits.*');
  }
  return lines.join('\n');
}

export async function auditDeletions(messages, bulk = false) {
  const first = messages[0];
  if (!first?.guild?.channels) return;
  const { client, guild } = first;
  const channelId = first.channelId ?? first.channel?.id;
  if (!channelId || client.isSecurityLocked?.(guild.id)) return;
  const eventType = bulk ? EVENT_TYPES.MESSAGE_BULK_DELETE : EVENT_TYPES.MESSAGE_DELETE;
  // One Discord bulk event refers to a single channel. Bound both embed and file sizes.
  const rows = await Promise.all(messages.map(async message => {
    const [files, saved] = await Promise.all([takeImages(message), takeText(message)]);
    return { message, files, backup: saved };
  }));
  for (let i = 0; i < rows.length;) {
    const page = [];
    let fileCount = 0;
    while (i < rows.length && page.length < 4 && (!page.length || fileCount + rows[i].files.length <= 4)) {
      fileCount += rows[i].files.length;
      page.push(rows[i++]);
    }
    await logEvent({
      client, guildId: guild.id, eventType, data: { channelId },
      prepare({ config, channel, permissions, ignore, logChannelId }) {
        if (logChannelId === channelId || client.isSecurityLocked?.(guild.id)) return null;
        const privateAudit = isPrivateAudit(channel);
        const visible = page.filter(({ message, backup }) => !ignore.users?.includes(message.author?.id ?? backup?.authorId))
          .map(row => ({
            ...row, backup: privateAudit && config.logging.deletedText && row.backup?.auditId === logChannelId ? row.backup : null,
          }));
        if (!visible.length) return null;
        // Preserve the legacy global setting for single member deletions.
        const globalText = process.env.LOG_MESSAGE_CONTENT === 'true';
        const text = (globalText && !bulk && !first.author?.bot) ||
          (privateAudit && (config.logging.deletedText === true || globalText));
        const images = privateAudit && config.logging.deletedImages === true && permissions.has('AttachFiles');
        const limit = Math.min(1500, Math.floor(1800 / visible.length) - 130);
        return {
          content: text || images ? visible.map(row => preview(row, text, images, limit)).join('\n\n') : null,
          data: {
            title: bulk ? 'Bulk message deletion' : 'Message deleted',
            description: [
              formatLogLine('Channel', `<#${channelId}>`),
              ...visible.map(row => deletionDetails(row, images ? row.files : [], text)),
            ].join('\n\n'),
          },
          attachments: images ? visible.flatMap(row => row.files) : [],
        };
      },
    });
  }
}
