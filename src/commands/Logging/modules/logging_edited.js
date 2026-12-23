import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { patchGuildConfig } from '../../../services/config/guildConfig.js';
import { EVENT_TYPES, isEventEnabled, isPrivateAudit, resolveLogChannel } from '../../../services/loggingService.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';

export function editedStatus(logging) {
    if (process.env.LOG_MESSAGE_CONTENT === 'true') return 'On globally (LOG_MESSAGE_CONTENT)';
    if (logging?.editedText != null) return logging.editedText ? 'On' : 'Off';
    return (logging?.deletedText ? 'On' : 'Off') + ' (follows deleted text)';
}

export default {
    async execute(interaction, config, client) {
        if (interaction._isPrefixCommand) return interaction.reply('Use `/logging edited` for private settings.');
        if (!await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;
        const reply = content => InteractionHelper.safeEditReply(interaction, { content, allowedMentions: { parse: [] } });
        if (!interaction.guild || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return reply('You need Manage Server to configure edit previews.');
        }
        const editedText = interaction.options.getBoolean('text');
        const auditId = resolveLogChannel(config, 'audit');
        const channel = auditId && await interaction.guild.channels.fetch(auditId, { force: true }).catch(() => null);
        const problems = [];
        if (!isEventEnabled(config, EVENT_TYPES.MESSAGE_EDIT)) {
            problems.push('Enable Audit Logging and Messages in `/logging dashboard`.');
        }
        if (!isPrivateAudit(channel)) {
            problems.push('Use `/logging channel` to select a private Audit channel hidden from @everyone.');
        } else if (!channel.permissionsFor(interaction.guild.members.me)?.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
            problems.push('Give Polymath View Channel, Send Messages and Embed Links in the audit channel.');
        }
        if (editedText && problems.length) return reply(problems.join('\n'));
        const logging = editedText == null ? config.logging :
            (await patchGuildConfig(client, interaction.guildId, { logging: { editedText } })).logging;
        return reply([`**Edited message previews** · ${editedStatus(logging)}`, ...problems].join('\n'));
    },
};
