import { EVENT_TYPES, isPrivateAudit, logEvent } from './loggingService.js';
import { imageCount, takeImages } from './deletedImageCache.js';
import { redactedExcerpt } from '../utils/logPrivacy.js';
import { formatLogLine } from '../utils/logging/logEmbeds.js';

function authorOf(message) {
  const author = message.author;
  if (!author) return 'Unknown (uncached)';
  return `${author} · ${author.bot ? 'Bot' : 'Member'} · \`${author.id}\``;
}

function deletionDetails(message, files, text, bulk) {
  const lines = [
    formatLogLine('Message author', authorOf(message)),
    formatLogLine('Message ID', `\`${message.id}\``),
  ];
  if (Number.isFinite(message.createdTimestamp)) {
    lines.push(formatLogLine('Message created', `<t:${Math.floor(message.createdTimestamp / 1000)}:f>`));
  }
  if (text && message.attachments?.size) lines.push(formatLogLine('Attachments', message.attachments.size));
  const count = Math.max(imageCount(message), files.length);
  if (count) lines.push(formatLogLine('Images', `${count} · ${files.length} attached to this log`));
  if (text && message.content) lines.push(formatLogLine('Message', redactedExcerpt(message.content, bulk ? 400 : 1024)));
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
  const rows = await Promise.all(messages.map(async message => ({ message, files: await takeImages(message) })));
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
        const visible = page.filter(({ message }) => !ignore.users?.includes(message.author?.id));
        if (!visible.length) return null;
        const privateAudit = isPrivateAudit(channel);
        // Preserve the legacy global setting for single member deletions.
        const globalText = process.env.LOG_MESSAGE_CONTENT === 'true';
        const text = (globalText && !bulk && !first.author?.bot) ||
          (privateAudit && (config.logging.deletedText === true || globalText));
        const images = privateAudit && config.logging.deletedImages === true && permissions.has('AttachFiles');
        return {
          data: {
            title: bulk ? 'Bulk message deletion' : 'Message deleted',
            description: [
              formatLogLine('Channel', `<#${channelId}>`),
              ...visible.map(({ message, files }) => deletionDetails(message, images ? files : [], text, bulk)),
            ].join('\n\n'),
          },
          attachments: images ? visible.flatMap(row => row.files) : [],
        };
      },
    });
  }
}
