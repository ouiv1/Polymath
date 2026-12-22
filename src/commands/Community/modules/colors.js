import { EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import {
    AUTOMATED_TARGETS, formatHexColor as hex, getEmbedColors, parseHexColor, preserveEmbedColor, resolveEmbedColor, setEmbedColor,
} from '../../../services/embedColors.js';
import { logger } from '../../../utils/logger.js';

const presets = new Map(Object.entries({
    crimson: '#980C30', red: '#ED4245', orange: '#E67E22', gold: '#F1C40F',
    yellow: '#FEE75C', green: '#57F287', teal: '#1ABC9C', blue: '#3498DB',
    blurple: '#5865F2', purple: '#9B59B6', pink: '#EB459E', white: '#FFFFFF', black: '#000000',
}));

const targetOption = option => option.setName('target').setAutocomplete(true).setMaxLength(33)
    .setDescription('Command, feature or category, such as reactroles or help. Leave blank for the server default.');
const data = new SlashCommandBuilder()
    .setName('colors')
    .setDescription('Customize embed colors for this server')
    .addSubcommand(sub => sub.setName('set').setDescription('Choose a color for new embeds')
        .addStringOption(option => option.setName('color').setRequired(true).setAutocomplete(true)
            .setDescription('Pick a preset or enter a hex color like #980C30').setMaxLength(20))
        .addStringOption(targetOption))
    .addSubcommand(sub => sub.setName('show').setDescription('List custom colors or preview one target')
        .addStringOption(targetOption))
    .addSubcommand(sub => sub.setName('reset').setDescription('Remove a custom color. Choose all to clear every override.')
        .addStringOption(targetOption));

function canManage(interaction) {
    return interaction.guild && interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
}

function parseColor(input) {
    const value = input.trim().toLowerCase();
    return parseHexColor(presets.get(value) ?? value);
}

function targets(client, action, saved) {
    const choices = new Map([['default', 'Server default']]);
    if (action === 'reset') choices.set('all', 'All custom colors');
    const categories = new Set();
    for (const command of client.commands.values()) {
        if (command.category) categories.add(command.category.toLowerCase());
    }
    categories.delete('reaction_roles');
    const savedKeys = action === 'reset' ? Object.keys(saved) : [];
    const common = ['help', 'embedbuilder'].filter(key => client.commands.has(key));
    for (const key of [...savedKeys, ...AUTOMATED_TARGETS, ...common, ...categories, ...client.commands.keys()]) {
        if (choices.has(key)) continue;
        let label = key === 'reactroles' ? 'Reaction roles (reactroles)' : key;
        if (categories.has(key)) label += ' (category)';
        choices.set(key, saved[key] == null ? label : label + ' · ' + hex(saved[key]));
    }
    return choices;
}

async function autocomplete(interaction) {
    if (!canManage(interaction)) return interaction.respond([]);
    const { options, client, guild } = interaction;
    const { name, value } = options.getFocused(true);
    const query = value.trim().toLowerCase().replace(/^\//, '');
    const choices = name === 'color'
        ? [...presets].map(([label, code]) => ({ name: label + ' · ' + code, value: code }))
        : [...targets(client, options.getSubcommand(), getEmbedColors(client, guild.id))]
            .map(([value, name]) => ({ name, value }));
    return interaction.respond(choices.filter(choice => choice.name.toLowerCase().includes(query)).slice(0, 25));
}

function preview(client, guildId, target, action) {
    const saved = getEmbedColors(client, guildId);
    const embed = new EmbedBuilder();
    const color = resolveEmbedColor(client, guildId, target);
    if (color != null) embed.setColor(color);
    const label = target === 'default' ? 'Server default' : target;
    let status = color == null ? 'Original embed colors' : hex(color);
    if (saved[target] == null && color != null) status += ' (inherited)';
    const prefix = action === 'set' ? 'Saved · ' : action === 'reset' ? 'Reset · ' : '';
    embed.setTitle(target === 'all' ? 'All custom colors cleared' : prefix + label + ' · ' + status);
    if (action === 'show' && target === 'default') {
        const lines = Object.entries(saved).filter(([key]) => key !== 'default')
            .map(([key, value]) => key + ' · ' + hex(value));
        embed.setDescription(lines.join('\n') || 'No command or feature overrides.');
    }
    embed.setFooter({ text: action === 'show'
        ? 'Use /polymath colors set to choose a color or /polymath colors reset to remove it.'
        : 'Applies to new embeds and future updates. Existing messages stay as they are.' });
    return preserveEmbedColor(embed);
}

async function execute(interaction) {
    const { options, client, guild } = interaction;
    const reply = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!canManage(interaction)) return reply('You need Manage Server to manage embed colors.');
    const action = options.getSubcommand();
    const target = (options.getString('target') ?? 'default').trim().toLowerCase().replace(/^\//, '');
    if (!targets(client, action, getEmbedColors(client, guild.id)).has(target)) {
        return reply('Choose a command or feature from the target suggestions, or omit it for the server default.');
    }
    const color = action === 'set' ? parseColor(options.getString('color', true)) : null;
    if (action === 'set' && color == null) return reply('Choose a preset or enter six hex digits like #980C30.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (action === 'set' || action === 'reset') {
        try {
            await setEmbedColor(client, guild.id, target, color);
        } catch (error) {
            logger.warn('Failed to save embed colors', { guildId: guild.id, error: error.message });
            return interaction.editReply('I couldn’t save the color change. Your previous settings are still active.');
        }
    }
    const embed = preview(client, guild.id, target, action);
    return interaction.editReply({ embeds: [embed] });
}

export default { data, autocomplete, execute };
