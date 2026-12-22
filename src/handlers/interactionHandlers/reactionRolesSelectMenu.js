import { EmbedBuilder, MessageFlags } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { handleInteractionError, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { getColor } from '../../config/bot.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { getReactionRoleMessage, roleAccessCheck } from '../../services/reactionRoleService.js';
import { panelEmoji } from '../../services/reactionRolePanel.js';
import { getReactionRoleKey } from '../../utils/database/keys.js';
import { Mutex } from '../../utils/mutex.js';

function selectionError(interaction, panel) {
    const { guild, values, component } = interaction;
    const changed = 'This panel has changed. Please make your selection again.';
    if (!panel) return 'This reaction role message is no longer active.';
    if (panel.paused) return 'This role panel is paused. Your roles have not changed.';
    if (guild.id !== interaction.guildId || panel.channelId !== interaction.channelId ||
        (panel.guildId != null && panel.guildId !== interaction.guildId) ||
        (panel.messageId != null && panel.messageId !== interaction.message.id) ||
        !Array.isArray(panel.roles) || !panel.roles.length || panel.roles.length > 25 ||
        new Set(panel.roles).size !== panel.roles.length) return changed;

    const limit = panel.maxSelections ?? panel.roles.length;
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) return changed;
    const visible = panel.roles.filter(id => guild.roles.cache.has(id));
    if (!Array.isArray(values) || new Set(values).size !== values.length ||
        values.some(id => !visible.includes(id))) return changed;
    if (values.length > limit) return `Choose at most ${limit} role${limit === 1 ? '' : 's'} on this panel.`;

    // A submission from an older menu must not remove a role the member never saw.
    if (interaction.message.components && !component) return changed;
    if (component && (component.disabled || (component.maxValues ?? 1) !== Math.min(visible.length, limit) ||
        component.options?.length !== visible.length ||
        visible.some(id => !component.options.some(option => option.value === id)))) return changed;
    return null;
}

async function applySelection(interaction, client) {
    const { guild, guildId, message, user, values } = interaction;
    const panel = await getReactionRoleMessage(client, guildId, message.id);
    const error = selectionError(interaction, panel);
    if (error) return { error };

    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (!me?.permissions.has('ManageRoles')) {
        throw createError(
            'Unable to verify ManageRoles permission',
            ErrorTypes.PERMISSION,
            me ? 'I do not have permission to manage roles in this server.' : 'I could not verify my server permissions. Please try again.',
            { guildId }
        );
    }

    // Two rapid submissions can carry the same member snapshot. Fetch after acquiring the lock.
    const member = panel.maxSelections == null
        ? interaction.member
        : await guild.members.fetch({ user: user.id, force: true }).catch(() => null);
    if (!member || member.id !== user.id) return { error: 'I could not verify your current roles. Please try again.' };

    const checkRole = await roleAccessCheck(client, guild, { selfService: true });
    const held = panel.roles.filter(id => member.roles.cache.has(id));
    const removals = held.filter(id => !values.includes(id));
    const additions = values.filter(id => !held.includes(id));
    const addedRoles = [];
    const removedRoles = [];
    const skippedRoles = [];
    let occupied = held.length;

    // Do not drop a member's current choice to switch to an unavailable role.
    if (panel.maxSelections != null && additions.some(id => checkRole(guild.roles.cache.get(id)))) {
        return { error: 'A selected role is no longer available. Your roles have not changed.' };
    }

    // Only a successful removal frees a slot. Discord's role methods return clones,
    // so the cached member may not reflect a successful write until a later event.
    for (const id of [...removals, ...additions]) {
        const adding = values.includes(id);
        const role = guild.roles.cache.get(id);
        if (checkRole(role) || (adding && panel.maxSelections != null && occupied >= panel.maxSelections)) {
            skippedRoles.push(id);
            continue;
        }
        try {
            if (adding) {
                occupied++;
                await member.roles.add(role);
                addedRoles.push(role);
            } else {
                await member.roles.remove(role);
                occupied--;
                removedRoles.push(role);
            }
        } catch (roleError) {
            logger.error(`Could not change role ${id} for ${member.id}`, roleError);
            skippedRoles.push(id);
        }
    }
    return { panel, member, addedRoles, removedRoles, skippedRoles };
}

export async function handleReactionRolesSelectMenu(interaction, client) {
    try {
        const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferSuccess) return;

        if (!interaction.inGuild() || !interaction.guild || !interaction.member) {
            throw createError(
                'Reaction role interaction used outside a guild context',
                ErrorTypes.VALIDATION,
                'This reaction role menu can only be used inside a server.',
                { userId: interaction.user.id }
            );
        }

        logger.debug(`Reaction role select menu interaction by ${interaction.user.tag} on message ${interaction.message.id}`);

        const key = getReactionRoleKey(interaction.guildId, interaction.message.id);
        // Serialize against other selections and dashboard edits. Never hold the lock during logging.
        const result = await Mutex.runExclusive(key, () => applySelection(interaction, client));
        if (result.error) return await interaction.editReply(result.error);

        const { panel, member, addedRoles, removedRoles, skippedRoles } = result;
        const roleDisplay = role => `${panelEmoji(panel, interaction.guild, role.id)} <@&${role.id}>`;

        let description = '🦇 **Your roles**\n\n';

        if (addedRoles.length > 0) {
            description += `✅ **Added:** ${addedRoles.map(roleDisplay).join(', ')}\n`;
        }

        if (removedRoles.length > 0) {
            description += `❌ **Removed:** ${removedRoles.map(roleDisplay).join(', ')}\n`;
        }

        if (addedRoles.length === 0 && removedRoles.length === 0) {
            description += 'No changes were made to your roles.';
        }

        if (skippedRoles.length > 0) {
            description += `\n⚠️ **Skipped:** ${skippedRoles.length} role${skippedRoles.length !== 1 ? 's' : ''} (permissions, update failure or panel limit)`;
        }

        const responseEmbed = new EmbedBuilder()
            .setDescription(description)
            .setColor(getColor('success'))
            .setTimestamp();

        await interaction.editReply({ embeds: [responseEmbed] });

        if (addedRoles.length > 0 || removedRoles.length > 0) {
            try {
                await logEvent({
                    client,
                    guildId: interaction.guildId,
                    eventType: EVENT_TYPES.REACTION_ROLE_UPDATE,
                    data: {
                        description: `Reaction roles updated for ${member.user.tag}`,
                        userId: member.user.id,
                        channelId: interaction.channelId,
                        fields: [
                            {
                                name: '👤 Member',
                                value: `${member.user.tag} (${member.user.id})`,
                                inline: false
                            },
                            ...(addedRoles.length > 0 ? [{
                                name: '✅ Roles Added',
                                value: addedRoles.map(role => role.name).join(', ').slice(0, 1024),
                                inline: false
                            }] : []),
                            ...(removedRoles.length > 0 ? [{
                                name: '❌ Roles Removed',
                                value: removedRoles.map(role => role.name).join(', ').slice(0, 1024),
                                inline: false
                            }] : [])
                        ]
                    }
                });
            } catch (logError) {
                logger.warn('Failed to log reaction role update:', logError);
            }
        }

        logger.info(`Reaction roles updated for ${member.user.tag}: +${addedRoles.length}, -${removedRoles.length}`);

    } catch (error) {
        await handleInteractionError(interaction, error, {
            type: 'select_menu',
            customId: 'reaction_roles'
        });
    }
}
