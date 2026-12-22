import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { getVideoSignupKey, getVideoSignupPrefix } from '../utils/database/keys.js';
import { createEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';

const pageSize = 20;
const noPings = { parse: [] };
const validCapacity = n => n === null || (Number.isInteger(n) && n > 0 && n <= 999);
const isFull = state => state.capacity !== null && state.members.length >= state.capacity;
const isStaff = interaction => interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages);

function button(action, label, style = ButtonStyle.Secondary) {
    return new ButtonBuilder().setCustomId('video_signup:' + action).setLabel(label).setStyle(style);
}

// Only edit content and controls. Rebuilding the original embed would lose its
// chosen color, timestamp or attachment references.
function panel(state) {
    const count = state.members.length + (state.capacity ? ' / ' + state.capacity : '');
    const status = state.closed ? 'Closed' : isFull(state) ? 'Full' : 'Open';
    const visibility = state.visibility === 'public'
        ? 'Anyone in this channel can view the names.'
        : 'Only staff with Manage Messages can view the names.';
    return {
        content: '**Video signups** · ' + status + ' · ' + count + ' joined\n' + visibility,
        allowedMentions: noPings,
        components: [new ActionRowBuilder().addComponents(
            button('join', 'Join Video', ButtonStyle.Success).setDisabled(state.closed || isFull(state)),
            button('leave', 'Leave'),
            button('list', 'View List', ButtonStyle.Primary),
            state.closed ? button('open', 'Reopen Signups') : button('close', 'Close Signups'),
        )],
    };
}

export async function postVideoSignup(client, channel, payload, { visibility = 'staff', capacity = null } = {}) {
    if (!['staff', 'public'].includes(visibility) || !validCapacity(capacity) || !channel.guildId || !channel.id) {
        throw new Error('Invalid signup settings');
    }
    if (!client.db || client.db.isDegraded?.() || await client.isSecurityLocked?.(channel.guildId)) {
        throw new Error('Signups unavailable');
    }
    const state = { channelId: channel.id, visibility, capacity, closed: false, members: [] };
    // Discord assigns the message ID on send. Install the controls only once
    // the per-post record exists so the first click can always find its list.
    const message = await channel.send({ ...payload, allowedMentions: noPings });
    const key = getVideoSignupKey(channel.guildId, message.id);
    try {
        if (!await client.db.set(key, state)) throw new Error('Could not save signup');
        await message.edit(panel(state));
        return message;
    } catch (error) {
        await Promise.allSettled([client.db.delete(key), message.delete()]);
        throw error;
    }
}

export function deleteVideoSignup(client, guildId, messageId) {
    const key = getVideoSignupKey(guildId, messageId);
    return Mutex.runExclusive(key, () => client.db.delete(key));
}

// A roster is shared. Removing a member affects only this participant and
// serializes with button clicks so it cannot overwrite somebody else's signup.
export async function withdrawVideoSignups(client, guildId, userId) {
    const prefix = getVideoSignupPrefix(guildId);
    let removed = 0;
    for (const key of await client.db.list(prefix)) {
        if (!key.startsWith(prefix)) continue;
        await Mutex.runExclusive(key, async () => {
            const state = await client.db.get(key);
            if (!state?.members?.includes(userId)) return;
            const next = { ...state, members: state.members.filter(id => id !== userId) };
            if (!await client.db.set(key, next)) throw new Error('Could not withdraw video signup');
            removed++;
            const channel = client.guilds.cache.get(guildId)?.channels.cache.get(state.channelId);
            const messageId = key.slice(prefix.length);
            try {
                await channel?.messages.edit(messageId, panel(next));
            } catch (error) {
                if (error.code === 10008) await client.db.delete(key);
                else logger.warn('Could not refresh video signup count', { messageId, code: error.code });
            }
        });
    }
    return removed;
}

function roster(state, messageId, requested) {
    const pages = Math.max(1, Math.ceil(state.members.length / pageSize));
    const page = Math.min(requested, pages - 1);
    const start = page * pageSize;
    const names = state.members.slice(start, start + pageSize)
        .map((id, index) => (start + index + 1) + '. <@' + id + '>');
    const embed = createEmbed({
        title: 'Video signups · ' + state.members.length + ' joined',
        description: names.join('\n') || 'Nobody has joined yet.',
        footer: 'Page ' + (page + 1) + ' of ' + pages + (state.visibility === 'staff' ? ' · Staff only' : ''),
    });
    const components = [];
    if (pages > 1) {
        const prefix = 'page:' + messageId + ':';
        components.push(new ActionRowBuilder().addComponents(
            button(prefix + Math.max(0, page - 1), 'Previous').setDisabled(page === 0),
            button(prefix + (page + 1), 'Next').setDisabled(page + 1 === pages),
        ));
    }
    return { embeds: [embed], components, allowedMentions: noPings };
}

async function handleAction(interaction, client, key, messageId, action, page) {
    const state = await client.db.get(key);
    if (!state || state.channelId !== interaction.channelId || !Array.isArray(state.members)
        || !validCapacity(state.capacity) || !['staff', 'public'].includes(state.visibility)) {
        return 'This signup is unavailable. Please try again later.';
    }
    if (await client.isSecurityLocked?.(interaction.guildId)) return 'Signups are locked.';
    const id = interaction.user.id;
    const joined = state.members.includes(id);
    if (action === 'list' || action === 'page') {
        // Repair a stale count or disabled Join button after a transient edit failure.
        if (action === 'list' && interaction.message.content != null) {
            const current = panel(state);
            if (current.content !== interaction.message.content) {
                await interaction.message.edit(current).catch(() => {});
            }
        }
        if (state.visibility !== 'public' && !isStaff(interaction)) {
            return 'Only staff with Manage Messages can view this list. ' +
                (joined ? 'You’re signed up.' : 'You’re not signed up.');
        }
        return roster(state, messageId, page);
    }

    // Make a new state so a failed write cannot mutate a cached record.
    const next = { ...state };
    let confirmation;
    if (action === 'join') {
        if (joined) return 'You’re already on the list.';
        if (state.closed) return 'Signups are closed.';
        if (isFull(state)) return 'The signup list is full.';
        next.members = [...state.members, id];
        confirmation = 'You’re on the list for this video. Use **Leave** if you change your mind.';
    } else if (action === 'leave') {
        if (!joined) return 'You’re not on the list.';
        next.members = state.members.filter(member => member !== id);
        confirmation = 'You’ve been removed from the list.';
    } else if (action === 'close' || action === 'open') {
        if (!isStaff(interaction)) return 'You need Manage Messages in this channel to change signups.';
        next.closed = action === 'close';
        confirmation = next.closed ? 'Signups are closed. Members can still leave.' : 'Signups are open again.';
    } else {
        return 'Unknown signup action.';
    }

    if (!await client.db.set(key, next)) return 'I couldn’t save your change. Please try again.';
    try {
        await interaction.message.edit(panel(next));
    } catch (error) {
        logger.warn('Could not refresh video signup controls', { messageId, code: error.code });
        return confirmation + ' The post couldn’t be refreshed. Use **View List** to check your status.';
    }
    return confirmation;
}

export async function handleVideoSignup(interaction, client, [action, origin, pageNumber]) {
    const paging = action === 'page';
    if (paging) await interaction.deferUpdate();
    else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { guildId, channelId } = interaction;
    const messageId = paging ? origin : interaction.message.id;
    const page = paging ? Number(pageNumber) : 0;
    let result = 'This signup is unavailable. Please try again later.';
    if (guildId && channelId && messageId && !interaction.user.bot && Number.isSafeInteger(page) && page >= 0) {
        const key = getVideoSignupKey(guildId, messageId);
        try {
            result = await Mutex.runExclusive(key, () => handleAction(interaction, client, key, messageId, action, page));
        } catch (error) {
            logger.warn('Could not load or update video signups', { guildId, messageId, code: error.code });
        }
    }
    return interaction.editReply(typeof result === 'string'
        ? { content: result, embeds: [], components: [], allowedMentions: noPings } : result);
}
