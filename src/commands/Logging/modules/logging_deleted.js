import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { patchGuildConfig } from '../../../services/config/guildConfig.js';
import { clearImages } from '../../../services/deletedImageCache.js';
import { clearText } from '../../../services/deletedTextCache.js';
import { EVENT_TYPES, isEventEnabled, isPrivateAudit, resolveLogChannel } from '../../../services/loggingService.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';

export default {
    async execute(interaction, config, client) {
        if (interaction._isPrefixCommand) return interaction.reply('Use `/logging deleted` for private settings.');
        if (!await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;
        const reply = content => InteractionHelper.safeEditReply(interaction, { content, allowedMentions: { parse: [] } });
        if (!interaction.guild || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return reply('You need Manage Server to configure deleted message previews.');
        }

        const deletedText = interaction.options.getBoolean('text');
        const deletedImages = interaction.options.getBoolean('images');
        const patch = {};
        if (deletedText !== null) patch.deletedText = deletedText;
        if (deletedImages !== null) patch.deletedImages = deletedImages;
        const auditId = resolveLogChannel(config, 'audit');
        const channel = auditId && await interaction.guild.channels.fetch(auditId, { force: true }).catch(() => null);
        const permissions = channel?.permissionsFor(interaction.guild.members.me);
        const problems = [];
        if (!isEventEnabled(config, EVENT_TYPES.MESSAGE_DELETE) && !isEventEnabled(config, EVENT_TYPES.MESSAGE_BULK_DELETE)) {
            problems.push('Enable logging and Messages in `/logging dashboard`.');
        }
        if (!channel || !isPrivateAudit(channel)) {
            problems.push('Use `/logging channel` to choose a private Audit channel hidden from @everyone.');
        } else if (!permissions?.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
            problems.push('Give Polymath View Channel, Send Messages and Embed Links in the audit channel.');
        }
        if (deletedImages && !permissions?.has('AttachFiles')) problems.push('Give Polymath Attach Files to post images.');
        if ((deletedText || deletedImages) && problems.length) return reply(problems.join('\n'));

        let logging = config.logging;
        if (Object.keys(patch).length) {
            logging = (await patchGuildConfig(client, interaction.guildId, { logging: patch })).logging;
            if (deletedImages === false) clearImages(interaction.guildId);
            if (deletedText === false) clearText(interaction.guildId);
        }
        const globalText = process.env.LOG_MESSAGE_CONTENT === 'true';
        return reply([
            '**Deleted message previews**',
            `Redacted text · ${logging.deletedText ? 'On' : 'Off'} for this server`,
            globalText && 'LOG_MESSAGE_CONTENT is enabled globally. Text excerpts stay on even if the server setting is off.',
            `Images · ${logging.deletedImages ? 'On' : 'Off'}`,
            ...problems,
            'Use a staff-only audit channel. Redacted text and up to 3 images per message (2 MiB each) can be cached in memory for 10 minutes. Posted audit copies remain until deleted.',
        ].filter(Boolean).join('\n'));
    },
};
