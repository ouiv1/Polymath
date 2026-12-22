import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { EVENT_TYPES, logEvent } from '../../../services/loggingService.js';
import { logger } from '../../../utils/logger.js';

const data = new SlashCommandBuilder()
    .setName('security')
    .setDescription('Server owner emergency controls')
    .addSubcommand(sub => sub.setName('lock').setDescription('Pause commands, role changes, alerts and automatic enforcement'))
    .addSubcommand(sub => sub.setName('unlock').setDescription('Resume Polymath in this server'))
    .addSubcommand(sub => sub.setName('status').setDescription('Check whether this server is locked'));

export default {
    data,
    async execute(interaction) {
        const { guild, client, user } = interaction;
        if (!guild || guild.ownerId !== user.id) {
            return interaction.reply({ content: 'Only the Discord server owner can use emergency controls.', flags: MessageFlags.Ephemeral });
        }
        const action = interaction.options.getSubcommand();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (action === 'status') {
            return interaction.editReply(client.isSecurityLocked(guild.id) ? 'Polymath is locked.' : 'Polymath is unlocked.');
        }
        if (action !== 'lock' && action !== 'unlock') return interaction.editReply('Unknown action.');
        const enabled = action === 'lock';
        try {
            await client.setSecurityLock(guild.id, enabled);
        } catch {
            logger.error('Unable to persist security controls', { guildId: guild.id });
            return interaction.editReply(enabled
                ? 'Locked for this session only. Restore the database and run lock again before restarting.'
                : 'Could not save the change. The previous lock state is unchanged.');
        }
        const title = enabled ? 'Polymath locked' : 'Polymath unlocked';
        logger.warn(title, { guildId: guild.id, userId: user.id });
        await interaction.editReply(enabled
            ? 'Polymath is locked. Use /polymath security unlock to resume. Discord channel permissions are unchanged.'
            : 'Polymath has resumed in this server.');
        await logEvent({ client, guildId: guild.id, eventType: EVENT_TYPES.MODERATION_CONFIG,
            data: { title, userId: user.id, description: `Server owner <@${user.id}> changed the emergency lock.` } });
    },
};
