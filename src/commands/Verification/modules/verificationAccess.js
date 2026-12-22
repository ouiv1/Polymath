import { MessageFlags } from 'discord.js';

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
