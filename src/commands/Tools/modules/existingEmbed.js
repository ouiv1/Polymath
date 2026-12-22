import { ComponentType, MessageType, PermissionFlagsBits as P } from 'discord.js';
import { formatHexColor } from '../../../services/embedColors.js';
import { getGuildConfig } from '../../../services/config/guildConfig.js';
import { isSignupContent } from '../../../services/videoSignups.js';
import { GuildConfigSchema, normalizeGuildConfig } from '../../../utils/schemas.js';

const link = /^https:\/\/(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})\/?(?:[?#].*)?$/i;
const logSettings = GuildConfigSchema.pick({
    logging: true, ticketLogging: true, logChannelId: true, reportChannelId: true,
});

function rejectEdit(userMessage) {
    throw Object.assign(new Error(userMessage), { userMessage });
}

function isSignup(message) {
    if (!isSignupContent(message.content)) return false;
    // A saved signup can be repaired if its controls have disappeared.
    if (!message.components?.length) return true;
    if (message.components.length !== 1) return false;
    const row = message.components[0];
    const buttons = row.toJSON?.().components ?? row.components;
    if (buttons?.length !== 4) return false;
    return buttons.every((item, i) => {
        const id = item.custom_id ?? item.customId;
        if (item.type !== ComponentType.Button) return false;
        if (i === 3) return id === 'video_signup:close' || id === 'video_signup:open';
        return id === ['video_signup:join', 'video_signup:leave', 'video_signup:list'][i];
    });
}

async function protectLogs(client, guildId, channelId) {
    const unavailable = 'I couldn’t check the server’s log channels. Try again later.';
    const db = client.db;
    if (!db || db.isAvailable?.() === false || db.isDegraded?.()) rejectEdit(unavailable);
    // The production policy read throws on database failure instead of
    // defaulting to an empty server configuration that could permit log edits.
    let config;
    try {
        const raw = db.getGuildRoleConfig ? await db.getGuildRoleConfig(guildId) : await getGuildConfig(client, guildId);
        if (raw?.ok === false) rejectEdit(unavailable);
        config = normalizeGuildConfig(logSettings.parse(raw));
    } catch {
        rejectEdit(unavailable);
    }
    const protectedChannels = [
        ...Object.values(config.logging?.channels ?? {}), ...Object.values(config.ticketLogging ?? {}),
    ];
    if (protectedChannels.includes(channelId)) rejectEdit('Messages in server log channels cannot be edited here.');
}

export async function fetchEditableEmbed(interaction, reference) {
    const { guild, client, member } = interaction;
    const input = typeof reference === 'string' ? reference.trim().replace(/^<(.+)>$/, '$1') : '';
    const match = link.exec(input);
    if (!match && !/^\d{17,20}$/.test(input)) {
        rejectEdit('Paste a Discord message link or enter a message ID from this channel.');
    }
    if (!guild || (match && match[1] !== guild.id)) rejectEdit('Choose a message in this server.');
    const channelId = match ? match[2] : interaction.channelId ?? interaction.channel?.id;
    const messageId = match ? match[3] : input;
    const channel = await guild.channels.fetch(channelId, { force: true }).catch(() => null);
    if (!channel?.messages?.fetch || channel.guildId !== guild.id || channel.id !== channelId) {
        rejectEdit('I couldn’t find that channel in this server. Check the message link and my channel access.');
    }
    const common = [P.ViewChannel, P.ReadMessageHistory, P.SendMessages];
    if (!member || !channel.permissionsFor(member)?.has([...common, P.ManageMessages])) {
        rejectEdit('You need View Channel, Read Message History, Send Messages and Manage Messages in that channel.');
    }
    if (!guild.members.me || !channel.permissionsFor(guild.members.me)?.has([...common, P.EmbedLinks])) {
        rejectEdit('I need View Channel, Read Message History, Send Messages and Embed Links in that channel.');
    }
    const message = await channel.messages.fetch({ message: messageId, force: true, cache: false }).catch(() => null);
    if (!message || message.id !== messageId || message.channelId !== channelId || message.guildId !== guild.id) {
        rejectEdit('I couldn’t find that message. Check the link or ID and make sure the post still exists.');
    }
    if (!client.user?.id || message.author?.id !== client.user.id || message.webhookId || message.system ||
        message.type !== MessageType.Default || message.interactionMetadata || message.interaction ||
        message.reference || message.poll || message.editable === false) {
        rejectEdit('Choose an original message posted directly by Polymath in this server.');
    }
    const embed = message.embeds?.[0];
    const data = embed?.toJSON?.() ?? embed;
    if (message.embeds?.length !== 1 || !data || (data.type && data.type !== 'rich') || data.video || data.provider) {
        rejectEdit('Choose a Polymath message containing a single standard embed.');
    }
    if (!isSignup(message)) {
        if (message.components?.length || message.content) rejectEdit('This post contains other text or controls. Choose a standalone embed or a video signup.');
        await protectLogs(client, guild.id, channelId);
    }
    return message;
}

const filesOf = message => [...(message.attachments?.values() ?? [])];

function stableUrl(value) {
    const url = value && URL.parse(value);
    if (!url || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) return value;
    for (const key of ['ex', 'is', 'hm']) url.searchParams.delete(key);
    return url.href;
}

function existingImage(files, url) {
    if (!url) return null;
    const source = stableUrl(url);
    const file = files.find(item => source === 'attachment://' + item.name ||
        source === stableUrl(item.url) || source === stableUrl(item.proxyURL));
    return file ? { attachmentId: file.id, name: file.name, url: file.url } : url;
}

export function embedDraft(message) {
    const original = message.embeds[0];
    const embed = original.toJSON?.() ?? original;
    const files = filesOf(message);
    return {
        title: embed.title ?? null,
        description: embed.description ?? null,
        url: embed.url ?? null,
        color: formatHexColor(embed.color) || null,
        fields: (embed.fields ?? []).map(({ name, value, inline }) => ({ name, value, inline: inline ?? false })),
        author: embed.author ? {
            name: embed.author.name, url: embed.author.url ?? null,
            iconUrl: embed.author.icon_url ?? embed.author.iconURL ?? null,
        } : null,
        footer: embed.footer ? {
            text: embed.footer.text, iconUrl: embed.footer.icon_url ?? embed.footer.iconURL ?? null,
        } : null,
        timestamp: embed.timestamp ?? false,
        image: existingImage(files, embed.image?.url),
        thumbnail: existingImage(files, embed.thumbnail?.url),
    };
}

export function editAttachments(message, state) {
    const original = embedDraft(message);
    const files = filesOf(message);
    const used = new Set([original.image?.attachmentId, original.thumbnail?.attachmentId]);
    const keep = new Set([state.image?.attachmentId, state.thumbnail?.attachmentId]);
    for (const url of [state.author?.iconUrl, state.footer?.iconUrl, state.image, state.thumbnail]) {
        if (typeof url === 'string') keep.add(existingImage(files, url)?.attachmentId);
    }
    const retained = files.filter(file => !used.has(file.id) || keep.has(file.id));
    // Reserve names before the final embed and multipart files are built.
    const names = new Set(retained.map(file => file.name));
    for (const key of ['image', 'thumbnail']) {
        const image = state[key];
        if (!image?.name || image.attachmentId) continue;
        let name = image.name;
        while (names.has(name)) name = 'new-' + name;
        if (name !== image.name) state[key] = { ...image, name };
        names.add(name);
    }
    return retained.map(({ id }) => ({ id }));
}

// Compare authored data, ignoring generated proxy metadata, signed URL expiry,
// and roster refreshes that change the panel but leave the embed intact.
export function embedRevision(message) {
    const draft = embedDraft(message);
    const files = filesOf(message).map(file => [file.id, file.name, file.size, file.description ?? null])
        .sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify([draft, files], (key, value) => {
        if (typeof value === 'string' && ['url', 'iconUrl', 'image', 'thumbnail'].includes(key)) return stableUrl(value);
        return value;
    });
}
