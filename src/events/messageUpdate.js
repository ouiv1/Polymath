import { Events } from 'discord.js';
import { rememberImages } from '../services/deletedImageCache.js';
import { rememberText } from '../services/deletedTextCache.js';
import { logEvent, EVENT_TYPES } from '../services/loggingService.js';
import { logger } from '../utils/logger.js';
import { formatLogLine } from '../utils/logging/logEmbeds.js';
import { auditExcerpt } from '../utils/logPrivacy.js';

const MAX_LOGGED_EDIT_CONTENT_LENGTH = 512;

export default {
  name: Events.MessageUpdate,
  once: false,

  async execute(oldMessage, newMessage) {
    try {
      if (!newMessage.guild) return;
      if (newMessage.partial || oldMessage?.content !== newMessage.content) {
        void rememberText(newMessage).catch(() => logger.warn('Could not refresh audit text'));
      }
      if (newMessage.partial) return;
      if (oldMessage?.attachments?.size !== newMessage.attachments?.size ||
          [...(newMessage.attachments?.keys() ?? [])].some(id => !oldMessage?.attachments?.has(id))) {
        void rememberImages(newMessage).catch(() => logger.warn('Could not refresh audit images'));
      }
      if (newMessage.author?.bot || !oldMessage || oldMessage.partial) return;

      if (oldMessage.content === newMessage.content) return;

      const metaLines = [
        formatLogLine('Channel', newMessage.channel ? `${newMessage.channel.name} ${newMessage.channel.toString()}` : 'Unknown'),
        formatLogLine('Message ID', `\`${newMessage.id}\``),
        formatLogLine('Message author', newMessage.author ? newMessage.author.toString() : 'Unknown'),
        formatLogLine('Message created', `<t:${Math.floor(newMessage.createdTimestamp / 1000)}:R>`),
      ];

      const fields = process.env.LOG_MESSAGE_CONTENT === 'true' ? [
        { name: 'Before', value: auditExcerpt(oldMessage.content, MAX_LOGGED_EDIT_CONTENT_LENGTH), inline: true },
        { name: 'After', value: auditExcerpt(newMessage.content, MAX_LOGGED_EDIT_CONTENT_LENGTH), inline: true },
      ] : [];

      await logEvent({
        client: newMessage.client,
        guildId: newMessage.guild.id,
        eventType: EVENT_TYPES.MESSAGE_EDIT,
        data: {
          title: 'Message edited',
          lines: metaLines,
          quoted: true,
          fields,
          userId: newMessage.author?.id,
          channelId: newMessage.channel.id,
        }
      });

    } catch (error) {
      logger.error('Error in messageUpdate event:', error);
    }
  }
};
