import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, MessageFlags } from 'discord.js';
import { managedRoleRestriction, privateChannelIds } from '../../../services/reactionRoleService.js';

// Dashboard collectors can outlive command authorization and a security lock.
export async function mayEditVerification(interaction) {
    const locked = interaction.client.isSecurityLocked?.(interaction.guildId);
    if (!locked && interaction.memberPermissions?.has('ManageGuild')) return true;
    await interaction.reply({
        content: locked ? 'Verification settings are locked.' : 'You need Manage Server to edit verification.',
        flags: MessageFlags.Ephemeral,
    }).catch(() => {});
    return false;
}

// Both callers have deferred an ephemeral response. Only an administrator can
// approve opening member channels, and only for the role and channels shown.
export async function reviewVerificationRole(interaction, client, role) {
    const { guild } = interaction;
    const denied = await managedRoleRestriction(client, guild, role, { actor: interaction.member });
    if (denied) return { denied };
    const channelIds = privateChannelIds(guild, role);
    if (!channelIds) return { denied: 'Polymath could not check channel access. Try again later.' };
    if (!channelIds.length) return {};
    if (interaction._isPrefixCommand || !interaction.memberPermissions?.has('Administrator')) {
        return { denied: 'This role opens private channels. A server administrator must approve it using the verification slash command.' };
    }

    const accept = 'verif_approve_access';
    const cancel = 'verif_cancel_access';
    const channels = channelIds.map(id => `<#${id}>`).join(' ');
    const prompt = await interaction.editReply({
        content: `Anyone who clicks Verify or runs \`/verify\` can get <@&${role.id}> and see these channels and categories. Only approve if all of them are for every verified member.`,
        allowedMentions: { parse: [] },
        embeds: channels.length <= 4096 ? [{ description: channels }] : [],
        files: channels.length <= 4096 ? [] : [{
            name: 'member-channels.txt',
            attachment: Buffer.from(channelIds.map(id => `${guild.channels.cache.get(id).name} (${id})`).join('\n')),
        }],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(accept).setStyle(ButtonStyle.Primary).setLabel('Approve Member Access'),
            new ButtonBuilder().setCustomId(cancel).setStyle(ButtonStyle.Secondary).setLabel('Cancel'),
        )],
    });
    const choice = await prompt.awaitMessageComponent({
        componentType: ComponentType.Button, time: 90_000,
        filter: i => i.user.id === interaction.user.id && [accept, cancel].includes(i.customId),
    }).catch(() => null);
    const clear = { embeds: [], attachments: [], components: [] };
    if (!choice || choice.customId === cancel) {
        const reply = { ...clear, content: 'Verification settings were left unchanged.' };
        if (choice) await choice.update(reply);
        else await interaction.editReply(reply);
        return { cancelled: true };
    }

    await choice.update({ ...clear, content: null, embeds: [{ description: 'Checking role permissions…' }] });
    if (!choice.memberPermissions?.has('Administrator')) return { denied: 'Administrator permission is required.' };
    const current = guild.roles.cache.get(role.id);
    const restriction = await managedRoleRestriction(client, guild, current, { actor: choice.member });
    if (restriction) return { denied: restriction };
    const latest = privateChannelIds(guild, current);
    if (!latest || latest.length !== channelIds.length || latest.some(id => !channelIds.includes(id))) {
        return { denied: 'Channel access changed during review. Select the role again.' };
    }
    return { memberAccess: { roleId: role.id, channelIds } };
}
