import { Events } from 'discord.js';
import { rememberImages } from '../services/deletedImageCache.js';
import { previousText, rememberText } from '../services/deletedTextCache.js';
import { isPrivateAudit, logEvent, EVENT_TYPES } from '../services/loggingService.js';
import { logger } from '../utils/logger.js';
import { formatLogLine } from '../utils/logging/logEmbeds.js';
import { redactedExcerpt } from '../utils/logPrivacy.js';

const excerptLimit = 900;

export default {
  name: Events.MessageUpdate,
  once: false,

  async execute(oldMessage, newMessage) {
    try {
      if (!newMessage.guild) return;
      const uncached = !oldMessage || oldMessage.partial;
      const previous = uncached ? previousText(newMessage) : null;
      if (newMessage.partial || oldMessage?.content !== newMessage.content) {
        void rememberText(newMessage).catch(() => logger.warn('Could not refresh audit text'));
      }
      if (newMessage.partial) return;
      if (oldMessage?.attachments?.size !== newMessage.attachments?.size ||
          [...(newMessage.attachments?.keys() ?? [])].some(id => !oldMessage?.attachments?.has(id))) {
        void rememberImages(newMessage).catch(() => logger.warn('Could not refresh audit images'));
      }
      const { guild, client, author, id, content, editedTimestamp } = newMessage;
      const channelId = newMessage.channelId ?? newMessage.channel?.id;
      if (!author || !channelId || author.id === client.user?.id || client.isSecurityLocked?.(guild.id)) return;
      if (uncached ? !Number.isFinite(editedTimestamp) : oldMessage.content === content) return;

      const metaLines = [
        formatLogLine(author.bot ? 'Bot' : 'Member', `${author} (\`${author.id}\`)`),
        formatLogLine('Channel', `<#${channelId}>`),
        formatLogLine('Message', `[Jump to message](https://discord.com/channels/${guild.id}/${channelId}/${id}) · \`${id}\``),
      ];
      if (Number.isFinite(editedTimestamp)) metaLines.push(formatLogLine('Edited', `<t:${Math.floor(editedTimestamp / 1000)}:f>`));

      await logEvent({
        client, guildId: guild.id,
        eventType: EVENT_TYPES.MESSAGE_EDIT,
        data: { userId: author.id, channelId },
        prepare({ config, channel, logChannelId }) {
          if (logChannelId === channelId || client.isSecurityLocked?.(guild.id)) return null;
          const privateAudit = isPrivateAudit(channel);
          const globalText = process.env.LOG_MESSAGE_CONTENT === 'true';
          const localText = config.logging.editedText ?? config.logging.deletedText;
          const show = (privateAudit && (localText === true || globalText)) || (globalText && !author.bot);
          let preview;
          if (show) {
            const cached = privateAudit && config.logging.deletedText && previous?.auditId === logChannelId
              ? previous.text.slice(0, excerptLimit) : null;
            const before = uncached ? cached ?? '*Original text unavailable*' : redactedExcerpt(oldMessage.content, excerptLimit);
            const after = redactedExcerpt(content, excerptLimit);
            preview = `**Message edited** · <@${author.id}> in <#${channelId}>\n**Before**\n> ${before}\n**After**\n> ${after}`;
          }
          return { content: preview, data: { title: 'Message edited', lines: metaLines }, attachments: [] };
        },
      });

    } catch (error) {
      logger.error('Error in messageUpdate event:', error);
    }
  }
};
