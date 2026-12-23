import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, MessageFlags, PermissionsBitField } from 'discord.js';
import logging from '../src/commands/Logging/logging.js';
import { getGuildConfig } from '../src/services/config/guildConfig.js';

function fixture() {
    const guild = { id: '100000000000000001', roles: { everyone: {} }, members: { me: {} } };
    const audit = '100000000000000002';
    const bot = new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles']);
    const manager = new PermissionsBitField(['ManageGuild']);
    const everyone = new PermissionsBitField();
    const channel = {
        guild, id: audit, type: ChannelType.GuildText,
        permissionsFor: member => member === guild.members.me ? bot : everyone,
    };
    guild.channels = { fetch: async id => id === audit ? channel : null };
    const state = {
        logging: {
            enabled: true, channels: { audit }, enabledEvents: { 'voice.join': false, 'message.delete': true },
            ignore: { users: ['user'], channels: ['channel'] },
        },
    };
    let writes = 0;
    const client = { db: {
        get: async () => structuredClone(state),
        set: async (_, config) => { Object.assign(state, structuredClone(config)); writes++; return true; },
    } };
    async function run(values = {}, prefix = false) {
        let response;
        const interaction = {
            id: '100000000000000003', user: { id: 'staff' }, guild, guildId: guild.id, memberPermissions: manager,
            _isPrefixCommand: prefix,
            options: { getSubcommand: () => 'deleted', getBoolean: name => values[name] ?? null },
            async deferReply({ flags }) { this.deferred = true; this.flags = flags; },
            async editReply(payload) { response = payload.content; },
            async reply(payload) { response = payload; },
        };
        await logging.execute(interaction, await getGuildConfig(client, guild.id), client);
        if (!prefix) assert.equal(interaction.flags, MessageFlags.Ephemeral);
        return response;
    }
    return { run, state, bot, everyone, manager, writes: () => writes };
}

test('deleted previews opt in separately and preserve existing logging preferences', async () => {
    const { run, state, writes } = fixture();
    const options = logging.data.toJSON().options.find(option => option.name === 'deleted').options;
    assert.deepEqual(options.map(option => option.name), ['text', 'images']);
    assert.match(await run(), /Redacted text · Off.*Images · Off/s);
    assert.equal(writes(), 0);
    assert.match(await run({ images: true }), /Images · On/);
    assert.match(await run({ text: true }), /Redacted text · On.*Images · On/s);
    assert.match(await run({ images: false }), /Redacted text · On.*Images · Off/s);
    assert.equal(state.logging.deletedText, true);
    assert.equal(state.logging.deletedImages, false);
    assert.deepEqual(state.logging.enabledEvents, { 'voice.join': false, 'message.delete': true });
    assert.deepEqual(state.logging.ignore, { users: ['user'], channels: ['channel'] });
    assert.equal(writes(), 3);
});

test('only a server manager using slash commands can turn on private previews', async () => {
    const { manager, run, writes, everyone, bot, state } = fixture();
    assert.match(await run({ images: true }, true), /Use .*logging deleted/);
    manager.remove('ManageGuild');
    assert.match(await run({ text: true }), /Manage Server/);
    manager.add('ManageGuild');
    everyone.add('ViewChannel');
    assert.match(await run({ images: true }), /private Audit/);
    everyone.remove('ViewChannel');
    bot.remove('AttachFiles');
    assert.match(await run({ images: true }), /Attach Files/);
    state.logging.enabled = false;
    assert.match(await run({ text: true }), /Enable logging/);
    assert.equal(writes(), 0);
    assert.match(await run({ images: false }), /Images · Off/);
    assert.equal(writes(), 1);
});

test('the status reports the global text override even with the local setting off', async t => {
    const original = process.env.LOG_MESSAGE_CONTENT;
    t.after(() => {
        if (original === undefined) delete process.env.LOG_MESSAGE_CONTENT;
        else process.env.LOG_MESSAGE_CONTENT = original;
    });
    process.env.LOG_MESSAGE_CONTENT = 'true';
    assert.match(await fixture().run({ text: false }), /enabled globally/);
});
