import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { cancelReminders, listReminders, reminderPing, scheduleReminder } from '../../services/reminderService.js';
import { createEmbed } from '../../utils/embeds.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { parseReminderTime, parseRepeat } from '../../utils/reminderTime.js';
import { readReminderImage } from './modules/reminderImage.js';

const data = new SlashCommandBuilder()
    .setName('reminder')
    .setDescription('Schedule a channel reminder with an optional ping and image')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.SendMessages)
    .addSubcommand(sub => sub.setName('set').setDescription('Schedule a one-time or repeating reminder in this server')
        .addStringOption(o => o.setName('time').setRequired(true).setMaxLength(80)
            .setDescription('Delay like 1h30m, YYYY-MM-DD HH:mm (UTC), ISO date with offset, or Discord timestamp'))
        .addStringOption(o => o.setName('message').setRequired(true).setMaxLength(2000)
            .setDescription('What to remember. Mentions typed here will not ping anyone.'))
        .addStringOption(o => o.setName('repeat').setMaxLength(40)
            .setDescription('How often to repeat, e.g. 30m, 1h30m, 1d or 1w (minimum 1m). Leave blank for one time.'))
        .addIntegerOption(o => o.setName('occurrences').setMinValue(2).setMaxValue(1000)
            .setDescription('Total sends including the first. Leave blank to repeat until cancelled.'))
        .addUserOption(o => o.setName('user').setDescription('Member to ping (defaults to you)'))
        .addRoleOption(o => o.setName('role').setDescription('Ping this role instead of a member'))
        .addBooleanOption(o => o.setName('no_ping').setDescription('Post without pinging anyone. Leave user and role blank.'))
        .addChannelOption(o => o.setName('channel').setDescription('Where to post (defaults to this channel)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
        .addAttachmentOption(o => o.setName('image').setDescription('Upload a PNG, JPEG, GIF or WebP up to 2 MiB'))
        .addStringOption(o => o.setName('image_url').setMaxLength(2000)
            .setDescription('Public HTTPS image link instead of an upload')))
    .addSubcommand(sub => sub.setName('list').setDescription('Privately view your pending reminders in this server'))
    .addSubcommand(sub => sub.setName('cancel').setDescription('Cancel one of your pending reminders')
        .addStringOption(o => o.setName('id').setDescription('Choose a reminder or paste its ID from /reminder list')
            .setRequired(true).setAutocomplete(true)));

function when(dueAt) {
    const seconds = Math.floor(dueAt / 1000);
    return `<t:${seconds}:F> (<t:${seconds}:R>)`;
}

function frequency({ repeat, remaining }) {
    if (!repeat) return '';
    return `\nEvery ${repeat} · ${remaining == null ? 'Until cancelled' : remaining + ' remaining'}`;
}

async function run(interaction) {
    const { guild, user, options, client } = interaction;
    if (!guild) throw new RangeError('Use this command in a server.');
    const action = options.getSubcommand();
    if (action === 'list') {
        const items = await listReminders(client.db, guild.id, user.id);
        if (!items.length) return { content: 'You have no pending reminders in this server.' };
        const fields = items.map(item => ({
            name: item.message.replace(/\s+/g, ' ').slice(0, 100),
            value: `${when(item.dueAt)} in <#${item.channelId}> · ${reminderPing(item) ?? 'No ping'}${frequency(item)}\nID \`${item.id}\``,
        }));
        return { embeds: [createEmbed({ title: 'Your pending reminders', fields, footer: 'Use /reminder cancel to remove one.' })] };
    }
    if (action === 'cancel') {
        const id = options.getString('id', true).trim();
        const removed = await cancelReminders(client.db, guild.id, user.id, id);
        return { content: removed ? 'Reminder cancelled.' : 'No pending reminder of yours matches that ID in this server.' };
    }

    const dueAt = parseReminderTime(options.getString('time', true));
    const message = options.getString('message', true).trim();
    if (!message) throw new RangeError('Enter a reminder message.');
    const member = options.getUser('user');
    const role = options.getRole('role');
    const noPing = options.getBoolean('no_ping');
    if (noPing && (member || role)) throw new RangeError('Leave user and role blank when no_ping is on.');
    if (member && role) throw new RangeError('Choose either a user or a role to ping.');
    const item = {
        id: interaction.id, ownerId: user.id, dueAt, message,
        ...parseRepeat(options.getString('repeat'), options.getInteger('occurrences'), dueAt),
        channelId: options.getChannel('channel')?.id ?? interaction.channelId,
        userId: noPing || role ? null : member?.id ?? user.id,
        roleId: role?.id ?? null,
        ...await readReminderImage(interaction),
    };
    await scheduleReminder(guild, item);
    const warning = client.db.isDegraded?.() ? '\nStorage is temporary. A restart will erase this reminder.' : '';
    return {
        content: `Reminder set for ${when(dueAt)} in <#${item.channelId}> · ${reminderPing(item) ?? 'No ping'}${frequency(item)}\nID \`${item.id}\` · Use /reminder cancel to remove it.${warning}`,
    };
}

export default {
    data,
    slashOnly: true,
    async execute(interaction) {
        if (!await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;
        let response;
        try {
            response = await run(interaction);
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            response = { content: error.message };
        }
        await InteractionHelper.safeEditReply(interaction, { ...response, allowedMentions: { parse: [] } });
    },
    async autocomplete(interaction) {
        const query = interaction.options.getFocused().toLowerCase();
        const items = await listReminders(interaction.client.db, interaction.guildId, interaction.user.id);
        await interaction.respond(items
            .filter(item => item.id.startsWith(query) || item.message.toLowerCase().includes(query))
            .map(item => ({
                value: item.id,
                name: (new Date(item.dueAt).toISOString().slice(0, 19).replace('T', ' ') + ' UTC · ' + item.message.replace(/\s+/g, ' ')).slice(0, 100),
            })));
    },
};
