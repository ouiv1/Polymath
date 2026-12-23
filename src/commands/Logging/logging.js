import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } from 'discord.js';
import { loggingReport, recentAudit } from '../../services/loggingHealth.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

import dashboard from './modules/logging_dashboard.js';
import channel from './modules/logging_channel.js';
import deleted from './modules/logging_deleted.js';
import edited from './modules/logging_edited.js';

import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
export default {
    data: new SlashCommandBuilder()
        .setName('logging')
        .setDescription('Manage server logging — channels, filters, and event categories.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setDMPermission(false)
        .addSubcommand(sub => sub.setName('edited')
            .setDescription('Check or change before and after previews for edited messages.')
            .addBooleanOption(option => option.setName('text')
                .setDescription('Show redacted text before and after an edit in the private audit channel.')))
        .addSubcommand(sub => sub.setName('check').setDescription('Privately check audit delivery, permissions and filters in this channel.'))
        .addSubcommand((subcommand) =>
            subcommand
                .setName('dashboard')
                .setDescription('Open the logging dashboard — set channels, filters, and toggle categories.'),
        )
        .addSubcommand((subcommand) =>
            subcommand
                .setName('channel')
                .setDescription('Quick-set a log channel without opening the dashboard.')
                .addStringOption((option) =>
                    option
                        .setName('destination')
                        .setDescription('Which log destination to configure.')
                        .setRequired(true)
                        .addChoices(
                            { name: 'Audit (moderation, messages, members…)', value: 'audit' },
                            { name: 'Applications', value: 'applications' },
                            { name: 'Reports', value: 'reports' },
                        ),
                )
                .addChannelOption((option) =>
                    option
                        .setName('channel')
                        .setDescription('The text channel for logs.')
                        .addChannelTypes(ChannelType.GuildText)
                        .setRequired(false),
                )
                .addBooleanOption((option) =>
                    option
                        .setName('disable')
                        .setDescription('Set to True to clear this log channel.')
                        .setRequired(false),
                ),
        )
        .addSubcommand(subcommand => subcommand
            .setName('deleted')
            .setDescription('Check or change deleted message previews in a private audit channel.')
            .addBooleanOption(option => option.setName('text')
                .setDescription('Show redacted excerpts of deleted messages.'))
            .addBooleanOption(option => option.setName('images')
                .setDescription('Cache recent image uploads for 10 minutes and post copies when deleted.'))),

    async execute(interaction, config, client) {
        try {
            const subcommand = interaction.options.getSubcommand();
            if (subcommand === 'edited') return await edited.execute(interaction, config, client);
            if (subcommand === 'check') {
                if (interaction._isPrefixCommand) return interaction.reply('Use `/logging check` for private diagnostics.');
                if (!await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;
                let content = loggingReport(interaction, config);
                const audit = config.logging?.channels?.audit;
                const channel = interaction.guild.channels.cache.get(audit);
                if (config.logging?.enabled && channel?.type === ChannelType.GuildText &&
                    channel.permissionsFor(interaction.member)?.has(['ViewChannel', 'ReadMessageHistory'])) {
                    content += '\n' + await recentAudit(interaction.guild, audit).catch(() => 'History unavailable');
                }
                return await InteractionHelper.safeEditReply(interaction, {
                    content, allowedMentions: { parse: [] },
                });
            }

            if (subcommand === 'deleted') {
                return await deleted.execute(interaction, config, client);
            }

            if (subcommand === 'dashboard') {
                return await dashboard.execute(interaction, config, client);
            }

            if (subcommand === 'channel') {
                return await channel.execute(interaction, config, client);
            }

            await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'This subcommand is not recognised.' });
        } catch (error) {
            logger.error('logging command error:', error);
            await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An unexpected error occurred.' }).catch(() => {});
        }
    },
};
