// reactionRoleService.js

import { logger } from '../utils/logger.js';
import { createError, ErrorTypes } from '../utils/errorHandler.js';
import { getReactionRoleKey, getReactionRolesPrefix } from '../utils/database/keys.js';

const MAX_ROLES_PER_MESSAGE = 25;

const DANGEROUS_PERMISSIONS = [
    'Administrator',
    'ManageGuild',
    'ManageRoles',
    'ManageChannels',
    'ManageWebhooks',
    'BanMembers',
    'KickMembers',
    'ModerateMembers',
    'ManageMessages',
    'ManageThreads',
    'ManageNicknames',
    'ManageGuildExpressions',
    'ManageEvents',
    'MentionEveryone',
    'MuteMembers',
    'DeafenMembers',
    'MoveMembers',
    'ViewAuditLog',
    'PinMessages',
    'BypassSlowmode'
];

function validateGuildId(guildId) {
    if (!guildId || typeof guildId !== 'string' || !/^\d{17,19}$/.test(guildId)) {
        throw createError(
            `Invalid guild ID: ${guildId}`,
            ErrorTypes.VALIDATION,
            'Invalid server ID provided.',
            { guildId }
        );
    }
}

function validateMessageId(messageId) {
    if (!messageId || typeof messageId !== 'string' || !/^\d{17,19}$/.test(messageId)) {
        throw createError(
            `Invalid message ID: ${messageId}`,
            ErrorTypes.VALIDATION,
            'Invalid message ID provided.',
            { messageId }
        );
    }
}

function validateRoleId(roleId) {
    if (!roleId || typeof roleId !== 'string' || !/^\d{17,19}$/.test(roleId)) {
        throw createError(
            `Invalid role ID: ${roleId}`,
            ErrorTypes.VALIDATION,
            'Invalid role ID provided.',
            { roleId }
        );
    }
}

function sensitivePermissionReason(role) {
    if (!role?.permissions) return 'Polymath could not check this role’s permissions.';
    const name = permissions => DANGEROUS_PERMISSIONS.find(flag => permissions.has(flag))
        ?.replace(/([a-z])([A-Z])/g, '$1 $2');
    const permission = name(role.permissions);
    if (permission) return `This role has sensitive permissions including **${permission}**.`;
    for (const channel of role.guild.channels.cache.values()) {
        const allow = channel.permissionOverwrites?.cache.get(role.id)?.allow;
        const override = allow && name(allow);
        if (override) return `A channel gives this role sensitive permissions including **${override}**.`;
    }
    return null;
}

export function hasDangerousPermissions(role) {
    return Boolean(sensitivePermissionReason(role));
}

export function roleRestriction(guild, role, actor = null) {
    if (!role || role.guild.id !== guild.id) return 'Choose a role in this server.';
    if (role.id === guild.id || role.managed) return 'Choose a regular role, excluding @everyone and managed roles.';
    const bot = guild.members.me;
    if (!bot?.permissions.has('ManageRoles')) {
        return 'Polymath needs the Manage Roles permission in Server Settings → Roles.';
    }
    if (bot.roles.highest.comparePositionTo(role) <= 0) {
        return 'Move Polymath’s highest role above the selected role in Server Settings → Roles.';
    }
    if (actor && actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(role) <= 0) {
        return 'Choose a role below your highest role.';
    }
    return sensitivePermissionReason(role);
}

// null means the view permissions could not be checked. Never approve that case.
export function privateChannelIds(guild, role) {
    const everyone = guild.roles.everyone;
    if (!everyone || !guild.channels?.cache) return null;
    const ids = [];
    for (const channel of guild.channels.cache.values()) {
        if (channel.isThread?.()) continue; // Parent channel carries the role overwrites.
        const publicView = channel.permissionsFor?.(everyone);
        if (!publicView) return null;
        if (publicView.has('ViewChannel')) continue;
        const roleView = channel.permissionsFor(role);
        if (!roleView) return null;
        if (roleView.has('ViewChannel')) {
            if (!channel.id) return null;
            ids.push(channel.id);
        }
    }
    return ids;
}

// One strict config read per panel interaction. Ordinary config reads may return
// defaults during a storage outage, which cannot authorize a role change.
export async function roleAccessCheck(client, guild, { actor = null, selfService = false, manualVerification = false } = {}) {
    const unavailable = 'Role settings are unavailable. Try again when the database is connected.';
    const locked = 'Role changes are paused by the server security lock.';
    if (!guild || client?.isSecurityLocked?.(guild.id)) return () => locked;
    try {
        const config = await client.db.getGuildRoleConfig(guild.id);
        if (!config || typeof config !== 'object' || Array.isArray(config)) return () => unavailable;
        const protectedIds = (process.env.PROTECTED_ROLE_IDS || '').split(',').map(id => id.trim()).filter(Boolean);
        for (const role of [config.modRole, config.adminRole]) {
            if (role != null && role !== '') protectedIds.push(typeof role === 'string' ? role : role.id);
        }
        if (protectedIds.some(id => typeof id !== 'string' || !/^\d{17,20}$/.test(id))) return () => unavailable;
        return role => {
            if (client.isSecurityLocked?.(guild.id)) return locked;
            if (protectedIds.includes(role?.id)) return 'This role is protected by server policy.';
            const restriction = roleRestriction(guild, role, actor);
            if (restriction) return restriction;
            if (selfService || manualVerification) {
                const channels = privateChannelIds(guild, role);
                if (!channels) return 'Polymath could not check access to private channels. Try again later.';
                if (!channels.length) return null;
                if (!manualVerification) return 'Choose a public role that does not grant access to private channels.';

                const verification = config.verification;
                const approved = verification?.memberAccess;
                if (verification?.enabled !== true || verification.roleId !== role.id || approved?.roleId !== role.id ||
                    !Array.isArray(approved.channelIds) || !channels.every(id => approved.channelIds.includes(id))) {
                    return 'This role opens private channels. An administrator must review it in `/verification dashboard` → Change Verified Role.';
                }
            }
            return null;
        };
    } catch (error) {
        logger.warn('Role policy unavailable', { guildId: guild.id, reason: error.message });
        return () => unavailable;
    }
}

export async function managedRoleRestriction(client, guild, role, options) {
    const check = await roleAccessCheck(client, guild, options);
    return check(role);
}

// Older records keyed roles by emoji. Keep the existing role IDs when they are edited.
function normalizePanel(panel) {
    if (!panel || Array.isArray(panel.roles)) return panel;
    const entries = Object.entries(panel.roles || {});
    return {
        ...panel,
        roles: [...new Set(entries.map(([, id]) => id))],
        emojis: Object.fromEntries(entries.map(([emoji, id]) => [id, emoji])),
    };
}

async function validateRoleSafety(client, guildId, roleId) {
    const guild = client.guilds?.cache?.get(guildId) || await client.guilds?.fetch?.(guildId).catch(() => null);
    if (!guild) {
        throw createError(
            `Guild not found for role validation: ${guildId}`,
            ErrorTypes.VALIDATION,
            'Server not found while validating reaction roles.',
            { guildId, roleId }
        );
    }

    const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
    if (!role) {
        throw createError(
            `Role not found: ${roleId}`,
            ErrorTypes.VALIDATION,
            'One or more selected roles no longer exist.',
            { guildId, roleId }
        );
    }

    const restriction = await managedRoleRestriction(client, guild, role, { selfService: true });
    if (restriction) {
        throw createError(
            `Protected role: ${roleId}`,
            ErrorTypes.PERMISSION,
            restriction,
            { guildId, roleId }
        );
    }
}

export async function getReactionRoleMessage(client, guildId, messageId) {
    try {
        validateGuildId(guildId);
        validateMessageId(messageId);
        
        const key = getReactionRoleKey(guildId, messageId);
        const data = await client.db.get(key);
        return normalizePanel(data?.value ?? data) || null;
    } catch (error) {
        if (error.name === 'TitanBotError') {
            throw error;
        }
        logger.error(`Error getting reaction role message ${messageId} in guild ${guildId}:`, error);
        throw createError(
            `Database error retrieving reaction role message`,
            ErrorTypes.DATABASE,
            'Failed to retrieve reaction role data. Please try again.',
            { guildId, messageId, originalError: error.message }
        );
    }
}

export async function createReactionRoleMessage(client, guildId, channelId, messageId, roleIds, emojis = {}, color = null, { title, description } = {}) {
    try {
        validateGuildId(guildId);
        validateMessageId(messageId);
        
        if (!channelId || typeof channelId !== 'string' || !/^\d{17,19}$/.test(channelId)) {
            throw createError(
                `Invalid channel ID: ${channelId}`,
                ErrorTypes.VALIDATION,
                'Invalid channel ID provided.',
                { channelId }
            );
        }
        
        if (!Array.isArray(roleIds) || roleIds.length === 0) {
            throw createError(
                'No roles provided',
                ErrorTypes.VALIDATION,
                'You must provide at least one role.',
                { roleIds }
            );
        }
        
        if (roleIds.length > MAX_ROLES_PER_MESSAGE) {
            throw createError(
                `Too many roles: ${roleIds.length}`,
                ErrorTypes.VALIDATION,
                `You can only add up to ${MAX_ROLES_PER_MESSAGE} roles per reaction role message.`,
                { roleIds, limit: MAX_ROLES_PER_MESSAGE }
            );
        }

        for (const roleId of roleIds) {
            validateRoleId(roleId);
            await validateRoleSafety(client, guildId, roleId);
        }
        
        const reactionRoleData = {
            guildId,
            channelId,
            messageId,
            roles: roleIds,
            emojis,
            color,
            title,
            description,
            createdAt: new Date().toISOString()
        };
        
        const key = getReactionRoleKey(guildId, messageId);
        if (await client.db.set(key, reactionRoleData) === false) throw new Error('Panel save failed');
        
        logger.info(`Created reaction role message ${messageId} in guild ${guildId} with ${roleIds.length} roles`);
        return reactionRoleData;
    } catch (error) {
        if (error.name === 'TitanBotError') {
            throw error;
        }
        logger.error(`Error creating reaction role message in guild ${guildId}:`, error);
        throw createError(
            `Database error creating reaction role message`,
            ErrorTypes.DATABASE,
            'Failed to save reaction role data. Please try again.',
            { guildId, messageId, originalError: error.message }
        );
    }
}

export async function addReactionRole(client, guildId, messageId, emoji, roleId) {
    try {
        validateGuildId(guildId);
        validateMessageId(messageId);
        validateRoleId(roleId);
        await validateRoleSafety(client, guildId, roleId);
        
        const key = getReactionRoleKey(guildId, messageId);
        const data = await getReactionRoleMessage(client, guildId, messageId) || {
            messageId,
            guildId,
            channelId: '',
            roles: []
        };

        if (!data.roles.includes(roleId)) {
            if (data.roles.length >= MAX_ROLES_PER_MESSAGE) {
                throw createError('Panel full', ErrorTypes.VALIDATION, 'A panel can contain up to 25 roles.');
            }
            data.roles.push(roleId);
        }
        data.emojis = { ...data.emojis, [roleId]: emoji };
        
        await client.db.set(key, data);
        logger.info(`Added reaction role for emoji ${emoji} to message ${messageId} in guild ${guildId}`);
        return true;
    } catch (error) {
        if (error.name === 'TitanBotError') {
            throw error;
        }
        logger.error(`Error adding reaction role in guild ${guildId}:`, error);
        throw createError(
            `Database error adding reaction role`,
            ErrorTypes.DATABASE,
            'Failed to add reaction role. Please try again.',
            { guildId, messageId, originalError: error.message }
        );
    }
}

export async function deleteReactionRoleMessage(client, guildId, messageId) {
    try {
        validateGuildId(guildId);
        validateMessageId(messageId);
        
        const key = getReactionRoleKey(guildId, messageId);
        const data = await getReactionRoleMessage(client, guildId, messageId);
        
        if (!data) {
            
            logger.debug(`Reaction role message ${messageId} does not exist in guild ${guildId}, nothing to delete`);
            return true;
        }
        
        await client.db.delete(key);
        logger.info(`Deleted reaction role message ${messageId} in guild ${guildId}`);
        return true;
    } catch (error) {
        if (error.name === 'TitanBotError') {
            throw error;
        }
        logger.error(`Error deleting reaction role message in guild ${guildId}:`, error);
        throw createError(
            `Database error deleting reaction role message`,
            ErrorTypes.DATABASE,
            'Failed to delete reaction role message. Please try again.',
            { guildId, messageId, originalError: error.message }
        );
    }
}

export async function removeReactionRole(client, guildId, messageId, emoji) {
    try {
        validateGuildId(guildId);
        validateMessageId(messageId);
        
        const key = getReactionRoleKey(guildId, messageId);
        const data = await getReactionRoleMessage(client, guildId, messageId);
        
        const roleId = data?.roles.find(id => data.emojis?.[id] === emoji);
        if (!roleId) {
            return false;
        }

        data.roles = data.roles.filter(id => id !== roleId);
        delete data.emojis[roleId];

        if (Object.keys(data.roles).length === 0) {
            await client.db.delete(key);
            logger.info(`Removed last reaction role from message ${messageId}, deleted message data`);
        } else {
            await client.db.set(key, data);
            logger.info(`Removed reaction role for emoji ${emoji} from message ${messageId}`);
        }
        
        return true;
    } catch (error) {
        if (error.name === 'TitanBotError') {
            throw error;
        }
        logger.error(`Error removing reaction role in guild ${guildId}:`, error);
        throw createError(
            `Database error removing reaction role`,
            ErrorTypes.DATABASE,
            'Failed to remove reaction role. Please try again.',
            { guildId, messageId, originalError: error.message }
        );
    }
}

export async function getAllReactionRoleMessages(client, guildId) {
    try {
        validateGuildId(guildId);
        
        const prefix = getReactionRolesPrefix(guildId);
        
        let keys;
        try {
            keys = await client.db.list(prefix);
            
            if (keys && typeof keys === 'object') {
                if (Array.isArray(keys)) {
                    
                } else if (keys.value && Array.isArray(keys.value)) {
                    keys = keys.value;
                } else {
                    const allKeys = await client.db.list();
                    
                    if (Array.isArray(allKeys)) {
                        keys = allKeys.filter(key => key.startsWith(prefix));
                    } else if (allKeys.value && Array.isArray(allKeys.value)) {
                        keys = allKeys.value.filter(key => key.startsWith(prefix));
                    } else {
                        return [];
                    }
                }
            } else {
                return [];
            }
        } catch (listError) {
            logger.error(`Error listing reaction role keys for guild ${guildId}:`, listError);
            throw createError(
                'Database error listing reaction roles',
                ErrorTypes.DATABASE,
                'Failed to retrieve reaction role list. Please try again.',
                { guildId, originalError: listError.message }
            );
        }
        
        if (!keys || keys.length === 0) {
            return [];
        }

        const messages = [];
        
        for (const key of keys) {
            try {
                const data = await client.db.get(key);
                
                if (data) {
                    let actualData;
                    if (data && data.ok && data.value) {
                        actualData = data.value;
                    } else if (data && data.value) {
                        actualData = data.value;
                    } else {
                        actualData = data;
                    }
                    
                    if (actualData && actualData.messageId && actualData.channelId) {
                        messages.push(normalizePanel(actualData));
                    } else if (actualData) {
                        logger.warn(`Skipping malformed reaction role data for guild ${guildId}:`, actualData);
                    }
                }
            } catch (dataError) {
                logger.warn(`Error getting data for reaction role key ${key}:`, dataError);
                
            }
        }

        return messages;
    } catch (error) {
        if (error.name === 'TitanBotError') {
            throw error;
        }
        logger.error(`Error getting all reaction role messages for guild ${guildId}:`, error);
        throw createError(
            'Database error retrieving reaction roles',
            ErrorTypes.DATABASE,
            'Failed to retrieve reaction role messages. Please try again.',
            { guildId, originalError: error.message }
        );
    }
}

export async function setReactionRoleChannel(client, guildId, messageId, channelId) {
    try {
        validateGuildId(guildId);
        validateMessageId(messageId);
        
        if (!channelId || typeof channelId !== 'string' || !/^\d{17,19}$/.test(channelId)) {
            throw createError(
                `Invalid channel ID: ${channelId}`,
                ErrorTypes.VALIDATION,
                'Invalid channel ID provided.',
                { channelId }
            );
        }
        
        const key = getReactionRoleKey(guildId, messageId);
        const data = await getReactionRoleMessage(client, guildId, messageId) || {
            messageId,
            guildId,
            channelId: '',
            roles: {}
        };

        data.channelId = channelId;
        await client.db.set(key, data);
        logger.info(`Set channel ${channelId} for reaction role message ${messageId}`);
        return true;
    } catch (error) {
        if (error.name === 'TitanBotError') {
            throw error;
        }
        logger.error(`Error setting channel for reaction role message ${messageId}:`, error);
        throw createError(
            `Database error setting reaction role channel`,
            ErrorTypes.DATABASE,
            'Failed to update reaction role channel. Please try again.',
            { guildId, messageId, channelId, originalError: error.message }
        );
    }
}
