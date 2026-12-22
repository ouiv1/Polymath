import { ChannelType, MessageFlags, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';
import { alertEmbed, alertMode, listAlerts, updateAlert, withTestAlert } from '../../../services/alerts/index.js';
import { creatorId, platforms } from '../../../services/alerts/providers.js';
import { checkProvider } from '../../../services/alerts/check.js';
import { alertMention, mentionLabel } from '../../../services/alerts/mentions.js';
import { createEmbed } from '../../../utils/embeds.js';

const noPings = { parse: [] };
const events = [{ name: 'Live stream', value: 'live' }, { name: 'Video', value: 'video' }];
const platformOption = option => option.setName('platform').setRequired(true)
    .setDescription('Where this creator publishes')
    .addChoices(...Object.entries(platforms).map(([value, name]) => ({ name, value })));
const creatorOption = option => option.setName('creator').setAutocomplete(true).setMaxLength(32)
    .setDescription('Choose a saved creator or enter a YouTube channel ID (UC…), Twitch login or TikTok username');
const sourceOptions = sub => sub.addStringOption(platformOption)
    .addStringOption(option => creatorOption(option).setRequired(true));
const channelOption = option => option.setName('channel')
    .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

function audienceOptions(sub) {
    for (const { name, value } of events) {
        sub.addRoleOption(option => option.setName(value + '_role')
            .setDescription(name + ' alerts only. Tag this role instead of a broadcast.'))
            .addStringOption(option => option.setName(value + '_ping')
                .setDescription(name + ' alerts only. Replace the current ping or turn it off.')
                .addChoices({ name: 'Off', value: 'none' }, { name: '@here', value: 'here' },
                    { name: '@everyone', value: 'everyone' }));
    }
    return sub;
}

const data = new SlashCommandBuilder()
    .setName('alerts')
    .setDescription('Manage livestream and video announcements')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(sub => audienceOptions(sourceOptions(sub.setName('set').setDescription('Add or edit a creator alert'))
        .addChannelOption(option => channelOption(option).setDescription('Required for new alerts. Omit to keep the saved channel.'))
        .addStringOption(option => option.setName('events').setDescription('Which updates to post')
            .addChoices({ name: 'All available', value: 'both' }, ...events))))
    .addSubcommand(sub => sourceOptions(sub.setName('remove').setDescription('Stop following a creator')))
    .addSubcommand(sub => sub.setName('list').setDescription('Show creators, channels and ping settings'))
    .addSubcommand(sub => sub.setName('test').setDescription('Preview a stream or video alert, test delivery or check a provider')
        .addStringOption(option => option.setName('platform').setRequired(true).setDescription('Which service to test')
            .addChoices({ name: 'YouTube', value: 'youtube' }, { name: 'Twitch', value: 'twitch' }))
        .addStringOption(option => option.setName('event').setDescription('Which alert to test').setRequired(true)
            .addChoices(...events))
        .addStringOption(creatorOption)
        .addStringOption(option => option.setName('mode').setDescription('Defaults to a private sample with no pings')
            .addChoices({ name: 'Private sample', value: 'preview' },
                { name: 'Post sample without pings', value: 'post' },
                { name: 'Post sample and actually ping the saved audience', value: 'ping' },
                { name: 'Check YouTube or Twitch privately', value: 'check' }))
        .addChannelOption(option => channelOption(option).setDescription('Optional destination for a sample without pings')));

function canManage(interaction) {
    return interaction.guild && interaction.memberPermissions?.has(P.ManageGuild);
}

async function autocomplete(interaction) {
    if (!canManage(interaction)) return interaction.respond([]);
    const { options, client, guildId } = interaction;
    const platform = options.getString('platform');
    const query = options.getFocused().trim().toLowerCase().replace(/^@/, '');
    const saved = await listAlerts(client, guildId);
    return interaction.respond(saved.filter(sub => (!platform || sub.platform === platform)
        && sub.creator.toLowerCase().includes(query)).slice(0, 25).map(sub => ({
        name: platforms[sub.platform] + ' · ' + sub.creator, value: sub.creator,
    })));
}

function destinationIssue(interaction, channel) {
    if (!channel || channel.guildId !== interaction.guildId) return 'Choose an announcement channel in this server.';
    if (!channel.permissionsFor(interaction.member)?.has([P.ViewChannel, P.SendMessages]) ||
        !channel.permissionsFor(interaction.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) {
        return 'We both need View Channel and Send Messages there. I also need Embed Links.';
    }
    return null;
}

function deliveryStatus({ platform, events }) {
    const mode = alertMode(platform, events);
    if (mode) return mode;
    const keys = platform === 'twitch' ? 'TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET'
        : platform === 'youtube' ? 'YOUTUBE_API_KEY' : 'a trusted relay';
    return 'Inactive until ' + keys + (platform === 'tiktok' ? ' is configured.' : ' or a relay is configured.');
}

function audienceSummary(sub) {
    return 'Streams · ' + mentionLabel(sub.livePing) + '   |   Videos · ' + mentionLabel(sub.videoPing);
}

async function setAlert(interaction, source) {
    const { options, client, guildId, guild, member } = interaction;
    const selected = options.getChannel('channel');
    const filter = options.getString('events');
    const changes = {};
    if (selected) changes.channelId = selected.id;
    if (filter) changes.events = filter;
    for (const { value } of events) {
        const role = options.getRole(value + '_role');
        const ping = options.getString(value + '_ping');
        if (role && ping) return interaction.editReply('Choose either ' + value + '_role or ' + value + '_ping for this event.');
        if (role || ping) changes[value + 'Ping'] = role?.id ?? ping;
    }

    let saved;
    const issue = await updateAlert(client, guildId, source, changes, next => {
        if (!next.channelId) return 'Choose a channel when adding a new creator.';
        if (source.platform === 'tiktok' && !alertMode(source.platform, next.events)) {
            return 'Configure a trusted relay with ALERTS_WEBHOOK_SECRET first.';
        }
        const channel = selected ?? guild.channels.cache.get(next.channelId);
        const denied = destinationIssue(interaction, channel);
        if (denied) return denied;
        for (const { name, value } of events) {
            const mention = alertMention(channel, next[value + 'Ping'], member);
            if (mention.issue) return name + ' alerts. ' + mention.issue;
        }
        saved = next;
        return null;
    });
    if (issue) return interaction.editReply(issue);
    return interaction.editReply('Saved ' + source.creator + ' in <#' + saved.channelId + '> (' + saved.events + ').\n'
        + audienceSummary(saved) + '\n' + deliveryStatus(saved));
}

async function testAlert(interaction, source) {
    const { client, guild, guildId, options, member } = interaction;
    const kind = options.getString('event', true);
    const mode = options.getString('mode') ?? 'preview';
    const selected = options.getChannel('channel');
    if (!events.some(event => event.value === kind)) return interaction.editReply('Choose a live stream or video.');
    if (selected && mode !== 'post') return interaction.editReply('Only a sample without pings can override the channel.');
    if (mode === 'check') {
        if (!source.creator) return interaction.editReply('Enter the creator to check.');
        const { status, event } = await checkProvider(source, kind);
        return interaction.editReply({
            content: status, allowedMentions: noPings,
            embeds: event ? [alertEmbed(source, event, { test: true })] : [],
        });
    }
    const result = await withTestAlert(client, guildId, source, async sub => {
        const target = sub?.[kind + 'Ping'];
        const enabled = sub && (sub.events === 'both' || sub.events === kind);
        const channel = selected ?? (sub && guild.channels.cache.get(sub.channelId));
        if (mode === 'preview') {
            const lines = ['Private sample. No message or ping was sent to the channel.'];
            if (sub) {
                lines.push('Destination · <#' + sub.channelId + '>', 'Saved ping · ' + mentionLabel(target));
                if (!enabled) lines.push('This event is disabled by the saved filter.');
                const issue = destinationIssue(interaction, channel) ?? alertMention(channel, target, member).issue;
                if (issue) lines.push(issue);
            }
            lines.push(deliveryStatus({ platform: source.platform, events: kind }));
            return { embeds: [alertEmbed(source, { kind }, { test: true, description: lines.join('\n') })],
                allowedMentions: noPings };
        }
        if (mode !== 'post' && mode !== 'ping') return 'Choose a test mode.';
        if (mode === 'ping' && !enabled) return 'Select a saved creator with this event enabled to send a real ping.';
        if (!channel) return 'Choose a channel or a creator with a saved announcement channel.';
        const denied = destinationIssue(interaction, channel);
        if (denied) return denied;
        const { content, allowedMentions, issue } = alertMention(channel, mode === 'ping' ? target : null, member);
        if (issue) return issue;
        if (mode === 'ping' && !content) return 'Pings are off for this event. Set a role or broadcast first.';
        if (await client.isSecurityLocked?.(guildId)) return 'Creator announcements are locked.';
        const embed = alertEmbed(source, { kind }, { test: true, description: 'Sample announcement for testing delivery.' });
        await channel.send({ content, embeds: [embed], allowedMentions });
        return 'Posted a test in <#' + channel.id + '> ' + (content ? 'with the saved ping.' : 'without pings.');
    });
    return interaction.editReply(result);
}

async function execute(interaction) {
    const { guildId, options, client } = interaction;
    if (!canManage(interaction)) {
        return interaction.reply({ content: 'You need Manage Server to configure alerts.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (await client.isSecurityLocked?.(guildId)) return interaction.editReply('Creator announcements are locked.');
    const action = options.getSubcommand();
    if (action === 'list') {
        const subscriptions = await listAlerts(client, guildId);
        const fields = subscriptions.map(sub => ({
            name: platforms[sub.platform] + ' · ' + sub.creator,
            value: '<#' + sub.channelId + '> (' + sub.events + ')\n' + audienceSummary(sub) + '\n' + deliveryStatus(sub),
        }));
        return interaction.editReply({ embeds: [createEmbed({
            title: 'Creator alerts', fields,
            description: fields.length ? '' : 'Use /polymath alerts set to follow a creator.',
        })], allowedMentions: noPings });
    }

    const platform = options.getString('platform', true);
    const raw = options.getString('creator', action !== 'test');
    const creator = creatorId(platform, raw);
    if (!creator && (raw || action !== 'test')) {
        return interaction.editReply(platform === 'youtube'
            ? 'Use the 24-character YouTube channel ID starting with UC.'
            : 'Enter a username without the profile link.');
    }
    const source = { platform, creator };
    if (action === 'test') return testAlert(interaction, source);
    if (action === 'remove') {
        const issue = await updateAlert(client, guildId, source, null);
        return interaction.editReply(issue ?? 'Stopped following ' + creator + '.');
    }
    return setAlert(interaction, source);
}

export default { data, execute, autocomplete, category: 'Community' };
