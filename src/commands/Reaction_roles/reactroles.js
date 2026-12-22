import { getColor } from '../../config/bot.js';
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, ActionRowBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle, MessageFlags, EmbedBuilder, LabelBuilder, CheckboxBuilder, TextDisplayBuilder } from 'discord.js';
import { successEmbed, warningEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { createError, ErrorTypes, replyUserError } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createReactionRoleMessage, roleAccessCheck, managedRoleRestriction, getReactionRoleMessage, getAllReactionRoleMessages, deleteReactionRoleMessage } from '../../services/reactionRoleService.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import {
    getReactionRolePanelStatus,
    formatPanelStatusField,
} from '../../utils/panelStatus.js';
import { startDashboardSession } from '../../utils/dashboardSession.js';
import { getReactionRoleKey } from '../../utils/database/keys.js';
import { panelEmoji, panelPayload, resolveRoleEmoji, roleListFields, roleEditorModal } from '../../services/reactionRolePanel.js';
import { roleOptionsModal, readRoleOptions } from './modules/roleOptions.js';
import { panelImagesModal, preparePanelImages } from './modules/panelImages.js';
import { formatHexColor, parseHexColor } from '../../services/embedColors.js';
import { Mutex } from '../../utils/mutex.js';

const DASHBOARD_EPHEMERAL = MessageFlags.Ephemeral;
const COLOR_HINT = 'Use six hex digits like #980C30 or 980C30, or leave the color blank to inherit.';

function requireAdmin(interaction) {
    if (interaction.client?.isSecurityLocked?.(interaction.guildId)) {
        throw createError('Security lock', ErrorTypes.PERMISSION, 'Panel changes are paused by the server security lock.');
    }
    if (!interaction.guild || !interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
        throw createError('Panel access denied', ErrorTypes.PERMISSION, 'You need Administrator to manage reaction role panels.');
    }
}

function emojiOption(index) {
    return option => option.setName(`emoji${index}`).setMaxLength(64)
        .setDescription(`Emoji for role ${index}, such as 🩸 or :server_emoji: (default 🦇)`);
}

export default {
    data: new SlashCommandBuilder()
        .setName('reactroles')
        .setDescription('Manage reaction role assignments')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(subcommand =>
            subcommand
                .setName('setup')
                .setDescription('Set up a new reaction role panel')
                .addChannelOption(option => 
                    option.setName('channel')
                        .setDescription('The channel to send the reaction role message to')
                        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                        .setRequired(true)
                )
                .addStringOption(option =>
                    option.setName('title')
                        .setDescription('Title for the reaction role panel').setMaxLength(256)
                        .setRequired(true)
                )
                .addStringOption(option =>
                    option.setName('description')
                        .setDescription('Description for the reaction role panel').setMaxLength(2048)
                        .setRequired(true)
                )
                .addRoleOption(option => option.setName('role1').setDescription('First role').setRequired(true))
                .addStringOption(emojiOption(1))
                .addRoleOption(option => option.setName('role2').setDescription('Second role'))
                .addStringOption(emojiOption(2))
                .addRoleOption(option => option.setName('role3').setDescription('Third role'))
                .addStringOption(emojiOption(3))
                .addRoleOption(option => option.setName('role4').setDescription('Fourth role'))
                .addStringOption(emojiOption(4))
                .addRoleOption(option => option.setName('role5').setDescription('Fifth role'))
                .addStringOption(emojiOption(5))
                .addStringOption(option => option.setName('color').setMaxLength(7)
                    .setDescription('Panel color, e.g. #980C30 or 980C30. Omit to inherit the reaction role color.'))
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('dashboard')
                .setDescription('Manage and configure your reaction role panels')
                .addStringOption(option =>
                    option
                        .setName('panel')
                        .setDescription('Select a reaction role panel to manage')
                        .setRequired(false)
                        .setAutocomplete(true)
                )
        ),

    async execute(interaction) {
        requireAdmin(interaction);
        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'setup') {
            await handleSetup(interaction);
        } else if (subcommand === 'dashboard') {
            const selectedPanelId = interaction.options.getString('panel');
            await handleDashboard(interaction, selectedPanelId);
        }
    },

    async autocomplete(interaction) {
        if (interaction.commandName !== 'reactroles') return;
        if (interaction.options.getSubcommand() !== 'dashboard') return;

        // Autocomplete must respond within 3s. Build choices from stored panel data and
        // cached channels/messages only — no network fetches — to avoid DiscordAPIError 10062.
        try {
            const guildId = interaction.guild.id;
            const client = interaction.client;
            const guild = interaction.guild;

            let panels;
            try {
                panels = await getAllReactionRoleMessages(client, guildId);
            } catch {
                await interaction.respond([]).catch(() => {});
                return;
            }

            if (!panels?.length) {
                await interaction.respond([]).catch(() => {});
                return;
            }

            const choices = [];
            for (const panel of panels) {
                if (!panel.messageId || !panel.channelId) continue;

                const channel = guild.channels.cache.get(panel.channelId);
                if (!channel) continue;

                const cachedTitle = panel.title ?? channel.messages?.cache?.get(panel.messageId)?.embeds?.[0]?.title;
                const roleCount = Array.isArray(panel.roles) ? panel.roles.length : 0;
                const label = cachedTitle
                    ? `${cachedTitle} (#${channel.name})`
                    : `#${channel.name} · ${roleCount} role${roleCount === 1 ? '' : 's'}`;

                choices.push({ name: label.substring(0, 100), value: panel.messageId });
                if (choices.length >= 25) break;
            }

            await interaction.respond(choices).catch(() => {});
        } catch {
            await interaction.respond([]).catch(() => {});
        }
    }
};

async function handleSetup(interaction) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: DASHBOARD_EPHEMERAL });
    if (!deferSuccess) return;
    
    logger.info(`Reaction role setup initiated by ${interaction.user.tag} in guild ${interaction.guild.name}`);
    
    const channel = interaction.options.getChannel('channel');
    const title = interaction.options.getString('title');
    const description = interaction.options.getString('description');
    const input = interaction.options.getString('color')?.trim();
    const color = input ? parseHexColor(input) : null;
    if (input && color === null) throw createError('Invalid panel color', ErrorTypes.VALIDATION, COLOR_HINT);

    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
        throw createError(
            `Invalid channel type: ${channel.type}`,
            ErrorTypes.VALIDATION,
            'Please select a text or announcement channel.',
            { channelType: channel.type }
        );
    }

    if (!interaction.guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
        throw createError(
            'Bot missing ManageRoles permission',
            ErrorTypes.PERMISSION,
            'I need the "Manage Roles" permission to set up reaction roles.',
            { permission: 'ManageRoles' }
        );
    }
    
    if (!channel.permissionsFor(interaction.guild.members.me)?.has([
        PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory,
    ])) {
        throw createError(
            `Bot cannot send messages in ${channel.name}`,
            ErrorTypes.PERMISSION,
            `I need View Channel, Send Messages, Embed Links and Read Message History in ${channel}.`,
            { channelId: channel.id }
        );
    }

    const existingPanels = await getAllReactionRoleMessages(interaction.client, interaction.guildId);
    if (existingPanels && existingPanels.length >= 5) {
        throw createError(
            'Panel limit reached',
            ErrorTypes.VALIDATION,
            'Your guild has reached the maximum of 5 reaction role panels. Delete an existing panel to create a new one.',
            { maxPanels: 5, currentPanels: existingPanels.length }
        );
    }

    const checkRole = await roleAccessCheck(interaction.client, interaction.guild, { actor: interaction.member, selfService: true });
    const roles = [];
    const emojis = {};
    const roleValidationErrors = [];
    const seenRoleIds = new Set();
    
    for (let i = 1; i <= 5; i++) {
        const role = interaction.options.getRole(`role${i}`);
        if (!role && interaction.options.getString(`emoji${i}`)) {
            throw createError('Missing role', ErrorTypes.VALIDATION, `Choose role${i} to pair with emoji${i}.`);
        }
        if (role) {
            if (seenRoleIds.has(role.id)) {
                roleValidationErrors.push(`**${role.name}** - This role was selected more than once`);
                continue;
            }

            const restriction = checkRole(role);
            if (restriction) {
                roleValidationErrors.push(`**${role.name}** - ${restriction}`);
                continue;
            }
            const emoji = resolveRoleEmoji(interaction.options.getString(`emoji${i}`), interaction.guild);
            if (!emoji) {
                throw createError('Invalid role emoji', ErrorTypes.VALIDATION,
                    `For emoji${i}, use one emoji or a :server_emoji: available to Polymath.`);
            }
            emojis[role.id] = emoji;
            seenRoleIds.add(role.id);
            roles.push(role);
        }
    }
    
    if (roleValidationErrors.length > 0) {
        const errorMsg = `The following roles cannot be added:\n${roleValidationErrors.join('\n')}`;
        
        if (roles.length === 0) {
            throw createError(
                'No valid roles provided',
                ErrorTypes.VALIDATION,
                errorMsg,
                { errors: roleValidationErrors }
            );
        }
        
        await interaction.followUp({
            embeds: [warningEmbed('Role Validation Warning', errorMsg)],
            flags: MessageFlags.Ephemeral
        });
    }

    if (roles.length < 1) {
        throw createError(
            'No roles provided',
            ErrorTypes.VALIDATION,
            'You must provide at least one valid role.',
            {}
        );
    }

    const roleIds = roles.map(role => role.id);
    const message = await channel.send(panelPayload({ roles: roleIds, emojis, color }, interaction.guild, title, description));
    try {
        await createReactionRoleMessage(
            interaction.client,
            interaction.guildId,
            channel.id,
            message.id,
            roleIds,
            emojis,
            color,
            { title, description }
        );
    } catch (saveError) {
        // The panel is already posted but its data failed to persist, so the dropdown
        // would not work. Remove the orphaned message before surfacing the error.
        await message.delete().catch(() => {});
        throw saveError;
    }

    logger.info(`Reaction role message created: ${message.id} with ${roles.length} roles by ${interaction.user.tag}`);

    try {
        await logEvent({
            client: interaction.client,
            guildId: interaction.guildId,
            eventType: EVENT_TYPES.REACTION_ROLE_CREATE,
            data: {
                description: `Reaction role panel created by ${interaction.user.tag}`,
                userId: interaction.user.id,
                channelId: channel.id,
                fields: [
                    {
                        name: 'Title',
                        value: title,
                        inline: false
                    },
                    {
                        name: 'Channel',
                        value: channel.toString(),
                        inline: true
                    },
                    {
                        name: 'Roles',
                        value: `${roles.length} roles`,
                        inline: true
                    },
                    {
                        name: 'Role List',
                        value: roles.map(r => r.toString()).join(','),
                        inline: false
                    },
                    {
                        name: 'Message Link',
                        value: message.url,
                        inline: false
                    }
                ]
            }
        });
    } catch (logError) {
        logger.warn('Failed to log reaction role creation:', logError);
    }

    await InteractionHelper.safeEditReply(interaction, {
        embeds: [successEmbed('Success', `✅ Reaction role panel created in ${channel}!\n\n${message.url}`)]
    });
}

async function fetchPanelDiscordMessage(guild, panelData) {
    try {
        const channel = guild.channels.cache.get(panelData.channelId);
        if (!channel) return null;
        return await channel.messages.fetch(panelData.messageId).catch(() => null);
    } catch {
        return null;
    }
}

async function showPanelDashboard(interaction, panelData, discordMsg, guildId, guild, client, panelStatus = null) {
    panelStatus ??= await getReactionRolePanelStatus(client, guild, panelData);
    const payload = buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus);
    await InteractionHelper.safeEditReply(interaction, { ...payload, flags: DASHBOARD_EPHEMERAL });
}

function buildReactionRoleDashboardPayload(panel, message, guildId, guild, status) {
    const title = message?.embeds?.[0]?.title ?? panel.title ?? 'Untitled Panel';
    const missing = status?.exists === false && status.reason === 'panel_deleted';
    const limit = panel.maxSelections ? `Up to ${panel.maxSelections}` : 'Any number';
    const images = [panel.image && 'Large image', panel.thumbnail && 'Thumbnail'].filter(Boolean);
    const embed = new EmbedBuilder()
        .setTitle('Reaction Roles Dashboard')
        .setDescription(title)
        .setColor(panel.color ?? getColor('info'))
        .addFields(
            { name: 'Panel Status', value: status?.exists && panel.paused
                ? (message?.url ? `⏸️ Paused · [view panel](${message.url})` : '⏸️ Paused')
                : formatPanelStatusField(status), inline: true },
            { name: 'Channel', value: `<#${panel.channelId}>`, inline: true },
            { name: 'Roles', value: `${panel.roles.length} / 25`, inline: true },
            { name: 'Selection', value: limit, inline: true },
            { name: 'Panel Color', value: formatHexColor(panel.color) || 'Inherited', inline: true },
            { name: 'Images', value: images.join(' · ') || 'None', inline: true },
            ...roleListFields(panel, guild),
        )
        .setFooter({ text: 'Changes update the public post immediately · Dashboard closes after 10 minutes' });

    const button = (action, label, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder()
        .setCustomId(`rr_${action}_${guildId}`).setLabel(label).setEmoji(emoji).setStyle(style);
    const buttons = missing ? [button('repost', 'Repost Panel', '📌', ButtonStyle.Primary)] : [
        button('edit_text', 'Edit Text & Color', '✏️', ButtonStyle.Primary),
        button('images', 'Set Images', '🖼️'),
        button('menu', 'Menu Settings', '⚙️'),
        panel.paused ? button('resume', 'Resume', '▶️', ButtonStyle.Success) : button('pause', 'Pause', '⏸️'),
    ];
    buttons.push(button('delete', 'Delete Panel', '🗑️', ButtonStyle.Danger));
    const components = [new ActionRowBuilder().addComponents(buttons)];
    if (missing) return { embeds: [embed], components };

    const roles = panel.roles.map((id, index) => ({
        label: guild.roles.cache.get(id)?.name || `Deleted role ${id}`,
        description: `#${index + 1} · ${panel.roleLabels?.[id] || 'Edit emoji, label, description and position'}`.slice(0, 100),
        emoji: panelEmoji(panel, guild, id),
        value: id,
    }));
    if (roles.length) {
        components.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
            .setCustomId(`rr_role_${guildId}`)
            .setPlaceholder('Edit a role’s emoji, label, description or position')
            .addOptions(roles)));
    }
    const actions = new StringSelectMenuBuilder()
        .setCustomId(`rr_opts_${guildId}`)
        .setPlaceholder('Add or remove a role')
        .addOptions({ label: 'Add role', value: 'add_role', emoji: '➕', description: 'Pair a Discord role with an emoji' });
    if (roles.length) actions.addOptions({ label: 'Remove role', value: 'remove_role', emoji: '➖' });
    components.push(new ActionRowBuilder().addComponents(actions));
    return { embeds: [embed], components };
}

async function migrateReactionRoleMessageId(client, guildId, panelData, newMessageId) {
    if (!newMessageId || panelData.messageId === newMessageId) return;
    const oldKey = getReactionRoleKey(guildId, panelData.messageId);
    const saved = await client.db.set(getReactionRoleKey(guildId, newMessageId), { ...panelData, messageId: newMessageId });
    if (!saved) throw createError('Panel save failed', ErrorTypes.DATABASE, 'Could not save the reposted panel. Try again.');
    panelData.messageId = newMessageId;
    await client.db.delete(oldKey).catch(() => {});
}

async function repostReactionRolePanel(guild, panelData, client, guildId, fallbackEmbed = null) {
    const channel = await guild.channels.fetch(panelData.channelId).catch(() => null);
    if (!channel) {
        throw createError(
            'Panel channel missing',
            ErrorTypes.CONFIGURATION,
            'The configured panel channel no longer exists.',
        );
    }

    const roleObjects = panelData.roles.map(id => guild.roles.cache.get(id)).filter(Boolean);
    if (roleObjects.length === 0) {
        throw createError(
            'No valid roles',
            ErrorTypes.VALIDATION,
            'This panel has no valid roles left to repost.',
        );
    }

    const title = panelData.title || fallbackEmbed?.title || 'Reaction Roles';
    const description = panelData.description || fallbackEmbed?.description || 'Select your roles using the menu below.';

    const next = { ...panelData, title, description };
    // Files attached to a deleted post cannot be recovered from its replacement.
    const lostUploads = ['image', 'thumbnail'].filter(key => next[key]?.startsWith('attachment://'));
    for (const key of lostUploads) next[key] = null;
    const sent = await channel.send(panelPayload(next, guild, title, description));
    try {
        await migrateReactionRoleMessageId(client, guildId, next, sent.id);
        Object.assign(panelData, next);
    } catch (error) {
        await sent.delete().catch(() => {});
        throw error;
    }
    return { sent, lostUploads };
}

async function handleDashboard(interaction, selectedPanelId) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: DASHBOARD_EPHEMERAL });
    if (!deferSuccess) return;

    const client = interaction.client;
    const guildId = interaction.guild.id;
    const guild = interaction.guild;

    const panels = await getAllReactionRoleMessages(client, guildId);
    if (!panels?.length) {
        throw createError(
            'No panels',
            ErrorTypes.CONFIGURATION,
            'No reaction role panels found. Use `/reactroles setup` first.',
        );
    }

    let panelData = selectedPanelId ? panels.find(p => p.messageId === selectedPanelId) : null;
    if (!panelData) {
        if (!selectedPanelId && panels.length === 1) {
            panelData = panels[0];
        } else {
            throw createError(
                'Panel required',
                ErrorTypes.VALIDATION,
                'Multiple panels exist. Choose one using the **panel** option.',
            );
        }
    }

    const panelStatus = await getReactionRolePanelStatus(client, guild, panelData);

    const discordMsg = panelStatus.message || (await fetchPanelDiscordMessage(guild, panelData));
    // Earlier panels only stored their text in Discord.
    panelData = { ...panelData,
        title: panelData.title ?? discordMsg?.embeds?.[0]?.title,
        description: panelData.description ?? discordMsg?.embeds?.[0]?.description,
    };
    const payload = buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus);

    await startDashboardSession({
        interaction,
        ...payload,
        flags: DASHBOARD_EPHEMERAL,
        selectMenuId: [`rr_opts_${guildId}`, `rr_role_${guildId}`],
        buttonMatcher: ['edit_text', 'images', 'menu', 'pause', 'resume', 'delete', 'repost']
            .map(action => `rr_${action}_${guildId}`),
        onSelect: async (selectInteraction) => {
            requireAdmin(selectInteraction);
            const action = selectInteraction.customId === `rr_role_${guildId}` ? 'role' : selectInteraction.values[0];
            await editPanel(selectInteraction, interaction, panelData, action);
        },
        onButton: async (btnInteraction) => {
            requireAdmin(btnInteraction);
            if (btnInteraction.customId === `rr_repost_${guildId}`) {
                await btnInteraction.deferUpdate();
                const fallbackEmbed = discordMsg?.embeds?.[0];
                const { sent: newMsg, lostUploads } = await repostReactionRolePanel(
                    guild,
                    panelData,
                    client,
                    guildId,
                    fallbackEmbed,
                );
                await btnInteraction.followUp({
                    embeds: [successEmbed('Panel Reposted', `Reaction role panel restored in ${newMsg.channel}.` +
                        (lostUploads.length ? ' Use **Set Images** to upload the deleted files again.' : ''))],
                    flags: MessageFlags.Ephemeral,
                });
                await showPanelDashboard(
                    interaction,
                    panelData,
                    newMsg,
                    guildId,
                    guild,
                    client,
                    { exists: true, message: newMsg },
                );
                return;
            }

            if (btnInteraction.customId === `rr_delete_${guildId}`) {
                return handleDeletePanel(btnInteraction, interaction, panelData, panels, guildId, guild, client);
            }
            const action = btnInteraction.customId.slice(3, -(guildId.length + 1));
            await editPanel(btnInteraction, interaction, panelData, action);
        },
    });
}

// Caller holds the panel lock. Restore the previous settings if Discord rejects the edit.
async function savePanelEdit(db, key, current, next, message, payload) {
    if (!await db.set(key, next)) return null;
    try {
        return await message.edit(payload);
    } catch (error) {
        await db.set(key, current);
        throw error;
    }
}

function textRow(id, label, value, max, required = false, style = TextInputStyle.Short) {
    const input = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style)
        .setRequired(required).setMaxLength(max);
    if (value) input.setValue(value);
    return new ActionRowBuilder().addComponents(input);
}

function editModal(action, id, panel, guild, roleId) {
    switch (action) {
        case 'edit_text':
            return new ModalBuilder().setCustomId(id).setTitle('Edit Text & Color').addComponents(
                textRow('panel_title', 'Title', panel.title, 256, true),
                textRow('panel_description', 'Description', panel.description, 2048, true, TextInputStyle.Paragraph),
                textRow('panel_color', 'Hex color (blank inherits the theme)', formatHexColor(panel.color), 7),
                textRow('panel_heading', 'Role list heading (blank for default)', panel.heading, 80),
                textRow('panel_footer', 'Footer (blank for selection instructions)', panel.footer, 400),
            );
        case 'menu':
            return new ModalBuilder().setCustomId(id).setTitle('Menu Settings').addComponents(
                textRow('placeholder', 'Dropdown prompt (blank for default)', panel.placeholder, 150),
                textRow('limit', 'Max roles per member (1–25, blank for all)', panel.maxSelections?.toString(), 2),
            );
        case 'images':
            return panelImagesModal(id, panel);
        case 'role':
            return roleOptionsModal(id, panel, guild, roleId);
        case 'add_role':
        case 'remove_role':
            return roleEditorModal(id, panel, guild, action === 'remove_role');
    }
}

async function readPanelEdit(action, submitted, current, message, selectedId) {
    const { fields, guild, client } = submitted;
    if (action === 'images') return preparePanelImages(submitted, current, message);
    if (action === 'pause' || action === 'resume') return { changes: { paused: action === 'pause' } };

    const text = key => fields.getTextInputValue(key)?.trim() || '';
    if (action === 'edit_text') {
        const title = text('panel_title');
        const description = text('panel_description');
        const color = parseHexColor(text('panel_color'));
        if (text('panel_color') && color === null) return { error: COLOR_HINT };
        if (!title || !description) return { error: 'Enter a title and description.' };
        return { changes: { title, description, color, heading: text('panel_heading'), footer: text('panel_footer') } };
    }
    if (action === 'menu') {
        const limit = text('limit');
        if (limit && (!/^[1-9]\d?$/.test(limit) || Number(limit) > 25)) {
            return { error: 'Enter a whole number from 1 to 25 or leave the limit blank for all roles.' };
        }
        return { changes: { placeholder: text('placeholder'), maxSelections: limit ? Number(limit) : null } };
    }
    if (action === 'remove_role') {
        const [id] = fields.getStringSelectValues('role_id');
        if (!current.roles.includes(id)) return { error: 'That role is no longer on this panel.' };
        const changes = { roles: current.roles.filter(roleId => roleId !== id) };
        if (!changes.roles.some(roleId => guild.roles.cache.has(roleId))) {
            return { error: 'Add another active role first or choose Delete Panel.' };
        }
        for (const key of ['emojis', 'roleLabels', 'roleDescriptions']) {
            changes[key] = { ...current[key] };
            delete changes[key][id];
        }
        return { changes, confirmation: 'Role removed from the panel.' };
    }

    const roleId = action === 'role' ? selectedId : fields.getSelectedRoles('role_id')?.first()?.id;
    const role = guild.roles.cache.get(roleId);
    const restriction = await managedRoleRestriction(client, guild, role, { actor: submitted.member, selfService: true });
    if (restriction) return { error: restriction };
    if (action === 'role') return readRoleOptions(fields, current, guild, roleId);

    const emoji = resolveRoleEmoji(text('emoji'), guild);
    if (!emoji) return { error: 'Use one emoji or a :server_emoji: available to Polymath.' };
    const roles = [...current.roles];
    if (!roles.includes(roleId)) {
        if (roles.length >= 25) return { error: 'Remove a role first. This panel has 25 roles.' };
        roles.push(roleId);
    }
    return { changes: { roles, emojis: { ...current.emojis, [roleId]: emoji } },
        confirmation: `${emoji} <@&${roleId}> saved.` };
}

async function editPanel(component, root, panel, action) {
    const { guild, guildId, client } = root;
    const messageId = panel.messageId;
    const roleId = component.values?.[0];
    const id = `rr_${action}_${component.id}`;
    let submitted = component;
    if (action !== 'pause' && action !== 'resume') {
        if (action === 'role' && !panel.roles.includes(roleId)) {
            return component.reply({ content: 'This role is no longer listed. Reopen the dashboard.', flags: DASHBOARD_EPHEMERAL });
        }
        const modal = editModal(action, id, panel, guild, roleId);
        if (!modal) return;
        await component.showModal(modal);
        submitted = await component.awaitModalSubmit({
            filter: i => i.customId === id && i.user.id === component.user.id,
            time: 180_000,
        }).catch(() => null);
        if (!submitted) return;
    }

    await submitted.deferReply({ flags: DASHBOARD_EPHEMERAL });
    const key = getReactionRoleKey(guildId, messageId);
    try {
        const result = await Mutex.runExclusive(key, async () => {
            requireAdmin(submitted);
            const current = await getReactionRoleMessage(client, guildId, messageId);
            if (!current || current.messageId !== messageId || current.channelId !== panel.channelId) {
                return { error: 'This panel has changed. Please reopen the dashboard.' };
            }
            const message = await fetchPanelDiscordMessage(guild, current);
            const embed = message?.embeds?.[0];
            if (!embed) return { error: 'Could not read the panel. Check the channel or repost it.' };
            const update = await readPanelEdit(action, submitted, current, message, roleId);
            if (update.error) return update;
            const next = { ...current, title: current.title ?? embed.title,
                description: current.description ?? embed.description, ...update.changes };
            if (!next.roles.some(id => guild.roles.cache.has(id))) return { error: 'Add an active role first.' };

            const payload = panelPayload(next, guild, next.title, next.description, message, update.files);
            if (update.files) Object.assign(payload, { files: update.files, attachments: update.attachments });
            requireAdmin(submitted);
            const edited = await savePanelEdit(client.db, key, current, next, message, payload);
            if (!edited) return { error: 'Could not save the panel. Please try again.' };
            Object.assign(panel, next);
            return { edited, confirmation: update.confirmation };
        });
        if (result.error) return submitted.editReply(result.error);
        const confirmation = {
            pause: 'Role selection paused. Current members keep their roles.',
            resume: 'Role selection resumed.',
            menu: 'Menu settings saved. Limits apply the next time a member makes a selection.',
            images: 'Panel images updated.',
            role: 'Role options updated on the panel.',
            edit_text: 'Panel text and color updated.',
        };
        await submitted.editReply({ content: result.confirmation || confirmation[action], allowedMentions: { parse: [] } });
        await showPanelDashboard(root, panel, result.edited, guildId, guild, client, { exists: true, message: result.edited });
    } catch (error) {
        logger.warn('Could not update reaction role panel', { code: error.code, messageId });
        await submitted.editReply(error.userMessage || 'Could not update this panel. Check the channel permissions and try again.');
    }
}

async function handleDeletePanel(btnInteraction, rootInteraction, panelData, panels, guildId, guild, client) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const discordMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;
    const title = discordMsg?.embeds?.[0]?.title ?? 'this panel';

    const deleteModal = new ModalBuilder()
        .setCustomId(`rr_delete_confirm_${btnInteraction.id}`)
        .setTitle('Delete Reaction Role Panel');

    const deleteWarningText = new TextDisplayBuilder()
        .setContent(`⚠️ You are about to permanently delete the panel **${title}**. This will remove the Discord message and all associated reaction role assignments.`);

    const deleteCheckbox = new CheckboxBuilder()
        .setCustomId('delete_confirmation')
        .setDefault(false);

    const deleteCheckboxLabel = new LabelBuilder()
        .setLabel('I confirm — this cannot be undone')
        .setCheckboxComponent(deleteCheckbox);

    deleteModal
        .addTextDisplayComponents(deleteWarningText)
        .addLabelComponents(deleteCheckboxLabel);

    await btnInteraction.showModal(deleteModal);

    const submitted = await btnInteraction
        .awaitModalSubmit({
            filter: i => i.customId === `rr_delete_confirm_${btnInteraction.id}` && i.user.id === btnInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) {
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        return;
    }

    requireAdmin(submitted);
    const confirmed = submitted.fields.getCheckbox('delete_confirmation');

    if (!confirmed) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'You must tick the confirmation checkbox to delete the panel.' });
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        return;
    }

    await submitted.deferUpdate();

    if (discordMsg) {
        await discordMsg.delete().catch(() => {});
    }
    await deleteReactionRoleMessage(client, guildId, panelData.messageId);

    try {
        await logEvent({
            client,
            guildId,
            eventType: EVENT_TYPES.REACTION_ROLE_DELETE,
            data: {
                description: `Reaction role panel deleted by ${submitted.user.tag}`,
                userId: submitted.user.id,
                channelId: panelData.channelId,
                fields: [
                    { name: 'Panel', value: title, inline: true },
                    { name: 'Channel', value: channel ? channel.toString() : 'Unknown', inline: true },
                ],
            },
        });
    } catch (logErr) {
        logger.warn('Failed to log reaction role deletion:', logErr);
    }

    await submitted.followUp({
        embeds: [successEmbed('Panel Deleted', `**${title}** has been deleted.`)],
        flags: MessageFlags.Ephemeral,
    });

    const panelIndex = panels.findIndex(p => p.messageId === panelData.messageId);
    if (panelIndex > -1) {
        panels.splice(panelIndex, 1);
    }

    if (panels.length === 0) {
        await InteractionHelper.safeEditReply(rootInteraction, {
            embeds: [
                new EmbedBuilder()
                    .setTitle('Reaction Roles Dashboard')
                    .setDescription('No panels remain. Use `/reactroles setup` to create one.')
                    .setColor(getColor('info')),
            ],
            components: [],
            flags: DASHBOARD_EPHEMERAL,
        });
    } else {
        await InteractionHelper.safeEditReply(rootInteraction, {
            embeds: [
                new EmbedBuilder()
                    .setTitle('Reaction Roles Dashboard')
                    .setDescription('Panel deleted. Run `/reactroles dashboard` to manage another panel.')
                    .setColor(getColor('success')),
            ],
            components: [],
            flags: DASHBOARD_EPHEMERAL,
        });
    }
}
