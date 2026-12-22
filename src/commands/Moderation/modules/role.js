import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { roleRestriction, managedRoleRestriction } from '../../../services/reactionRoleService.js';
import { EVENT_TYPES, logEvent } from '../../../services/loggingService.js';
import { successEmbed, infoEmbed } from '../../../utils/embeds.js';
import { createError, ErrorTypes } from '../../../utils/errorHandler.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { logger } from '../../../utils/logger.js';

const data = new SlashCommandBuilder()
    .setName('role')
    .setDescription('Give or take a member role')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles);

for (const [name, description] of [['give', 'Give a member a role'], ['take', 'Remove a role from a member']]) {
    data.addSubcommand(command => command.setName(name).setDescription(description)
        .addUserOption(option => option.setName('target').setDescription('Server member').setRequired(true))
        .addRoleOption(option => option.setName('role').setDescription('Role to change').setRequired(true))
        .addStringOption(option => option.setName('reason').setDescription('Audit log reason').setMaxLength(300)));
}

export function staffRoleRestriction(guild, actor, target, role) {
    if (!guild || !actor?.permissions?.has('ManageRoles')) return 'You need Manage Roles to change a member’s roles.';
    if (!target || target.guild.id !== guild.id) return 'Choose a current member of this server.';
    if (target.id === actor.id || target.id === guild.ownerId || target.id === guild.members.me?.id) {
        return 'Choose another member, excluding the server owner and Polymath.';
    }
    if (!target.manageable || (actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(target.roles.highest) <= 0)) {
        return 'The member must be below both you and Polymath in the role list.';
    }
    return roleRestriction(guild, role, actor);
}

export default {
    data,
    category: 'moderation',
    slashOnly: true,
    async execute(interaction) {
        const { guild, member: actor, options } = interaction;
        const action = options.getSubcommand();
        const target = options.getMember('target');
        const role = options.getRole('role');
        const restriction = staffRoleRestriction(guild, actor, target, role);
        if (restriction) throw createError('Role change denied', ErrorTypes.PERMISSION, restriction);
        if (!['give', 'take'].includes(action)) throw createError('Unknown role action', ErrorTypes.VALIDATION, 'Choose give or take.');
        if (!await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;
        const denied = await managedRoleRestriction(interaction.client, guild, role, { actor });
        if (denied) throw createError('Role change denied', ErrorTypes.PERMISSION, denied);
        const give = action === 'give';
        if (target.roles.cache.has(role.id) === give) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [infoEmbed('No change', `${target} ${give ? 'already has' : 'does not have'} ${role}.`)],
            });
        }
        const reason = options.getString('reason') || 'No reason provided';
        const audit = `${actor.user.tag} (${actor.id}) • ${reason}`;
        if (give) await target.roles.add(role, audit);
        else await target.roles.remove(role, audit);
        const description = `${give ? 'Gave' : 'Removed'} ${role} ${give ? 'to' : 'from'} ${target}.`;
        await InteractionHelper.safeEditReply(interaction, { embeds: [successEmbed('Role updated', description)] });
        await logEvent({
            client: interaction.client,
            guildId: guild.id,
            eventType: EVENT_TYPES.ROLE_UPDATE,
            data: {
                userId: target.id,
                description,
                fields: [{ name: 'Moderator', value: actor.toString() }, { name: 'Reason', value: reason }],
            },
        }).catch(error => logger.warn('Unable to log role change', error));
    },
};
