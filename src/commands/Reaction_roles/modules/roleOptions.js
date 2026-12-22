import { LabelBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { DEFAULT_EMOJI, panelEmoji, resolveRoleEmoji } from '../../../services/reactionRolePanel.js';

function input(id, value, maxLength) {
    return new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short)
        .setMaxLength(maxLength).setRequired(false).setValue(value ?? '');
}

export function roleOptionsModal(customId, panel, guild, roleId) {
    const name = guild.roles.cache.get(roleId)?.name ?? 'Role name';
    const emoji = panelEmoji(panel, guild, roleId);
    const position = panel.roles.indexOf(roleId) + 1;
    return new ModalBuilder().setCustomId(customId).setTitle('Edit role options').addLabelComponents(
        new LabelBuilder().setLabel('Emoji')
            .setDescription(`Use one emoji or :server_emoji:. Leave blank for ${DEFAULT_EMOJI}.`)
            .setTextInputComponent(input('emoji', emoji, 64)),
        new LabelBuilder().setLabel('Dropdown label')
            .setDescription('Leave blank to use the Discord role name.')
            .setTextInputComponent(input('label', panel.roleLabels?.[roleId], 100).setPlaceholder(name)),
        new LabelBuilder().setLabel('Dropdown description')
            .setTextInputComponent(input('description', panel.roleDescriptions?.[roleId], 100)
                .setPlaceholder('What does this role give members?')),
        new LabelBuilder().setLabel('Position on the panel')
            .setDescription(`Enter a number from 1 to ${panel.roles.length}. The first role is 1.`)
            .setTextInputComponent(input('position', String(position), 2).setRequired(true)),
    );
}

export function readRoleOptions(fields, current, guild, roleId) {
    const index = current.roles.indexOf(roleId);
    if (index < 0) return { error: 'That role is no longer on this panel.' };
    const emoji = resolveRoleEmoji(fields.getTextInputValue('emoji'), guild);
    if (!emoji) return { error: 'Use one emoji or a :server_emoji: available to Polymath.' };
    const label = fields.getTextInputValue('label').trim();
    const description = fields.getTextInputValue('description').trim();
    if (label.length > 100 || description.length > 100) {
        return { error: 'The dropdown label and description can each contain up to 100 characters.' };
    }
    const position = fields.getTextInputValue('position').trim();
    if (!/^[1-9]\d?$/.test(position) || Number(position) > current.roles.length) {
        return { error: `Enter a whole number from 1 to ${current.roles.length} for the position.` };
    }

    const roles = [...current.roles];
    roles.splice(index, 1);
    roles.splice(Number(position) - 1, 0, roleId);
    const emojis = { ...current.emojis, [roleId]: emoji };
    const roleLabels = { ...current.roleLabels };
    const roleDescriptions = { ...current.roleDescriptions };
    if (label) roleLabels[roleId] = label;
    else delete roleLabels[roleId];
    if (description) roleDescriptions[roleId] = description;
    else delete roleDescriptions[roleId];
    return { changes: { roles, emojis, roleLabels, roleDescriptions } };
}
