import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import colors from '../src/commands/Community/modules/colors.js';
import { getEmbedColors } from '../src/services/embedColors.js';

function server() {
    const guild = { id: '123456789012345678' };
    const client = {
        db: { async set() { return true; } },
        commands: new Map([
            ['reactroles', { category: 'Reaction_roles' }],
            ['help', { category: 'Core' }],
            ...Array.from({ length: 30 }, (_, i) => ['command' + i, { category: 'Tools' }]),
        ]),
    };
    function interaction(action, values = {}) {
        return {
            guild, client, guildId: guild.id, memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
            options: {
                getSubcommand: () => action,
                getString: key => values[key] ?? null,
                getFocused: () => values,
            },
            async deferReply(payload) { assert.equal(payload.flags, MessageFlags.Ephemeral); },
            async editReply(payload) { return typeof payload === 'string' ? payload : payload.embeds[0].toJSON(); },
            async reply(payload) {
                assert.equal(payload.flags, MessageFlags.Ephemeral);
                return payload.content;
            },
            async respond(choices) { return choices; },
        };
    }
    return {
        interaction,
        run: (action, values) => colors.execute(interaction(action, values)),
        saved: () => getEmbedColors(client, guild.id),
    };
}

test('managers can preview colors, override categories and commands, and reset each layer', async () => {
    const { run, saved } = server();
    assert.equal((await run('set', { color: 'Crimson' })).color, 0x980C30);
    assert.equal((await run('set', { color: '01aBcD', target: 'core' })).color, 0x01ABCD);
    assert.equal((await run('show', { target: 'help' })).color, 0x01ABCD);
    assert.equal((await run('set', { color: '#000000', target: '/HELP' })).color, 0);
    const list = await run('show');
    assert.equal(list.color, 0x980C30);
    assert.match(list.description, /help · #000000/);
    assert.match(list.description, /core · #01ABCD/);
    assert.equal((await run('reset', { target: 'help' })).color, 0x01ABCD);
    assert.equal((await run('reset')).color, undefined);
    assert.equal(saved().core, 0x01ABCD);
    await run('reset', { target: 'all' });
    assert.deepEqual(Object.keys(saved()), []);
});

test('a failed write keeps the active colors and reports the failure privately', async () => {
    const { interaction, run, saved } = server();
    await run('set', { color: 'pink' });
    const reset = interaction('reset', { target: 'all' });
    reset.client.db.set = async () => false;
    assert.match(await colors.execute(reset), /previous settings/);
    assert.equal(saved().default, 0xEB459E);
});

test('invalid colors, unrecognized targets and users without Manage Server cannot change colors', async () => {
    const { run, saved, interaction } = server();
    const denied = interaction('set', { color: 'black' });
    denied.memberPermissions = new PermissionsBitField();
    assert.match(await colors.execute(denied), /Manage Server/);
    assert.deepEqual(await colors.autocomplete(denied), []);
    assert.match(await run('set', { color: '#12345Z' }), /six hex/);
    for (const target of ['all', 'fake', '__proto__']) {
        assert.match(await run('set', { color: 'blue', target }), /target suggestions/);
    }
    assert.deepEqual(Object.keys(saved()), []);
});

test('autocomplete offers matching presets, commands and features within the Discord choice limit', async () => {
    const { interaction, run } = server();
    const choices = (name, value, action = 'set') => colors.autocomplete(interaction(action, { name, value }));
    const [set] = colors.data.toJSON().options;
    assert.ok(set.options.every(option => option.autocomplete));
    assert.equal((await choices('color', 'crim'))[0].value, '#980C30');
    assert.equal((await choices('target', 'reaction role'))[0].value, 'reactroles');
    assert.equal((await choices('target', 'welcome'))[0].value, 'welcome');
    assert.deepEqual(await choices('target', 'alerts'), []);
    assert.equal((await choices('target', '')).length, 25);
    assert.equal((await choices('target', '/command29'))[0].value, 'command29');
    assert.equal((await choices('target', 'all', 'reset'))[0].value, 'all');
    assert.equal((await run('set', { color: 'blue', target: 'welcome' })).color, 0x3498DB);
});
