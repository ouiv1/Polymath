import { getColor } from '../../config/bot.js';
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, ActionRowBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle, MessageFlags, EmbedBuilder, LabelBuilder, CheckboxBuilder, TextDisplayBuilder } from 'discord.js';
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
import { panelPayload, resolveRoleEmoji, roleListFields, roleEditorModal } from '../../services/reactionRolePanel.js';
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

                const cachedTitle = channel.messages?.cache?.get(panel.messageId)?.embeds?.[0]?.title;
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
            color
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

function buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus = null) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const title = discordMsg?.embeds?.[0]?.title ?? 'Untitled Panel';
    const showRepost = panelStatus?.exists === false && panelStatus?.reason === 'panel_deleted';

    const embed = new EmbedBuilder()
        .setTitle('Reaction Roles Dashboard')
        .setDescription(
            `**Title:** ${title}\n\nSelect an option below to modify a setting.${discordMsg ? `\n[Click Here to View Panel](${discordMsg.url})` : ''}`,
        )
        .setColor(getColor('info'))
        .addFields(
            { name: 'Panel Status', value: formatPanelStatusField(panelStatus), inline: false },
            { name: 'Channel', value: channel ? `<#${channel.id}>` : '`Not found`', inline: true },
            { name: 'Roles', value: `\`${panelData.roles.length} / 25\``, inline: true },
            { name: 'Panel Color', value: formatHexColor(panelData.color) || 'Inherited', inline: true },
            ...roleListFields(panelData, guild),
        )
        .setFooter({ text: 'Dashboard closes after 10 minutes of inactivity' })
        .setTimestamp();

    const buttons = [];

    if (showRepost) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`rr_repost_${guildId}`)
                .setLabel('Repost Panel')
                .setStyle(ButtonStyle.Primary)
                .setEmoji('📌'),
        );
    }

    buttons.push(
        new ButtonBuilder()
            .setCustomId(`rr_edit_text_${guildId}`)
            .setLabel('Edit Text & Color')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('✏️'),
        new ButtonBuilder()
            .setCustomId(`rr_delete_${guildId}`)
            .setLabel('Delete Panel')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('🗑️'),
    );

    const optionsSelect = new StringSelectMenuBuilder()
        .setCustomId(`rr_opts_${guildId}`)
        .setPlaceholder('Select an action...')
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel('Add or edit role')
                .setDescription('Pair a role with an emoji or edit an existing pair')
                .setValue('add_role')
                .setEmoji('➕'),
            ...(panelData.roles.length > 0
                ? [
                      new StringSelectMenuOptionBuilder()
                          .setLabel('Remove Role')
                          .setDescription('Remove a role from this panel')
                          .setValue('remove_role')
                          .setEmoji('➖'),
                  ]
                : []),
        );

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(buttons),
            new ActionRowBuilder().addComponents(optionsSelect),
        ],
    };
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

    const title = fallbackEmbed?.title || 'Reaction Roles';
    const description = fallbackEmbed?.description || 'Select your roles using the menu below.';

    const sent = await channel.send(panelPayload(panelData, guild, title, description));
    try {
        await migrateReactionRoleMessageId(client, guildId, panelData, sent.id);
    } catch (error) {
        await sent.delete().catch(() => {});
        throw error;
    }
    return sent;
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
    const payload = buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus);

    await startDashboardSession({
        interaction,
        ...payload,
        flags: DASHBOARD_EPHEMERAL,
        selectMenuId: `rr_opts_${guildId}`,
        buttonMatcher: (customId) =>
            customId === `rr_edit_text_${guildId}` ||
            customId === `rr_delete_${guildId}` ||
            customId === `rr_repost_${guildId}`,
        onSelect: async (selectInteraction) => {
            requireAdmin(selectInteraction);
            await handleRoleEditor(selectInteraction, interaction, panelData);
        },
        onButton: async (btnInteraction) => {
            requireAdmin(btnInteraction);
            if (btnInteraction.customId === `rr_repost_${guildId}`) {
                await btnInteraction.deferUpdate();
                const fallbackEmbed = discordMsg?.embeds?.[0];
                const newMsg = await repostReactionRolePanel(
                    guild,
                    panelData,
                    client,
                    guildId,
                    fallbackEmbed,
                );
                await btnInteraction.followUp({
                    embeds: [successEmbed('Panel Reposted', `Reaction role panel restored in ${newMsg.channel}.`)],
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

            if (btnInteraction.customId === `rr_edit_text_${guildId}`) {
                await handleEditText(btnInteraction, interaction, panelData, guildId, guild, client);
                return;
            }

            if (btnInteraction.customId === `rr_delete_${guildId}`) {
                await handleDeletePanel(btnInteraction, interaction, panelData, panels, guildId, guild, client);
            }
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

async function handleEditText(buttonInteraction, rootInteraction, panelData, guildId, guild, client) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const discordMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;

    const currentTitle = discordMsg?.embeds?.[0]?.title ?? '';
    const currentDesc = discordMsg?.embeds?.[0]?.description ?? '';

    const modal = new ModalBuilder()
        .setCustomId(`rr_edit_text_${buttonInteraction.id}`)
        .setTitle('Edit Text & Color')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_title')
                    .setLabel('Title')
                    .setStyle(TextInputStyle.Short)
                    .setValue(currentTitle)
                    .setMaxLength(256)
                    .setMinLength(1)
                    .setRequired(true),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_description')
                    .setLabel('Description')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(currentDesc)
                    .setMaxLength(2048)
                    .setMinLength(1)
                    .setRequired(true),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_color')
                    .setLabel('Hex color (leave blank to inherit)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('#980C30')
                    .setValue(formatHexColor(panelData.color))
                    .setMaxLength(7)
                    .setRequired(false),
            ),
        );

    try {
        await buttonInteraction.showModal(modal);
    } catch (error) {
        logger.error('Error showing edit text modal:', error);
        await replyUserError(buttonInteraction, {
            type: ErrorTypes.UNKNOWN,
            message: 'Failed to show the edit panel text modal. Please try again.',
        }).catch(() => {});
        return;
    }

    const submitted = await buttonInteraction
        .awaitModalSubmit({
            filter: i => i.customId === `rr_edit_text_${buttonInteraction.id}` && i.user.id === buttonInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newTitle = submitted.fields.getTextInputValue('panel_title').trim();
    const newDescription = submitted.fields.getTextInputValue('panel_description').trim();
    const input = submitted.fields.getTextInputValue('panel_color').trim();
    const color = input ? parseHexColor(input) : null;

    requireAdmin(submitted);
    if (input && color === null) return submitted.reply({ content: COLOR_HINT, flags: DASHBOARD_EPHEMERAL });
    if (!discordMsg || !newTitle || !newDescription) {
        return submitted.reply({ content: 'An active panel, title and description are required.', flags: DASHBOARD_EPHEMERAL });
    }
    await submitted.deferReply({ flags: DASHBOARD_EPHEMERAL });
    const key = getReactionRoleKey(guildId, panelData.messageId);
    const refreshedMsg = await Mutex.runExclusive(key, async () => {
        const current = await getReactionRoleMessage(client, guildId, panelData.messageId);
        if (!current) return null;
        const next = { ...current, color };
        const payload = panelPayload(next, guild, newTitle, newDescription);
        const edited = await savePanelEdit(client.db, key, current, next, discordMsg, payload);
        if (edited) Object.assign(panelData, next);
        return edited;
    }).catch(error => logger.warn('Could not edit role panel', error));
    if (!refreshedMsg?.id) return submitted.editReply('Could not update that panel. Please reopen the dashboard.');
    await submitted.editReply({
        embeds: [successEmbed('Panel Updated', 'The panel text and color have been updated.')],
    });
    await showPanelDashboard(rootInteraction, panelData, refreshedMsg, guildId, guild, client);
}

async function handleRoleEditor(select, root, panelData) {
    const { guild, guildId, client } = select;
    const remove = select.values[0] === 'remove_role';
    const customId = `rr_pair_${select.id}`;
    await select.showModal(roleEditorModal(customId, panelData, guild, remove));
    const submitted = await select.awaitModalSubmit({
        filter: i => i.customId === customId && i.user.id === select.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;

    await submitted.deferReply({ flags: MessageFlags.Ephemeral });
    const key = getReactionRoleKey(guildId, panelData.messageId);
    try {
        requireAdmin(submitted);
        await Mutex.runExclusive(key, async () => {
            const current = await getReactionRoleMessage(client, guildId, panelData.messageId);
            if (!current) return submitted.editReply('That panel no longer exists.');
            const next = { ...current, roles: [...current.roles], emojis: { ...current.emojis } };
            let roleId;
            if (remove) {
                [roleId] = submitted.fields.getStringSelectValues('role_id');
                if (!current.roles.includes(roleId)) return submitted.editReply('That role is no longer on this panel.');
                if (current.roles.length === 1) return submitted.editReply('Add another role first or choose Delete Panel.');
                next.roles = current.roles.filter(id => id !== roleId);
                delete next.emojis[roleId];
            } else {
                roleId = submitted.fields.getSelectedRoles('role_id')?.first()?.id;
                const role = guild.roles.cache.get(roleId);
                const restriction = await managedRoleRestriction(client, guild, role, { actor: submitted.member, selfService: true });
                if (restriction) return submitted.editReply(restriction);
                const emoji = resolveRoleEmoji(submitted.fields.getTextInputValue('emoji'), guild);
                if (!emoji) return submitted.editReply('Use one emoji or a :server_emoji: available to Polymath.');
                if (!current.roles.includes(roleId)) {
                    if (current.roles.length >= 25) return submitted.editReply('Remove a role first. This panel has 25 roles.');
                    next.roles.push(roleId);
                }
                next.emojis[roleId] = emoji;
            }

            const message = await fetchPanelDiscordMessage(guild, current);
            const embed = message?.embeds[0];
            if (!embed) return submitted.editReply('I could not read this panel. Check the channel or repost it.');
            if (!next.roles.some(id => guild.roles.cache.has(id))) {
                return submitted.editReply('Add another active role first or choose Delete Panel.');
            }
            const payload = panelPayload(next, guild, embed.title, embed.description);
            const edited = await savePanelEdit(client.db, key, current, next, message, payload);
            if (!edited) return submitted.editReply('Unable to save the panel. Please try again.');
            Object.assign(panelData, next);
            const result = remove ? 'Role removed from the panel.' : `${next.emojis[roleId]} <@&${roleId}> saved.`;
            await submitted.editReply({ content: result, allowedMentions: { parse: [] } });
            await showPanelDashboard(root, panelData, edited, guildId, guild, client, { exists: true, message: edited });
        });
    } catch (error) {
        logger.warn('Could not update reaction role panel', error);
        await submitted.editReply(error.userMessage || 'Could not update the panel. Check channel permissions and reopen the dashboard.');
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
