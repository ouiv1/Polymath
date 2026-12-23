import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, MessageFlags, PermissionsBitField } from 'discord.js';
import logging from '../src/commands/Logging/logging.js';
import { getGuildConfig } from '../src/services/config/guildConfig.js';

function fixture() {
    const guild = { id: 'guild', roles: { everyone: {} }, members: { me: {} } };
    const manager = new PermissionsBitField(['ManageGuild']);
    const everyone = new PermissionsBitField();
    const bot = new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks']);
    const channel = { guild, type: ChannelType.GuildText, permissionsFor: who => who === guild.members.me ? bot : everyone };
    guild.channels = { fetch: async () => channel };
    const state = { logging: { enabled: true, channels: { audit: 'logs' }, deletedText: true } };
    const client = { db: {
        get: async () => structuredClone(state),
        set: async (_, data) => { Object.assign(state, data); return true; },
    } };
    async function run(text = null) {
        let result;
        const interaction = {
            id: '123456789012345678', user: { id: 'staff' }, guild, guildId: guild.id, memberPermissions: manager,
            options: { getSubcommand: () => 'edited', getBoolean: () => text },
            async deferReply({ flags }) { this.deferred = true; this.flags = flags; },
            async editReply(payload) { result = payload.content; },
        };
        await logging.execute(interaction, await getGuildConfig(client, guild.id), client);
        assert.equal(interaction.flags, MessageFlags.Ephemeral);
        return result;
    }
    return { state, run, manager, everyone, bot };
}

test('edit previews inherit deleted text until independently configured', async t => {
    const previous = process.env.LOG_MESSAGE_CONTENT;
    t.after(() => {
        if (previous === undefined) delete process.env.LOG_MESSAGE_CONTENT;
        else process.env.LOG_MESSAGE_CONTENT = previous;
    });
    process.env.LOG_MESSAGE_CONTENT = 'false';
    const { state, run } = fixture();
    const sub = logging.data.toJSON().options.find(option => option.name === 'edited');
    assert.equal(sub.options[0].name, 'text');
    assert.match(await run(), /On .*follows deleted text/);
    assert.equal(state.logging.editedText, undefined);
    assert.match(await run(false), /Off/);
    assert.match(await run(), /Off/);
    assert.equal(state.logging.deletedText, true);
    assert.match(await run(true), /On/);
    process.env.LOG_MESSAGE_CONTENT = 'true';
    assert.match(await run(false), /On globally/);
});

test('edit settings require Manage Server and a private, writable destination for opt-in', async () => {
    const { state, run, manager, everyone, bot } = fixture();
    manager.remove('ManageGuild');
    assert.match(await run(true), /Manage Server/);
    manager.add('ManageGuild');
    everyone.add('ViewChannel');
    assert.match(await run(true), /private Audit/);
    everyone.remove('ViewChannel');
    bot.remove('SendMessages');
    assert.match(await run(true), /Send Messages/);
    state.logging.enabled = false;
    assert.match(await run(true), /Enable Audit Logging/);
    assert.equal(state.logging.editedText, undefined);
    await run(false);
    assert.equal(state.logging.editedText, false);
});
