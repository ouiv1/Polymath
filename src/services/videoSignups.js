import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { getVideoSignupKey, getVideoSignupPrefix } from '../utils/database/keys.js';
import { createEmbed } from '../utils/embeds.js';
import { createError, ErrorTypes } from '../utils/errorHandler.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';

const pageSize = 20;
const noPings = { parse: [] };
const validCapacity = n => n === null || (Number.isInteger(n) && n > 0 && n <= 999);
const isFull = state => state.capacity !== null && state.members.length >= state.capacity;
const isStaff = interaction => interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages);
const validSettings = settings => ['staff', 'public'].includes(settings?.visibility) && validCapacity(settings.capacity);
const sameSettings = (a, b) => a?.visibility === b?.visibility && a?.capacity === b?.capacity;
const signupError = (text, type = ErrorTypes.VALIDATION) => createError(text, type, text);
const postingKey = channelId => 'video_signup:posting:' + channelId;
const waitForPost = channelId => Mutex.runExclusive(postingKey(channelId), () => {});
const signupContent = /^\*\*Video signups\*\* · (?:Open|Closed|Full) · \d+(?: \/ \d+)? joined\n(?:Anyone in this channel|Only staff with Manage Messages) can view the names\.$/;
export const isSignupContent = content => signupContent.test(content);

function button(action, label, style = ButtonStyle.Secondary) {
    return new ButtonBuilder().setCustomId('video_signup:' + action).setLabel(label).setStyle(style);
}

// Only edit content and controls. Rebuilding the original embed would lose its
// chosen color, timestamp or attachment references.
export function signupPanel(settings) {
    const state = { members: [], closed: false, capacity: null, ...settings };
    const count = state.members.length + (state.capacity ? ' / ' + state.capacity : '');
    const status = state.closed ? 'Closed' : isFull(state) ? 'Full' : 'Open';
    const visibility = state.visibility === 'public'
        ? 'Anyone in this channel can view the names.'
        : 'Only staff with Manage Messages can view the names.';
    return {
        content: '**Video signups** · ' + status + ' · ' + count + ' joined\n' + visibility,
        allowedMentions: noPings,
        components: [new ActionRowBuilder().addComponents(
            button('join', 'Join Video', ButtonStyle.Success).setEmoji('🎬').setDisabled(state.closed || isFull(state)),
            button('leave', 'Leave').setEmoji('🚪'),
            button('list', 'View List', ButtonStyle.Primary).setEmoji('📋'),
            state.closed ? button('open', 'Reopen Signups').setEmoji('🔓') : button('close', 'Close Signups').setEmoji('🔒'),
        )],
    };
}

export async function postVideoSignup(client, channel, payload, { visibility = 'staff', capacity = null } = {}) {
    if (!validSettings({ visibility, capacity }) || !channel.guildId || !channel.id) {
        throw signupError('Invalid signup settings.');
    }
    const state = { channelId: channel.id, visibility, capacity, closed: false, members: [] };
    // Discord assigns the ID on send. Queue early clicks until the new post
    // has its own record, while keeping all the buttons visible immediately.
    return Mutex.runExclusive(postingKey(channel.id), async () => {
        await ensureAvailable(client, channel.guildId);
        const message = await channel.send({ ...payload, ...signupPanel(state) });
        const key = getVideoSignupKey(channel.guildId, message.id);
        try {
            await Mutex.runExclusive(key, () => saveState(client, key, state));
            return message;
        } catch (error) {
            // If Discord rejects deletion, at least remove the unusable buttons.
            await Promise.allSettled([client.db.delete(key), message.delete().catch(() =>
                message.edit({ content: 'Video signups are unavailable.', components: [], allowedMentions: noPings }))]);
            throw error;
        }
    });
}

async function ensureAvailable(client, guildId) {
    if (await client.isSecurityLocked?.(guildId)) throw signupError('Signups are locked.', ErrorTypes.PERMISSION);
    if (!client.db || client.db.isDegraded?.() || client.db.isAvailable?.() === false) {
        throw signupError('Signup storage is unavailable. Try again later.', ErrorTypes.DATABASE);
    }
}

async function saveState(client, key, state) {
    try {
        if (state ? await client.db.set(key, state) : await client.db.delete(key)) return;
    } catch (error) {
        logger.warn('Could not write video signup', { code: error.code });
    }
    throw signupError('I couldn’t save the signup settings. Try again later.', ErrorTypes.DATABASE);
}

function signupButton(button) {
    return (button.customId ?? button.custom_id ?? button.data?.custom_id)?.startsWith('video_signup:');
}

function looksLikeSignup(message) {
    return message.content?.startsWith('**Video signups**') ||
        message.components?.some(row => row.components?.some(signupButton));
}

async function loadForEdit(client, message, key) {
    await ensureAvailable(client, message.guildId);
    let state;
    try {
        state = await client.db.get(key);
    } catch {
        throw signupError('I couldn’t load the signup settings. Try again later.', ErrorTypes.DATABASE);
    }
    if (state == null && !looksLikeSignup(message)) return null;
    if (!validSettings(state) || state.channelId !== message.channelId || !Array.isArray(state.members)
        || typeof state.closed !== 'boolean' || !looksLikeSignup(message)) {
        throw signupError('I couldn’t verify this signup list. Reload the post and try again.');
    }
    if (message.components?.some(row => !row.components?.every(signupButton)) ||
        (message.content && !isSignupContent(message.content))) {
        throw signupError('This message has other content or controls that I can’t safely replace.');
    }
    return state;
}

export async function readSignupForEdit(client, message) {
    if (!looksLikeSignup(message)) return null;
    await waitForPost(message.channelId);
    const key = getVideoSignupKey(message.guildId, message.id);
    const state = await Mutex.runExclusive(key, () => loadForEdit(client, message, key));
    return state && { visibility: state.visibility, capacity: state.capacity };
}

export async function editSignupPost(client, message, payload, original, desired) {
    await waitForPost(message.channelId);
    const key = getVideoSignupKey(message.guildId, message.id);
    return Mutex.runExclusive(key, async () => {
        const edit = { ...payload, allowedMentions: noPings };
        delete edit.content;
        delete edit.components;
        if (!original && !desired && !looksLikeSignup(message)) {
            if (await client.isSecurityLocked?.(message.guildId)) throw signupError('Editing is locked.', ErrorTypes.PERMISSION);
            return message.edit(edit);
        }

        const state = await loadForEdit(client, message, key);
        if (!sameSettings(state, original)) {
            throw signupError('Signup settings changed while you were editing. Reopen the post and try again.');
        }
        if (!state && (message.content || message.components?.length)) {
            throw signupError('Choose a plain embed without message text or controls to add signups.');
        }
        if (desired && !validSettings(desired)) throw signupError('Invalid signup settings.');
        const count = state?.members.length ?? 0;
        if (count) {
            if (!desired) throw signupError('Members have joined. Close signups instead of removing the list.');
            if (state.visibility === 'staff' && desired.visibility === 'public') {
                throw signupError('This list has private signups. Keep it staff only or create a new post.');
            }
            if (desired.capacity !== null && desired.capacity < count) {
                throw signupError(`At least ${count} spots are needed for the members who already joined.`);
            }
        }

        const next = desired ? {
            ...(state ?? { channelId: message.channelId, members: [], closed: false }),
            visibility: desired.visibility, capacity: desired.capacity,
        } : null;
        const panel = next ? signupPanel(next) : { content: null, components: [] };
        const changed = !sameSettings(state, next);
        if (changed) await saveState(client, key, next);
        try {
            return await message.edit({ ...edit, ...panel });
        } catch (error) {
            // The signup lock prevents another join between the save and rollback.
            if (changed) await saveState(client, key, state);
            throw error;
        }
    });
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
                await channel?.messages.edit(messageId, signupPanel(next));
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
            const current = signupPanel(state);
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
        await interaction.message.edit(signupPanel(next));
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
            await waitForPost(channelId);
            result = await Mutex.runExclusive(key, () => handleAction(interaction, client, key, messageId, action, page));
        } catch (error) {
            logger.warn('Could not load or update video signups', { guildId, messageId, code: error.code });
        }
    }
    return interaction.editReply(typeof result === 'string'
        ? { content: result, embeds: [], components: [], allowedMentions: noPings } : result);
}
