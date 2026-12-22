import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    ChannelSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    ComponentType,
    ChannelType,
    EmbedBuilder,
    LabelBuilder,
    RadioGroupBuilder,
} from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { Mutex } from '../../utils/mutex.js';
import { successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import { getColor } from '../../config/bot.js';
import { formatHexColor, parseHexColor, preserveEmbedColor, resolveEmbedColor } from '../../services/embedColors.js';
import { applyImages, downloadImage, imageModal, readImages } from './modules/embedImages.js';
import { editSignupPost, postVideoSignup, readSignupForEdit, signupPanel } from '../../services/videoSignups.js';
import { readSignups, signupModal, signupSummary } from './modules/videoSignupSettings.js';
import { editAttachments, embedDraft, embedRevision, fetchEditableEmbed } from './modules/existingEmbed.js';

const MAX_FIELDS = 25;
const IDLE_TIMEOUT = 900_000; 

const COLOR_PRESETS = [
    { label: 'Primary (Blue)',        value: '#336699' },
    { label: 'Success (Green)',       value: '#57F287' },
    { label: 'Error (Red)',           value: '#ED4245' },
    { label: 'Warning (Yellow)',      value: '#FEE75C' },
    { label: 'Info (Bright Blue)',    value: '#3498DB' },
    { label: 'Blurple (Discord)',     value: '#5865F2' },
    { label: 'Fuchsia',              value: '#EB459E' },
    { label: 'Gold',                  value: '#F1C40F' },
    { label: 'White',                 value: '#FFFFFF' },
    { label: 'Dark',                  value: '#202225' },
    { label: 'Custom Hex...',         value: '__custom__' },
];

function isValidUrl(str) {
    try {
        const url = new URL(str);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
        return false;
    }
}

function defaultColor(interaction) {
    const color = resolveEmbedColor(interaction.client, interaction.guildId, 'embedbuilder') ?? getColor('primary');
    return formatHexColor(color);
}

function hasBody(state) {
    return state.description || state.fields.length || state.author?.name || state.footer?.text || state.image || state.thumbnail;
}

function displayTitle(state) {
    // Adding controls should preserve an existing untitled embed.
    if (state.title || !state.signup || (state.target && hasBody(state))) return state.title;
    return 'Video Signups';
}

function hasContent(state) {
    return state.title || state.signup || hasBody(state);
}

function buildPreviewEmbed(state, uploads) {
    const embed = new EmbedBuilder();

    const title = displayTitle(state);
    if (title) embed.setTitle(title.substring(0, 256));
    if (state.description) embed.setDescription(state.description.substring(0, 4096));

    if (state.url && state.title) embed.setURL(state.url);
    if (state.color) embed.setColor(state.color);

    if (state.author?.name) {
        const obj = { name: state.author.name.substring(0, 256) };
        if (state.author.iconUrl && isValidUrl(state.author.iconUrl)) obj.iconURL = state.author.iconUrl;
        if (state.author.url   && isValidUrl(state.author.url))      obj.url     = state.author.url;
        embed.setAuthor(obj);
    }

    if (state.footer?.text) {
        const obj = { text: state.footer.text.substring(0, 2048) };
        if (state.footer.iconUrl && isValidUrl(state.footer.iconUrl)) obj.iconURL = state.footer.iconUrl;
        embed.setFooter(obj);
    }

    applyImages(embed, state, uploads);
    if (state.timestamp) embed.setTimestamp(state.timestamp === true ? Date.now() : new Date(state.timestamp));

    if (state.fields.length > 0) embed.addFields(state.fields.slice(0, 25));

    if (!hasContent(state)) {
        embed.setDescription('*(Empty — use the menu below to add content)*');
    }

    // Keep the chosen color identical in previews, exported JSON and the posted message.
    return preserveEmbedColor(embed);
}

function buildDashboardEmbed(state) {
    const trunc = (str, n) =>
        str.length > n ? str.substring(0, n) + '…' : str;

    const lines = [
        '**Title** › `' + trunc(displayTitle(state) || 'Not set', 40) + '`',
        `**Description** › ${state.description ?`${state.description.length} character(s)`: '`Not set`'}`,
        `**Color** › ${state.color ?`\`${state.color}\`` : '`Default`'}`,
        `**Author** › ${state.author?.name ?`\`${trunc(state.author.name, 30)}\`` : '`Not set`'}`,
        `**Footer** › ${state.footer?.text ?`\`${trunc(state.footer.text, 30)}\`` : '`Not set`'}`,
        `**Thumbnail** › ${state.thumbnail ? '✅ Set' : '`Not set`'}`,
        `**Image** › ${state.image ? '✅ Set' : '`Not set`'}`,
        `**Timestamp** › ${state.timestamp ? '✅ Enabled' : '`Disabled`'}`,
        `**Fields** › ${state.fields.length} / ${MAX_FIELDS}`,
        `**Video Signups** › ${signupSummary(state.signup)}`,
        state.signup ? 'The greyed-out buttons show what members will see on the post.'
            : 'Choose **🎬 Add Join Button** to let members sign up.',
    ];
    if (state.target) lines.unshift(`Editing [the original post](${state.target.link}) in <#${state.target.channelId}>.`);

    return new EmbedBuilder()
        .setTitle(state.target ? 'Edit Existing Embed' : 'Embed Builder — Control Panel')
        .setDescription(lines.join('\n'))
        .setColor(getColor('info'))
        .setFooter({ text: 'Set Images supports drag and drop · Builder closes after 15 minutes' });
}

function buildMainMenu(state) {
    const actions = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('eb_main_toggle_join')
            .setLabel(state.signup ? 'Remove Join Button' : 'Add Join Button')
            .setStyle(state.signup ? ButtonStyle.Secondary : ButtonStyle.Primary)
            .setEmoji('🎬'),
        new ButtonBuilder()
            .setCustomId('eb_main_video_signups')
            .setLabel('Video Signups')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('⚙️'),
    );
    if (!state.target) actions.addComponents(new ButtonBuilder()
        .setCustomId('eb_main_edit_existing')
        .setLabel('Edit Existing')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('📝'));
    actions.addComponents(new ButtonBuilder()
        .setCustomId(state.target ? 'eb_main_save_changes' : 'eb_main_post_embed')
        .setLabel(state.target ? 'Save Changes' : 'Post Embed')
        .setStyle(ButtonStyle.Success)
        .setEmoji(state.target ? '💾' : '📤'));

    const primaryRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('eb_main_edit_content')
            .setLabel('Edit Content')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('✏️'),
        new ButtonBuilder()
            .setCustomId('eb_main_set_color')
            .setLabel('Set Color')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('🎨'),
        new ButtonBuilder()
            .setCustomId('eb_main_set_images')
            .setLabel('Set Images')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('🖼️'),
        new ButtonBuilder()
            .setCustomId('eb_main_author')
            .setLabel('Author')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId('eb_main_footer')
            .setLabel('Footer')
            .setStyle(ButtonStyle.Secondary),
    );

    const secondaryRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('eb_main_add_field')
            .setLabel(`Add Field (${state.fields.length}/${MAX_FIELDS})`)
            .setStyle(ButtonStyle.Primary)
            .setEmoji('➕'),
        new ButtonBuilder()
            .setCustomId('eb_main_edit_field')
            .setLabel('Edit Field')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('📝')
            .setDisabled(state.fields.length === 0),
        new ButtonBuilder()
            .setCustomId('eb_main_remove_field')
            .setLabel('Remove Field')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('➖')
            .setDisabled(state.fields.length === 0),
        new ButtonBuilder()
            .setCustomId('eb_main_toggle_timestamp')
            .setLabel(state.timestamp ? 'Disable Timestamp' : 'Enable Timestamp')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('🕐'),
    );

    const tertiaryRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('eb_main_reorder_fields')
            .setLabel('Reorder Fields')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('↕️')
            .setDisabled(state.fields.length < 2),
        new ButtonBuilder()
            .setCustomId('eb_main_json_export')
            .setLabel('JSON / Raw Data')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('📋'),
        new ButtonBuilder()
            .setCustomId('eb_main_reset_all')
            .setLabel('Reset Everything')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('🗑️'),
    );

    const rows = [actions, primaryRow, secondaryRow, tertiaryRow];
    if (state.signup) {
        const [preview] = signupPanel({ ...state.signup, closed: state.target?.closed ?? false }).components;
        preview.components.forEach((button, i) => button.setCustomId('eb_preview_' + i).setDisabled(true));
        rows.unshift(preview);
    }
    return rows;
}

// Serialize preview changes for this builder so simultaneous image and signup
// submissions render the latest committed draft. Never commit a failed preview.
function refreshDashboard(interaction, state, patch = null, current = () => true) {
    return Mutex.runExclusive(interaction, async () => {
        if (state.closed || !current()) return false;
        const next = patch ? { ...state, ...patch } : state;
        const preview = buildPreviewEmbed(next);
        const dashboard = buildDashboardEmbed(next);
        // Discord counts all embeds in the message towards one text limit.
        const compact = preview.length + dashboard.length > 6000;
        const updated = await InteractionHelper.safeEditReply(interaction, {
            content: compact ? dashboard.data.description : null,
            allowedMentions: { parse: [] },
            embeds: compact ? [preview] : [preview, dashboard],
            components: buildMainMenu(next),
        });
        if (!updated || state.closed || !current()) return false;
        if (patch) Object.assign(state, patch);
        return true;
    });
}

async function handleEditContent(selectInteraction, rootInteraction, state) {
    const modalId = 'eb_content_' + selectInteraction.id;
    const modal = new ModalBuilder()
        .setCustomId(modalId)
        .setTitle('Edit Content')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('eb_title')
                    .setLabel('Title (max 256 characters)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(state.title || '')
                    .setMaxLength(256)
                    .setRequired(false)
                    .setPlaceholder('My Embed Title'),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('eb_description')
                    .setLabel('Description (max 4000 characters)')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(state.description ? state.description.substring(0, 4000) : '')
                    .setMaxLength(4000)
                    .setRequired(false)
                    .setPlaceholder('Write your embed description here...'),
            ),
        );

    const shown = await InteractionHelper.safeShowModal(selectInteraction, modal);
    if (!shown) return;

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === modalId && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    await submitted.deferUpdate().catch(() => {});

    state.title       = submitted.fields.getTextInputValue('eb_title').trim()       || null;
    const description = submitted.fields.getTextInputValue('eb_description');
    if (description !== state.description?.substring(0, 4000)) state.description = description.trim() || null;

    await refreshDashboard(rootInteraction, state);
}

async function handleSetColor(selectInteraction, rootInteraction, state) {
    await selectInteraction.deferUpdate().catch(() => {});

    const colorSelect = new StringSelectMenuBuilder()
        .setCustomId('eb_color_pick')
        .setPlaceholder('Choose a color...')
        .addOptions(
            COLOR_PRESETS.map(c =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(c.label)
                    .setValue(c.value)
                    .setDescription(c.value !== '__custom__' ? c.value : 'Enter your own #RRGGBB value'),
            ),
        );

    const picker = await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Set Color')
                .setDescription(
                    'Select a preset color or choose **Custom Hex** to enter your own `#RRGGBB` value.',
                )
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(colorSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const colorCollector = rootInteraction.channel.createMessageComponentCollector({
        message: picker,
        componentType: ComponentType.StringSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'eb_color_pick',
        time: 60_000,
        max: 1,
    });

    colorCollector.on('collect', async colorInter => {
        try {
        const picked = colorInter.values[0];

        if (picked === '__custom__') {
            const hexModal = new ModalBuilder()
                .setCustomId('eb_custom_hex')
                .setTitle('Custom Color')
                .addComponents(
                    new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('hex_value')
                            .setLabel('Hex Color Code')
                            .setStyle(TextInputStyle.Short)
                            .setPlaceholder('#5865F2')
                            .setMaxLength(7)
                            .setMinLength(6)
                            .setRequired(true),
                    ),
                );

            const shown = await InteractionHelper.safeShowModal(colorInter, hexModal);
            if (!shown) return;

            const hexSubmit = await colorInter
                .awaitModalSubmit({
                    filter: i =>
                        i.customId === 'eb_custom_hex' && i.user.id === colorInter.user.id &&
                        (!picker || i.message?.id === picker.id),
                    time: 60_000,
                })
                .catch(() => null);

            if (!hexSubmit) return;

            const hex = hexSubmit.fields.getTextInputValue('hex_value').trim();
            const color = parseHexColor(hex);
            if (color === null) {
                await replyUserError(hexSubmit, {
                    type: ErrorTypes.USER_INPUT,
                    message: `\`${hex}\` is not a valid hex color. Use the format \`#RRGGBB\` (e.g. \`#5865F2\`).`,
                });
                return;
            }

            state.color = formatHexColor(color);
            await hexSubmit.deferUpdate().catch(() => {});
        } else {
            state.color = picked;
            await colorInter.deferUpdate().catch(() => {});
        }

        await refreshDashboard(rootInteraction, state);
        } catch (error) {
            logger.warn('Embed builder color picker interaction failed:', error.message);
        }
    });
}

async function handleSetAuthor(selectInteraction, rootInteraction, state) {
    const modal = new ModalBuilder()
        .setCustomId('eb_author_' + selectInteraction.id)
        .setTitle('Set Author')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('author_name')
                    .setLabel('Author Name (leave blank to remove)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(state.author?.name || '')
                    .setMaxLength(256)
                    .setRequired(false)
                    .setPlaceholder('Your Name'),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('author_icon')
                    .setLabel('Author Icon URL (optional)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(state.author?.iconUrl || '')
                    .setRequired(false)
                    .setPlaceholder('https://example.com/icon.png'),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('author_url')
                    .setLabel('Author Link URL (optional)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(state.author?.url || '')
                    .setRequired(false)
                    .setPlaceholder('https://example.com'),
            ),
        );

    const shown = await InteractionHelper.safeShowModal(selectInteraction, modal);
    if (!shown) return;

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === modal.data.custom_id && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const name    = submitted.fields.getTextInputValue('author_name').trim();
    const iconUrl = submitted.fields.getTextInputValue('author_icon').trim();
    const url     = submitted.fields.getTextInputValue('author_url').trim();

    if (iconUrl && !isValidUrl(iconUrl)) {
        await replyUserError(submitted, {
            type: ErrorTypes.USER_INPUT,
            message: 'Author icon URL must be a valid `https://` URL.',
        });
        return;
    }
    if (url && !isValidUrl(url)) {
        await replyUserError(submitted, {
            type: ErrorTypes.USER_INPUT,
            message: 'Author link URL must be a valid `https://` URL.',
        });
        return;
    }

    state.author = name ? { name, iconUrl: iconUrl || null, url: url || null } : null;

    await submitted.deferUpdate().catch(() => {});
    await refreshDashboard(rootInteraction, state);
}

async function handleSetFooter(selectInteraction, rootInteraction, state) {
    const modal = new ModalBuilder()
        .setCustomId('eb_footer_' + selectInteraction.id)
        .setTitle('Set Footer')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('footer_text')
                    .setLabel('Footer Text (leave blank to remove)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(state.footer?.text || '')
                    .setMaxLength(2048)
                    .setRequired(false)
                    .setPlaceholder('Built with Polymath'),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('footer_icon')
                    .setLabel('Footer Icon URL (optional)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(state.footer?.iconUrl || '')
                    .setRequired(false)
                    .setPlaceholder('https://example.com/icon.png'),
            ),
        );

    const shown = await InteractionHelper.safeShowModal(selectInteraction, modal);
    if (!shown) return;

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === modal.data.custom_id && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const text    = submitted.fields.getTextInputValue('footer_text').trim();
    const iconUrl = submitted.fields.getTextInputValue('footer_icon').trim();

    if (iconUrl && !isValidUrl(iconUrl)) {
        await replyUserError(submitted, {
            type: ErrorTypes.USER_INPUT,
            message: 'Footer icon URL must be a valid `https://` URL.',
        });
        return;
    }

    state.footer = text ? { text, iconUrl: iconUrl || null } : null;

    await submitted.deferUpdate().catch(() => {});
    await refreshDashboard(rootInteraction, state);
}

async function handleSetImages(button, rootInteraction, state) {
    const id = 'eb_images_' + button.id;
    const shown = await InteractionHelper.safeShowModal(button, imageModal(id, state));
    if (!shown) return;
    const submitted = await button.awaitModalSubmit({
        filter: i => i.customId === id && i.user.id === button.user.id,
        time: 180_000,
    }).catch(() => null);
    if (!submitted) return;

    const { images, error } = readImages(submitted, state);
    if (error) return submitted.reply({ content: error, flags: MessageFlags.Ephemeral });

    await submitted.deferUpdate();
    const updated = await refreshDashboard(rootInteraction, state, images);
    if (!updated) await submitted.followUp({
        content: 'I couldn’t preview the images. Check your links or try smaller files.',
        flags: MessageFlags.Ephemeral,
    });
}

async function handleVideoSignups(button, rootInteraction, state) {
    const id = 'eb_signups_' + button.id;
    state.signupEditor = id;
    if (!await InteractionHelper.safeShowModal(button, signupModal(id, state.signup))) return;
    const submitted = await button.awaitModalSubmit({
        filter: i => i.customId === id && i.user.id === button.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;
    const { settings, error } = readSignups(submitted.fields);
    if (error) return submitted.reply({ content: error, flags: MessageFlags.Ephemeral });
    await submitted.deferUpdate();
    const current = () => state.signupEditor === id;
    const updated = await refreshDashboard(rootInteraction, state, { signup: settings }, current);
    // Another modal or reset can supersede the draft while Discord edits it.
    if (!updated && !current()) await refreshDashboard(rootInteraction, state);
    if (!updated) await submitted.followUp({
        content: 'The signup settings weren’t saved. Reopen Video Signups and try again.',
        flags: MessageFlags.Ephemeral,
    });
}

async function toggleJoinButton(button, root, state) {
    await button.deferUpdate();
    state.signupEditor = null;
    const signup = state.signup ? null : state.target?.signup ?? { visibility: 'staff', capacity: null };
    const saved = await refreshDashboard(root, state, { signup });
    if (!saved) await button.followUp({
        content: 'I couldn’t update the signup preview. Try again or reopen the builder.',
        flags: MessageFlags.Ephemeral,
    });
}

async function handleAddField(selectInteraction, rootInteraction, state) {
    if (state.fields.length >= MAX_FIELDS) {
        await selectInteraction.deferUpdate();
        await replyUserError(selectInteraction, {
            type: ErrorTypes.VALIDATION,
            message: `Embeds can have a maximum of ${MAX_FIELDS} fields.`,
        });
        return;
    }

    const modal = new ModalBuilder()
        .setCustomId('eb_add_field_' + selectInteraction.id)
        .setTitle('Add Field');

    const fieldNameLabel = new LabelBuilder()
        .setLabel('Field Name (max 256 characters)')
        .setTextInputComponent(
            new TextInputBuilder()
                .setCustomId('field_name')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(256)
                .setRequired(true)
                .setPlaceholder('Field Title'),
        );

    const fieldValueLabel = new LabelBuilder()
        .setLabel('Field Value (max 1024 characters)')
        .setTextInputComponent(
            new TextInputBuilder()
                .setCustomId('field_value')
                .setStyle(TextInputStyle.Paragraph)
                .setMaxLength(1024)
                .setRequired(true)
                .setPlaceholder('Field content goes here...'),
        );

    const inlineRadio = new RadioGroupBuilder()
        .setCustomId('field_inline')
        .setRequired(false)
        .addOptions([
            { label: 'No — full width', value: 'no' },
            { label: 'Yes — side-by-side', value: 'yes' },
        ]);

    const inlineLabel = new LabelBuilder()
        .setLabel('Display inline?')
        .setRadioGroupComponent(inlineRadio);

    modal.addLabelComponents(fieldNameLabel, fieldValueLabel, inlineLabel);

    const shown = await InteractionHelper.safeShowModal(selectInteraction, modal);
    if (!shown) return;

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === modal.data.custom_id && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const name     = submitted.fields.getTextInputValue('field_name').trim();
    const value    = submitted.fields.getTextInputValue('field_value').trim();
    const inline   = submitted.fields.getRadioGroup('field_inline') === 'yes';

    state.fields.push({ name, value, inline });

    await submitted.deferUpdate().catch(() => {});
    await refreshDashboard(rootInteraction, state);
}

async function handleEditField(selectInteraction, rootInteraction, state) {
    await selectInteraction.deferUpdate();

    const pickSelect = new StringSelectMenuBuilder()
        .setCustomId('eb_edit_field_pick')
        .setPlaceholder('Select a field to edit...')
        .addOptions(
            state.fields.slice(0, 25).map((f, i) =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(`${i + 1}. ${f.name.substring(0, 50)}`)
                    .setDescription(
                        `${f.value.substring(0, 80)}${f.value.length > 80 ? '…' : ''} · ${f.inline ? 'Inline' : 'Block'}`,
                    )
                    .setValue(String(i))
                    .setEmoji('📝'),
            ),
        );

    const picker = await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Edit Field')
                .setDescription('Select the field you want to modify.')
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(pickSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const pickCollector = rootInteraction.channel.createMessageComponentCollector({
        message: picker,
        componentType: ComponentType.StringSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'eb_edit_field_pick',
        time: 60_000,
        max: 1,
    });

    pickCollector.on('collect', async pickInter => {
        try {
        const idx   = parseInt(pickInter.values[0], 10);
        const field = state.fields[idx];
        if (!field) { await pickInter.deferUpdate(); return; }

        const modal = new ModalBuilder()
            .setCustomId('eb_edit_field_modal_' + pickInter.id)
            .setTitle(`Edit Field ${idx + 1}`);

        const editNameLabel = new LabelBuilder()
            .setLabel('Field Name')
            .setTextInputComponent(
                new TextInputBuilder()
                    .setCustomId('field_name')
                    .setStyle(TextInputStyle.Short)
                    .setValue(field.name)
                    .setMaxLength(256)
                    .setRequired(true),
            );

        const editValueLabel = new LabelBuilder()
            .setLabel('Field Value')
            .setTextInputComponent(
                new TextInputBuilder()
                    .setCustomId('field_value')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(field.value.substring(0, 4000))
                    .setMaxLength(1024)
                    .setRequired(true),
            );

        const editInlineRadio = new RadioGroupBuilder()
            .setCustomId('field_inline')
            .setRequired(false)
            .addOptions([
                { label: 'No — full width', value: 'no' },
                { label: 'Yes — side-by-side', value: 'yes' },
            ]);
        
        if (field.inline) {
            editInlineRadio.setOptions([
                { label: 'No — full width', value: 'no' },
                { label: 'Yes — side-by-side', value: 'yes', default: true },
            ]);
        }

        const editInlineLabel = new LabelBuilder()
            .setLabel('Display inline?')
            .setRadioGroupComponent(editInlineRadio);

        modal.addLabelComponents(editNameLabel, editValueLabel, editInlineLabel);

        const shown = await InteractionHelper.safeShowModal(pickInter, modal);
        if (!shown) return;

        const submitted = await pickInter
            .awaitModalSubmit({
                filter: i =>
                    i.customId === modal.data.custom_id && i.user.id === pickInter.user.id,
                time: 120_000,
            })
            .catch(() => null);

        if (!submitted) return;

        const name   = submitted.fields.getTextInputValue('field_name').trim();
        const value  = submitted.fields.getTextInputValue('field_value').trim();
        const inline = submitted.fields.getRadioGroup('field_inline') === 'yes';

        state.fields[idx] = { name, value, inline };

        await submitted.deferUpdate().catch(() => {});
        await refreshDashboard(rootInteraction, state);
        } catch (error) {
            logger.warn('Embed builder field edit interaction failed:', error.message);
        }
    });
}

async function handleRemoveField(selectInteraction, rootInteraction, state) {
    await selectInteraction.deferUpdate();

    const pickSelect = new StringSelectMenuBuilder()
        .setCustomId('eb_remove_field_pick')
        .setPlaceholder('Select a field to remove...')
        .addOptions(
            state.fields.slice(0, 25).map((f, i) =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(`${i + 1}. ${f.name.substring(0, 50)}`)
                    .setDescription(
                        `${f.value.substring(0, 90)}${f.value.length > 90 ? '…' : ''}`,
                    )
                    .setValue(String(i))
                    .setEmoji('➖'),
            ),
        );

    const picker = await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Remove Field')
                .setDescription('Select the field you want to delete.')
                .setColor(getColor('warning')),
        ],
        components: [new ActionRowBuilder().addComponents(pickSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const removeCollector = rootInteraction.channel.createMessageComponentCollector({
        message: picker,
        componentType: ComponentType.StringSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'eb_remove_field_pick',
        time: 60_000,
        max: 1,
    });

    removeCollector.on('collect', async removeInter => {
        await removeInter.deferUpdate();
        const idx = parseInt(removeInter.values[0], 10);
        state.fields.splice(idx, 1);
        await refreshDashboard(rootInteraction, state);
    });
}

async function handleReorderFields(selectInteraction, rootInteraction, state) {
    await selectInteraction.deferUpdate();

    const pickSelect = new StringSelectMenuBuilder()
        .setCustomId('eb_reorder_pick')
        .setPlaceholder('Select a field to move...')
        .addOptions(
            state.fields.slice(0, 25).map((f, i) =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(`${i + 1}. ${f.name.substring(0, 50)}`)
                    .setDescription(
                        `${f.value.substring(0, 90)}${f.value.length > 90 ? '…' : ''}`,
                    )
                    .setValue(String(i))
                    .setEmoji('↕️'),
            ),
        );

    const picker = await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Reorder Fields')
                .setDescription('Select a field, then use the arrows to move it up or down.')
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(pickSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const pickCollector = rootInteraction.channel.createMessageComponentCollector({
        message: picker,
        componentType: ComponentType.StringSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'eb_reorder_pick',
        time: 60_000,
        max: 1,
    });

    pickCollector.on('collect', async pickInter => {
        await pickInter.deferUpdate();
        const sourceIdx = parseInt(pickInter.values[0], 10);

        const upBtn = new ButtonBuilder()
            .setCustomId('eb_reorder_up')
            .setLabel('Move Up')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('⬆️')
            .setDisabled(sourceIdx === 0);

        const downBtn = new ButtonBuilder()
            .setCustomId('eb_reorder_down')
            .setLabel('Move Down')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('⬇️')
            .setDisabled(sourceIdx === state.fields.length - 1);

        const cancelBtn = new ButtonBuilder()
            .setCustomId('eb_reorder_cancel')
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary);

        const directions = await pickInter.followUp({
            embeds: [
                new EmbedBuilder()
                    .setTitle('Move Field')
                    .setDescription(
                        `Moving **${state.fields[sourceIdx].name}** — currently at position **${sourceIdx + 1}** of **${state.fields.length}**.`,
                    )
                    .setColor(getColor('info')),
            ],
            components: [new ActionRowBuilder().addComponents(upBtn, downBtn, cancelBtn)],
            flags: MessageFlags.Ephemeral,
        });

        const dirCollector = rootInteraction.channel.createMessageComponentCollector({
            message: directions,
            componentType: ComponentType.Button,
            filter: i =>
                i.user.id === selectInteraction.user.id &&
                ['eb_reorder_up', 'eb_reorder_down', 'eb_reorder_cancel'].includes(i.customId),
            time: 30_000,
            max: 1,
        });

        dirCollector.on('collect', async dirInter => {
            await dirInter.deferUpdate();
            if (dirInter.customId === 'eb_reorder_cancel') return;

            const targetIdx =
                dirInter.customId === 'eb_reorder_up' ? sourceIdx - 1 : sourceIdx + 1;

            if (targetIdx < 0 || targetIdx >= state.fields.length) return;

            const temp             = state.fields[sourceIdx];
            state.fields[sourceIdx] = state.fields[targetIdx];
            state.fields[targetIdx] = temp;

            await refreshDashboard(rootInteraction, state);
        });
    });
}

async function handlePostEmbed(selectInteraction, rootInteraction, state, guild) {
    const signup = state.signup;
    if (!hasContent(state)) {
        return selectInteraction.reply({
            content: 'Add an image, title, description or field before posting.',
            flags: MessageFlags.Ephemeral,
        });
    }

    await selectInteraction.deferUpdate();
    const pickerId = 'eb_post_channel_' + selectInteraction.id;
    const chanSelect = new ChannelSelectMenuBuilder()
        .setCustomId(pickerId)
        .setPlaceholder('Select a channel...')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Post Embed')
                .setDescription('Select the channel where this embed will be sent.' +
                    (signup ? '\n\n**Video Signups** · ' + signupSummary(signup) : ''))
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(chanSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const chanCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === pickerId,
        time: 60_000,
        max: 1,
    });

    chanCollector.on('collect', async chanInter => {
        const notify = content => chanInter.followUp({ content, flags: MessageFlags.Ephemeral });
        try {
            await chanInter.deferUpdate();
            const channel = chanInter.channels.first();
            if (!channel) return await notify('Could not resolve the selected channel.');
            const actor = chanInter.member ?? rootInteraction.member;
            const signupIssue = () => {
                if (state.closed || state.signup !== signup) {
                    return 'The signup settings changed. Review the preview and choose Post Embed again.';
                }
                if (!signup) return null;
                const allowed = channel.guildId === rootInteraction.guildId && actor && channel.permissionsFor(actor)?.has([
                    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages,
                ]);
                return allowed ? null : 'You need View Channel, Send Messages and Manage Messages in the destination to post video signups.';
            };
            const issue = signupIssue();
            if (issue) return await notify(issue);
            if (!hasContent(state)) return await notify('This embed is now empty. Add content before posting.');
            const perms = channel.permissionsFor(guild.members.me);
            if (!perms?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
                return await notify(`I need **Send Messages** and **Embed Links** in ${channel}.`);
            }

            const uploads = [];
            const embed = buildPreviewEmbed(state, uploads);
            if (uploads.length && !perms.has(PermissionFlagsBits.AttachFiles)) {
                return await notify(`I need **Attach Files** in ${channel} to post your images.`);
            }

            // The modal's signed links are temporary. Attach the files to the permanent post.
            const files = await Promise.all(uploads.map(downloadImage));
            const latestIssue = await Mutex.runExclusive(rootInteraction, signupIssue);
            if (latestIssue) return await notify(latestIssue);
            const payload = { embeds: [embed], files };
            const posted = signup
                ? await postVideoSignup(rootInteraction.client, channel, payload, signup)
                : await channel.send(payload);
            const link = posted?.url ? ` [View post](${posted.url})` : '';
            await chanInter.followUp({
                embeds: [successEmbed('Embed Sent', `Posted to ${channel}.${link}\n` +
                    (signup ? '🎬 Join Video is enabled.' : 'No signup buttons. Use Edit Existing to add them later.'))],
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        } catch (error) {
            logger.warn('Embed builder could not publish the message', { code: error.code });
            await notify(signup
                ? 'Unable to post video signups. Check channel permissions, attachments and bot storage, then try again.'
                : 'Unable to post the embed. Check channel permissions and try uploading the images again or using smaller files.').catch(() => {});
        }
    });
}

async function editExisting(button) {
    const id = 'eb_existing_' + button.id;
    const modal = new ModalBuilder().setCustomId(id).setTitle('Edit Existing Embed')
        .addLabelComponents(new LabelBuilder().setLabel('Message link or ID')
            .setDescription('Use Copy Message Link on a Polymath post, or paste its ID if it’s in this channel.')
            .setTextInputComponent(new TextInputBuilder().setCustomId('reference')
                .setStyle(TextInputStyle.Short).setMaxLength(200).setRequired(true)
                .setPlaceholder('https://discord.com/channels/…')));
    if (!await InteractionHelper.safeShowModal(button, modal)) return;
    const submitted = await button.awaitModalSubmit({
        filter: i => i.customId === id && i.user.id === button.user.id, time: 120_000,
    }).catch(() => null);
    // A separate ephemeral editor keeps the current draft intact.
    if (submitted) await builder.open(submitted, submitted.fields.getTextInputValue('reference').trim());
}

async function saveChanges(button, root, state, collector) {
    await button.deferUpdate();
    const notify = content => button.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    if (!state.target || state.closed || state.saving) return;
    if (!hasContent(state)) return notify('Add content before saving this post.');
    state.saving = true;
    try {
        const draft = await Mutex.runExclusive(root, () => structuredClone(state));
        const { target, signup } = draft;
        // Serialize different editors of this message, separately from the roster
        // lock. Members can still join while Discord uploads are downloaded.
        await Mutex.runExclusive('embed-edit:' + target.link, async () => {
            const current = await fetchEditableEmbed(button, target.link);
            if (embedRevision(current) !== target.revision) {
                throw new TitanBotError('Stale embed', ErrorTypes.VALIDATION,
                    'This embed changed after you opened it. Reopen the message to edit the latest version.');
            }
            const attachments = editAttachments(current, draft);
            const uploads = [];
            const embed = buildPreviewEmbed(draft, uploads);
            if (uploads.length && !current.channel.permissionsFor(button.guild.members.me)?.has(PermissionFlagsBits.AttachFiles)) {
                throw new TitanBotError('Missing Attach Files', ErrorTypes.PERMISSION,
                    'I need Attach Files in the original channel to replace images.');
            }
            const files = await Promise.all(uploads.map(downloadImage));
            const payload = { embeds: [embed], attachments, files };
            await editSignupPost(root.client, current, payload, target.signup, signup);
        });
        state.closed = true;
        collector.stop?.('saved');
        const saved = await InteractionHelper.safeEditReply(root, {
            content: null, components: [],
            embeds: [successEmbed('Changes Saved', `[View the updated post](${target.link})` +
                (signup ? '\n🎬 Video signup controls are attached.' : ''))],
        });
        if (!saved) await notify('The original message was updated.');
    } catch (error) {
        logger.warn('Embed builder could not edit a message', { code: error.code });
        await notify(error.userMessage ?? 'Unable to save. Check the original post, permissions and uploaded images.');
    } finally {
        state.saving = false;
    }
}

async function handleJsonExport(selectInteraction, rootInteraction, state) {
    await selectInteraction.deferUpdate();

    const previewEmbed = buildPreviewEmbed(state);
    const json = JSON.stringify(previewEmbed.toJSON(), null, 2);

    if (json.length <= 3980) {
        await selectInteraction.followUp({
            embeds: [
                new EmbedBuilder()
                    .setTitle('Embed JSON')
                    .setDescription(`\`\`\`json\n${json}\n\`\`\``)
                    .setColor(getColor('info')),
            ],
            flags: MessageFlags.Ephemeral,
        });
    } else {
        await selectInteraction.followUp({
            embeds: [
                new EmbedBuilder()
                    .setTitle('Embed JSON')
                    .setDescription('The JSON is too long to display inline — see the attached file.')
                    .setColor(getColor('info')),
            ],
            files: [
                {
                    attachment: Buffer.from(json, 'utf-8'),
                    name: 'embed.json',
                },
            ],
            flags: MessageFlags.Ephemeral,
        });
    }
}

const builder = {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('embedbuilder')
        .setDescription('Create or edit a Polymath embed with optional video signup buttons')
        .addStringOption(option => option.setName('edit').setMaxLength(200)
            .setDescription('Paste a Polymath message link or a message ID from this channel to edit it in place'))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

    async execute(interaction) {
        return builder.open(interaction, interaction.options?.getString?.('edit'));
    },

    async open(interaction, reference) {
        try {
            const deferSuccess = await InteractionHelper.safeDefer(interaction, {
                flags: MessageFlags.Ephemeral,
            });
            if (!deferSuccess) return;

            const guild = interaction.guild;

            const state = {
                title:       null,
                description: null,
                color:       defaultColor(interaction),
                author:      null,
                footer:      null,
                thumbnail:   null,
                image:       null,
                timestamp:   false,
                fields:      [],
                signup:      null,
            };

            if (reference != null) {
                try {
                    const message = await fetchEditableEmbed(interaction, reference);
                    const signup = await readSignupForEdit(interaction.client, message);
                    Object.assign(state, embedDraft(message), {
                        signup,
                        target: {
                            link: `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`,
                            channelId: message.channelId, revision: embedRevision(message), signup,
                            closed: Boolean(signup && message.content.includes('· Closed ·')),
                        },
                    });
                } catch (error) {
                    return interaction.editReply({ content: error.userMessage ?? 'Could not open that Polymath embed. Check the message link and channel permissions.' });
                }
            }
            if (!await refreshDashboard(interaction, state)) {
                return interaction.editReply({ content: 'I couldn’t show the builder. Reopen /embedbuilder to try again.' });
            }
            const dashboard = await interaction.fetchReply?.();

            const collector = interaction.channel.createMessageComponentCollector({
                componentType: ComponentType.Button,
                filter: i =>
                    i.user.id === interaction.user.id && i.customId.startsWith('eb_main_') &&
                    (!dashboard || i.message?.id === dashboard.id),
                time: IDLE_TIMEOUT,
            });

            collector.on('collect', async ci => {
                try {
                    if (state.closed || state.saving) return await ci.deferUpdate();
                    switch (ci.customId) {
                        case 'eb_main_edit_existing':
                            await editExisting(ci);
                            break;
                        case 'eb_main_save_changes':
                            await saveChanges(ci, interaction, state, collector);
                            break;
                        case 'eb_main_toggle_join':
                            await toggleJoinButton(ci, interaction, state);
                            break;
                        case 'eb_main_author':
                            await handleSetAuthor(ci, interaction, state);
                            break;
                        case 'eb_main_footer':
                            await handleSetFooter(ci, interaction, state);
                            break;
                        case 'eb_main_edit_content':
                            await handleEditContent(ci, interaction, state);
                            break;
                        case 'eb_main_set_color':
                            await handleSetColor(ci, interaction, state);
                            break;
                        case 'eb_main_set_images':
                            await handleSetImages(ci, interaction, state);
                            break;
                        case 'eb_main_video_signups':
                            await handleVideoSignups(ci, interaction, state);
                            break;
                        case 'eb_main_post_embed':
                            await handlePostEmbed(ci, interaction, state, guild);
                            break;
                        case 'eb_main_add_field':
                            await handleAddField(ci, interaction, state);
                            break;
                        case 'eb_main_edit_field':
                            await handleEditField(ci, interaction, state);
                            break;
                        case 'eb_main_remove_field':
                            await handleRemoveField(ci, interaction, state);
                            break;
                        case 'eb_main_reorder_fields':
                            await handleReorderFields(ci, interaction, state);
                            break;
                        case 'eb_main_toggle_timestamp':
                            state.timestamp = !state.timestamp;
                            await ci.deferUpdate();
                            await refreshDashboard(interaction, state);
                            break;
                        case 'eb_main_json_export':
                            await handleJsonExport(ci, interaction, state);
                            break;
                        case 'eb_main_reset_all':
                            state.url         = null;
                            state.title       = null;
                            state.description = null;
                            state.color       = defaultColor(interaction);
                            state.author      = null;
                            state.footer      = null;
                            state.thumbnail   = null;
                            state.image       = null;
                            state.timestamp   = false;
                            state.fields      = [];
                            state.signup      = null;
                            state.signupEditor = null;
                            await ci.deferUpdate();
                            await refreshDashboard(interaction, state);
                            break;
                        default:
                            await ci.deferUpdate();
                    }
                } catch (error) {
                    logger.error('Error in embedbuilder collector:', error);
                    const msg =
                        error instanceof TitanBotError
                            ? error.userMessage || 'An error occurred.'
                            : 'An unexpected error occurred.';
                    if (!ci.replied && !ci.deferred) await ci.deferUpdate().catch(() => {});
                    await replyUserError(ci, {
                        type: ErrorTypes.UNKNOWN,
                        message: msg,
                    }).catch(() => {});
                }
            });

            collector.on('end', async (_, reason) => {
                state.closed = true;
                if (reason === 'time') {
                    await Mutex.runExclusive(interaction, () => InteractionHelper.safeEditReply(interaction, { components: [] })).catch(() => {});
                }
            });
        } catch (error) {
            if (error instanceof TitanBotError) throw error;
            logger.error('Unexpected error in embedbuilder:', error);
            throw new TitanBotError(
                `embedbuilder failed: ${error.message}`,
                ErrorTypes.UNKNOWN,
                'Failed to open the embed builder.',
            );
        }
    },
};

export default builder;
