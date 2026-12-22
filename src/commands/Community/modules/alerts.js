import { ChannelType, MessageFlags, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';
import { alertMode, listAlerts, updateAlert } from '../../../services/alerts/index.js';
import { creatorId, platforms } from '../../../services/alerts/providers.js';
import { createEmbed } from '../../../utils/embeds.js';

function sourceOptions(sub) {
    return sub.addStringOption(option => option.setName('platform').setRequired(true)
        .setDescription('Where this creator publishes')
        .addChoices(...Object.entries(platforms).map(([value, name]) => ({ name, value }))))
        .addStringOption(option => option.setName('creator').setRequired(true)
            .setDescription('YouTube channel ID beginning with UC, or a Twitch or TikTok username')
            .setMaxLength(32));
}

const data = new SlashCommandBuilder()
    .setName('alerts')
    .setDescription('Manage livestream and video announcements')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(sub => sourceOptions(sub.setName('set').setDescription('Add or edit a creator alert'))
        .addChannelOption(option => option.setName('channel').setDescription('Where to post announcements')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
        .addStringOption(option => option.setName('events').setDescription('Which updates to post')
            .addChoices({ name: 'All available', value: 'both' }, { name: 'Live streams', value: 'live' },
                { name: 'Videos', value: 'video' })))
    .addSubcommand(sub => sourceOptions(sub.setName('remove').setDescription('Stop following a creator')))
    .addSubcommand(sub => sub.setName('list').setDescription('Show creators and announcement channels'));

async function execute(interaction) {
    const { guild, guildId, options, client, member } = interaction;
    if (!guild || !interaction.memberPermissions?.has(P.ManageGuild)) {
        return interaction.reply({ content: 'You need Manage Server to configure alerts.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const action = options.getSubcommand();
    if (action === 'list') {
        const subscriptions = await listAlerts(client, guildId);
        const rows = subscriptions.map(({ platform, creator, channelId, events }) =>
            platforms[platform] + ' · ' + creator + ' → <#' + channelId + '> (' + events + ')\n'
            + (alertMode(platform, events) ?? 'Missing provider credentials or relay'));
        return interaction.editReply({ embeds: [createEmbed({
            title: 'Creator alerts',
            description: rows.join('\n\n') || 'Use /polymath alerts set to follow a creator.',
        })] });
    }

    const platform = options.getString('platform', true);
    const creator = creatorId(platform, options.getString('creator', true));
    if (!creator) {
        return interaction.editReply(platform === 'youtube'
            ? 'Use the 24-character YouTube channel ID starting with UC.'
            : 'Enter a username without the profile link.');
    }
    const source = { platform, creator };
    if (action === 'remove') {
        const issue = await updateAlert(client, guildId, source, null);
        return interaction.editReply(issue ?? 'Stopped following ' + creator + '.');
    }
    const channel = options.getChannel('channel', true);
    if (channel.guildId !== guildId ||
        !channel.permissionsFor(member)?.has([P.ViewChannel, P.SendMessages]) ||
        !channel.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) {
        return interaction.editReply('We both need View Channel and Send Messages there. I also need Embed Links.');
    }
    const events = options.getString('events') ?? 'both';
    const mode = alertMode(platform, events);
    if (!mode) {
        const credential = platform === 'twitch' ? 'TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET, or '
            : platform === 'youtube' ? 'YOUTUBE_API_KEY or ' : '';
        return interaction.editReply('Configure ' + credential + 'a trusted relay with ALERTS_WEBHOOK_SECRET first.');
    }
    const issue = await updateAlert(client, guildId, source, { channelId: channel.id, events });
    return interaction.editReply(issue ?? 'Following ' + creator + ' in <#' + channel.id + '>. ' + mode);
}

export default { data, execute, category: 'Community' };
