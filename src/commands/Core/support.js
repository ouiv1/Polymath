import { SlashCommandBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder, MessageFlags } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';

import { InteractionHelper } from '../../utils/interactionHelper.js';
const SUPPORT_SERVER_URL = process.env.SUPPORT_SERVER_URL;
export default {
    data: new SlashCommandBuilder()
    .setName("support")
    .setDescription("Get help with Polymath"),

  async execute(interaction) {
    try {
      const supportButton = new ButtonBuilder()
        .setLabel(SUPPORT_SERVER_URL ? "Join Support Server" : "Polymath on GitHub")
        .setStyle(ButtonStyle.Link)
        .setURL(SUPPORT_SERVER_URL || 'https://github.com/ouiv1/Polymath');

      const actionRow = new ActionRowBuilder().addComponents(supportButton);

      await InteractionHelper.safeReply(interaction, {
        embeds: [
          createEmbed({ title: "Polymath support", description: "Use `/help` to browse commands. For private issues, contact your server staff. Keep tokens and private details out of public reports." }),
        ],
        components: [actionRow],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Support command error:', error);
      
      try {
        return await InteractionHelper.safeReply(interaction, {
          embeds: [createEmbed({ title: 'System Error', description: 'Could not display support information.', color: 'error' })],
          flags: MessageFlags.Ephemeral,
        });
      } catch (replyError) {
        logger.error('Failed to send error reply:', replyError);
      }
    }
  },
};
