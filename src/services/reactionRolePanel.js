import {
    ActionRowBuilder, EmbedBuilder, LabelBuilder, ModalBuilder, RoleSelectMenuBuilder,
    StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { getColor } from '../config/bot.js';
import { preserveEmbedColor, targetEmbed } from './embedColors.js';
import { applyPanelImages } from '../commands/Reaction_roles/modules/panelImages.js';

export const DEFAULT_EMOJI = '🦇';

// Return the canonical mention for a custom server emoji. Never trust an external emoji ID.
export function resolveRoleEmoji(input, guild) {
    const value = input?.trim();
    if (!value) return DEFAULT_EMOJI;
    if (/^\p{RGI_Emoji}$/v.test(value)) return value;
    if (/^\p{Emoji}$/v.test(value) && /^\p{Extended_Pictographic}$/v.test(value)) return value + '\uFE0F';
    const id = value.match(/^<a?:\w{2,32}:(\d{17,20})>$/)?.[1];
    const name = value.match(/^:(\w{2,32}):$/)?.[1];
    const emoji = id ? guild.emojis.cache.get(id) : name && guild.emojis.cache.find(item => item.name === name);
    if (!emoji?.available) return null;
    const restricted = emoji.roles.cache;
    if (restricted.size && !restricted.some(role => guild.members.me?.roles.cache.has(role.id))) return null;
    return emoji.toString();
}

export function panelEmoji(panel, guild, id) {
    return resolveRoleEmoji(panel.emojis?.[id], guild) || DEFAULT_EMOJI;
}

export function roleListFields(panel, guild) {
    const fields = [];
    const name = panel.heading || 'Available Roles';
    let value = '';
    for (const id of panel.roles) {
        const line = `${panelEmoji(panel, guild, id)} <@&${id}>`;
        if (value.length + line.length + 1 > 1024) {
            fields.push({ name, value });
            value = '';
        }
        value += (value ? '\n' : '') + line;
    }
    fields.push({ name, value: value || 'None' });
    return fields;
}

export function panelPayload(panel, guild, title, description, message, files) {
    const roles = panel.roles.map(id => guild.roles.cache.get(id)).filter(Boolean);
    const visible = { ...panel, roles: roles.map(role => role.id) };
    const max = Math.min(panel.maxSelections ?? roles.length, roles.length);
    const hint = panel.maxSelections === 1
        ? 'Choose one role. Clear your selection to remove it.'
        : panel.maxSelections
            ? `Choose up to ${max} roles to keep. Clear your selection to remove them.`
            : 'Select all roles you want to keep. Clear your selection to remove them.';
    const embed = new EmbedBuilder()
        .setTitle(title)
        .setDescription(description)
        .setColor(panel.color ?? getColor('info'))
        .addFields(roleListFields(visible, guild))
        .setFooter({ text: panel.footer || hint });
    applyPanelImages(embed, panel, message, files);
    if (panel.color == null) targetEmbed(embed, 'reactroles');
    else preserveEmbedColor(embed);
    if (!roles.length) return { embeds: [embed], components: [] };
    const menu = new StringSelectMenuBuilder()
        .setCustomId('reaction_roles')
        .setPlaceholder(panel.paused ? 'Role selection is paused' :
            panel.placeholder || (panel.maxSelections === 1 ? 'Choose one role' : 'Choose your roles'))
        .setDisabled(Boolean(panel.paused))
        .setMinValues(0)
        .setMaxValues(max)
        .addOptions(roles.map(role => ({
            label: panel.roleLabels?.[role.id] || role.name.slice(0, 100),
            description: panel.roleDescriptions?.[role.id],
            value: role.id,
            emoji: panelEmoji(panel, guild, role.id),
        })));
    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
}

export function roleEditorModal(id, panel, guild, remove) {
    const modal = new ModalBuilder().setCustomId(id);
    if (remove) {
        const menu = new StringSelectMenuBuilder()
            .setCustomId('role_id')
            .setRequired(true)
            .addOptions(panel.roles.map(value => ({
                label: guild.roles.cache.get(value)?.name || `Deleted role ${value}`,
                value,
                emoji: panelEmoji(panel, guild, value),
            })));
        return modal.setTitle('Remove a role').addLabelComponents(
            new LabelBuilder().setLabel('Role to remove from this panel').setStringSelectMenuComponent(menu),
        );
    }
    return modal.setTitle('Add or edit a role').addLabelComponents(
        new LabelBuilder().setLabel('Role')
            .setDescription('Choose an existing panel role to change its emoji.')
            .setRoleSelectMenuComponent(new RoleSelectMenuBuilder().setCustomId('role_id').setRequired(true)),
        new LabelBuilder().setLabel('Emoji')
            .setDescription('Use one emoji or :server_emoji:. Leave blank for 🦇.')
            .setTextInputComponent(new TextInputBuilder().setCustomId('emoji').setStyle(TextInputStyle.Short)
                .setPlaceholder('🩸').setMaxLength(64).setRequired(false)),
    );
}
