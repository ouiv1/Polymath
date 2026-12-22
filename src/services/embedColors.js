import { AsyncLocalStorage } from 'node:async_hooks';
import { MessagePayload } from 'discord.js';
import { EMBED_COLOR_PREFIX, getEmbedColorsKey } from '../utils/database/keys.js';
import { Mutex } from '../utils/mutex.js';

export const AUTOMATED_TARGETS = [
    'reactroles', 'welcome', 'goodbye', 'logging', 'alerts', 'music',
    'birthday', 'giveaway', 'leveling', 'ticket', 'verification',
];

const palettes = new WeakMap();
const embedTags = new WeakMap();
const webhookContexts = new WeakMap();
const commandContext = new AsyncLocalStorage();
const empty = Object.freeze({});

export function parseHexColor(value) {
    const match = typeof value === 'string' && /^#?([0-9a-f]{6})$/i.exec(value.trim());
    return match ? Number.parseInt(match[1], 16) : null;
}

export function formatHexColor(color) {
    return color == null ? '' : '#' + color.toString(16).padStart(6, '0').toUpperCase();
}

function validColor(value) {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffff;
}

export function getEmbedColors(client, guildId) {
    return palettes.get(client)?.get(guildId) ?? empty;
}

export function resolveEmbedColor(client, guildId, command, feature) {
    const colors = getEmbedColors(client, guildId);
    const category = client?.commands?.get(command)?.category?.toLowerCase();
    // A command can trigger unrelated embeds, e.g. a moderation action sends a log.
    if (feature && feature !== category && feature !== command) {
        return resolveEmbedColor(client, guildId, feature);
    }
    if (Object.hasOwn(colors, command)) return colors[command];
    return colors[category] ?? colors.default;
}

// Load saved overrides once before login. Sending an embed never requires a DB query.
export async function restoreEmbedColors(client) {
    const byGuild = new Map();
    const keys = await client.db.list(EMBED_COLOR_PREFIX);
    for (const key of keys) {
        if (!key.startsWith(EMBED_COLOR_PREFIX)) continue;
        const saved = await client.db.get(key);
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) continue;
        const entries = Object.entries(saved).filter(([, value]) => validColor(value));
        if (entries.length) byGuild.set(key.slice(EMBED_COLOR_PREFIX.length), Object.freeze(Object.fromEntries(entries)));
    }
    palettes.set(client, byGuild);
    installEmbedColors();
}

export async function setEmbedColor(client, guildId, target, color) {
    if (!guildId || !target || (color !== null && (!validColor(color) || target === 'all'))) {
        throw new TypeError('Invalid embed color setting');
    }
    const key = getEmbedColorsKey(guildId);
    return Mutex.runExclusive(key, async () => {
        const next = target === 'all' ? {} : { ...getEmbedColors(client, guildId) };
        if (color === null) delete next[target];
        else next[target] = color;
        if (!await client.db.set(key, next)) throw new Error('Could not save embed colors');
        if (!palettes.has(client)) palettes.set(client, new Map());
        const byGuild = palettes.get(client);
        if (Object.keys(next).length) byGuild.set(guildId, Object.freeze(next));
        else byGuild.delete(guildId);
    });
}

// Keep metadata out of the Discord payload, including for plain JSON embeds.
export function targetEmbed(embed, target, guildId) {
    embedTags.set(embed, { target, guildId });
    return embed;
}

export function preserveEmbedColor(embed) {
    embedTags.set(embed, { preserve: true });
    return embed;
}

export function withCommandColors(guildId, command, callback) {
    return commandContext.run({ guildId, command }, callback);
}

// A follow-up or edit can occur later, inside a different button collector.
// Discord's interaction webhook has no guild ID of its own.
export function withInteractionColors(interaction, callback) {
    const command = interaction.commandName ?? interaction.message?.interaction?.commandName?.split(' ')[0]
        ?? componentCommand(interaction.customId);
    const context = { guildId: interaction.guildId, command };
    if (interaction.webhook) webhookContexts.set(interaction.webhook, context);
    return commandContext.run(context, callback);
}

function componentCommand(id = '') {
    if (id === 'reaction_roles' || id.startsWith('rr_')) return 'reactroles';
    if (id.startsWith('eb_')) return 'embedbuilder';
    if (id.startsWith('verif')) return 'verification';
    if (id.startsWith('app_modal_')) return 'apply';
    if (id.startsWith('app_')) return 'app-admin';
    if (id.startsWith('level_cfg_')) return 'levelset';
    if (id.startsWith('cmdaccess_')) return 'commands';
    if (id.startsWith('config_')) return 'configwizard';
    if (id.startsWith('create_ticket')) return 'ticket';
    return id.split(/[:_]/)[0];
}

// This is the shared discord.js serialization step for channel posts, interaction
// replies, edits and webhooks. Only change the serialized copy for opted-in clients.
let installed = false;
function installEmbedColors() {
    if (installed) return;
    installed = true;
    const resolveBody = MessagePayload.prototype.resolveBody;
    MessagePayload.prototype.resolveBody = function () {
        if (this.body) return resolveBody.call(this);
        const payload = resolveBody.call(this);
        const { target, body, options } = payload;
        const client = target.client;
        if (!body.embeds?.length || !palettes.get(client)?.size) return payload;
        const context = webhookContexts.get(target) ?? commandContext.getStore();
        const destination = target.guildId ?? target.guild?.id ?? target.channel?.guildId;
        body.embeds = body.embeds.map((embed, index) => {
            const tag = embedTags.get(options.embeds[index]);
            if (tag?.preserve) return embed;
            const guildId = destination ?? tag?.guildId ?? context?.guildId;
            const command = target.commandName ?? (context?.guildId === guildId ? context?.command : undefined);
            const color = resolveEmbedColor(client, guildId, command, tag?.target);
            return color === undefined ? embed : { ...embed, color };
        });
        return payload;
    };
}
