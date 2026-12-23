import { Events } from 'discord.js';
import { logEvent, EVENT_TYPES } from '../services/loggingService.js';
import { logger } from '../utils/logger.js';
import { getReactionRoleMessage, deleteReactionRoleMessage } from '../services/reactionRoleService.js';
import { deleteVideoSignup } from '../services/videoSignups.js';
import { formatLogLine } from '../utils/logging/logEmbeds.js';
import { auditDeletions } from '../services/deletionAudit.js';

export async function cleanupDeletedVideoSignup(message) {
  const { client, author, guild, components } = message;
  if (!guild?.id || !message.id) return;
  if (author) {
    if (!author.id || author.id !== client.user?.id) return;
    if (!components?.some(row => row.components?.some(button =>
      (button.customId ?? button.custom_id ?? button.data?.custom_id)?.startsWith('video_signup:')))) return;
  } else if (!message.partial) {
    return;
  }

  // Uncached partials lack the buttons and author. The exact guild and message
  // IDs can only delete the signup belonging to the post Discord removed.
  try {
    await deleteVideoSignup(client, guild.id, message.id);
  } catch (error) {
    logger.warn(`Failed to clean up video signup for deleted message ${message.id}`, error);
  }
}

export default {
  name: Events.MessageDelete,
  once: false,

  async execute(message) {
    try {
      if (!message.guild) return;

      await cleanupDeletedVideoSignup(message);

      try {
        const reactionRoleData = await getReactionRoleMessage(message.client, message.guild.id, message.id);
        if (reactionRoleData) {
          await deleteReactionRoleMessage(message.client, message.guild.id, message.id);
          logger.info(`Cleaned up reaction role database entry for manually deleted message ${message.id} in guild ${message.guild.id}`);

          try {
            await logEvent({
              client: message.client,
              guildId: message.guild.id,
              eventType: EVENT_TYPES.REACTION_ROLE_DELETE,
              data: {
                title: 'Reaction Role Removed',
                lines: [
                  formatLogLine('Channel', message.channel ? `${message.channel.name} ${message.channel.toString()}` : 'Unknown'),
                  formatLogLine('Message ID', `\`${message.id}\``),
                  formatLogLine('Cleanup', 'Database entry removed automatically'),
                ],
                quoted: true,
              }
            });
          } catch (logCleanupError) {
            logger.warn('Failed to log reaction role cleanup after manual message deletion:', logCleanupError);
          }
        }
      } catch (reactionRoleCleanupError) {
        logger.warn(`Failed to clean up reaction role data for deleted message ${message.id}:`, reactionRoleCleanupError);
      }

      await auditDeletions([message]);
    } catch (error) {
      logger.error('Error in messageDelete event:', error);
    }
  }
};
