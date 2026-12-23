import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionsBitField } from 'discord.js';
import voice from '../src/events/voiceStateUpdate.js';
import { createLoggingCategoryViewComponents, EVENT_TYPES_BY_CATEGORY } from '../src/utils/logging/loggingUi.js';

function fixture() {
    const sent = [];
    const audit = {
        id: 'audit', type: ChannelType.GuildText,
        permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks']),
        send: async options => sent.push(options.embeds[0].toJSON()),
    };
    const guild = {
        id: 'guild', name: 'Example', iconURL: () => null,
        channels: { cache: new Map([[audit.id, audit]]) }, members: { me: {} },
    };
    const logging = { enabled: true, channels: { audit: audit.id } };
    const reads = [];
    const client = {
        guilds: { cache: new Map([[guild.id, guild]]) },
        db: { get: async key => {
            reads.push(key);
            return key === 'guild:guild:config' ? { logging } : { enabled: false };
        } },
    };
    const state = (channelId, bot) => ({
        id: '123456789012345678', guild, channelId,
        channel: channelId ? { id: channelId, name: 'Room ' + channelId } : null,
        member: { id: '123456789012345678', user: { bot, username: 'Sam' } },
    });
    const change = (from, to, bot = false) => voice.execute(state(from, bot), state(to, bot), client);
    return { sent, change, logging, reads, state, client };
}

for (const bot of [false, true]) {
    const kind = bot ? 'Bot' : 'Member';
    test(`${kind} voice activity logs joins, moves and leaves once, including both ends of moves`, async () => {
        const { sent, change, reads } = fixture();
        await change(null, 'one', bot);
        await change('one', 'one', bot);
        await change('one', 'two', bot);
        await change('two', null, bot);
        assert.deepEqual(sent.map(entry => entry.title), ['Joined voice channel', 'Moved between voice channels', 'Left voice channel']);
        for (const entry of sent) {
            assert.ok(entry.description.includes(kind));
            assert.ok(entry.description.includes('Sam'));
            assert.ok(entry.description.includes('123456789012345678'));
            assert.ok(entry.timestamp);
        }
        assert.match(sent[0].description, /Room one/);
        assert.match(sent[1].description, /From.*<#one>.*\n.*To.*<#two>/);
        assert.match(sent[2].description, /Room two/);
        if (bot) assert.deepEqual(reads, Array(3).fill('guild:guild:config'));
    });
}

test('a missing member or channel cache entry still permits an ID-only leave record', async () => {
    const { sent, state, client } = fixture();
    const before = { ...state('removed'), member: null, channel: null };
    await voice.execute(before, { ...before, channelId: null }, client);
    assert.equal(sent.length, 1);
    assert.match(sent[0].description, /Account.*123456789012345678.*\n.*removed/);
});

test('voice audit respects event settings, ignored users, and either ignored side of a move', async () => {
    const { sent, change, logging } = fixture();
    logging.enabled = false;
    await change(null, 'one');
    logging.enabled = true;
    logging.enabledEvents = { 'voice.*': false };
    await change(null, 'one', true);
    logging.enabledEvents = { 'voice.leave': false };
    await change('one', null);
    logging.ignore = { users: ['123456789012345678'] };
    await change(null, 'one');
    logging.ignore = { channels: ['private'] };
    await change('one', 'private');
    await change('private', 'two', true);
    assert.equal(sent.length, 0);
    await change('one', 'two');
    assert.equal(sent.length, 1);
});

test('logging dashboard includes a working voice category within the component limits', () => {
    assert.deepEqual(EVENT_TYPES_BY_CATEGORY.voice.toSorted(), ['voice.join', 'voice.leave', 'voice.move']);
    const rows = createLoggingCategoryViewComponents({}, true).map(row => row.toJSON());
    assert.ok(rows.length <= 5 && rows.every(row => row.components.length <= 5));
    assert.ok(rows.flatMap(row => row.components).some(button => button.custom_id === 'log_dash_toggle:voice.*'));
});
