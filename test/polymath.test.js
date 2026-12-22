import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionsBitField } from 'discord.js';
import polymath from '../src/commands/Community/polymath.js';
import play from '../src/commands/Music/play.js';
import { createInitialHelpMenu } from '../src/commands/Core/help.js';
import { getPrefixRestriction } from '../src/config/commands/prefixRestrictions.js';
import { getLavalinkNodes } from '../src/config/music/lavalink.js';
import { joinVoiceChannel, parseMusicQuery, playQuery } from '../src/services/music/musicActions.js';
import { buildNowPlayingEmbed } from '../src/services/music/musicEmbeds.js';
import { db } from '../src/utils/database/wrapper.js';
import { logModerationAction } from '../src/utils/moderation.js';
import { reconcileReactionRolePanelHealth } from '../src/services/panelHealthService.js';
import { getReactionRoleKey } from '../src/utils/database/keys.js';

test('startup leaves other panels and unreadable records intact in a shared channel', async () => {
    const guildId = '123456789012345678';
    const ids = ['210000000000000001', '210000000000000002', '210000000000000003'];
    const records = new Map(ids.map(messageId => [getReactionRoleKey(guildId, messageId),
        { guildId, channelId: 'shared', messageId, roles: [messageId] }]));
    const message = { id: ids[0], author: { id: 'bot' }, components: [{ type: 3, custom_id: 'reaction_roles' }] };
    const channel = { messages: { fetch: async id => {
        if (typeof id === 'object') return [message];
        if (id === ids[0]) return message;
        throw Object.assign(new Error('Cannot read message'), { code: id === ids[1] ? 10008 : 50013 });
    } } };
    const guild = { id: guildId, channels: { fetch: async () => channel } };
    const client = {
        guilds: { cache: new Map([[guildId, guild]]) }, user: { id: 'bot' },
        db: { list: async () => [...records.keys()], get: async key => records.get(key) },
    };
    const result = await reconcileReactionRolePanelHealth(client);
    assert.equal(result.healthyPanels, 1);
    assert.equal(result.deletedPanels, 1);
    assert.equal(result.errors, 1);
    assert.deepEqual([...records.values()].map(panel => panel.messageId), ids);
});

test('one guild-only slash command groups staff actions and owner emergency controls', async () => {
    const data = polymath.data.toJSON();
    assert.equal(data.name, 'polymath');
    assert.deepEqual(data.contexts, [0]);
    assert.deepEqual(data.options.flatMap(group => group.options.map(sub => group.name + ' ' + sub.name)).sort(), [
        'colors reset', 'colors set', 'colors show',
        'guard identify', 'guard setup', 'guard status', 'role give', 'role take',
        'security lock', 'security status', 'security unlock',
    ]);
    assert.ok(getPrefixRestriction(polymath, ['role', 'give']).blocked);
    const reply = await polymath.execute({
        guild: {}, memberPermissions: new PermissionsBitField(),
        options: { getSubcommandGroup: () => 'colors' }, reply: value => value,
    });
    assert.match(reply.content, /Manage Server/);
    const stale = await polymath.execute({
        options: { getSubcommandGroup: () => 'alerts' }, reply: value => value,
    });
    assert.match(stale.content, /no longer available/);
});

test('crimson help menu and player retain emoji, branding and playback state', async () => {
    const { embeds, components } = await createInitialHelpMenu({ user: {} });
    const help = embeds[0].toJSON();
    assert.match(help.title, /🦇.*Polymath/);
    assert.equal(help.color, 0x980C30);
    assert.match(help.footer.text, /5 minutes/);
    assert.ok(components[1].toJSON().components[0].options.length <= 25);
    const track = buildNowPlayingEmbed({ info: { length: 123000, title: 'Test' } }, { paused: true }, {}).toJSON();
    assert.equal(track.title, 'Paused');
    assert.equal(track.fields[2].value, '0:00 / 2:03');
    assert.match(track.footer.text, /Polymath/);
});

test('music requires an explicit trusted node and TLS for external hosts', () => {
    const old = { ...process.env };
    try {
        for (const key of Object.keys(process.env)) if (key.startsWith('LAVALINK_')) delete process.env[key];
        assert.deepEqual(getLavalinkNodes(), []);
        process.env.LAVALINK_HOST = 'music.railway.internal';
        assert.deepEqual(getLavalinkNodes(), []);
        process.env.LAVALINK_PASSWORD = 'test-only-password';
        assert.equal(getLavalinkNodes()[0].host, 'music.railway.internal');
        process.env.LAVALINK_NODES = 'invalid';
        assert.deepEqual(getLavalinkNodes(), []);
        process.env.LAVALINK_NODES = '[{"host":"music.example","password":"test","secure":false}]';
        assert.deepEqual(getLavalinkNodes(), []);
        process.env.LAVALINK_NODES = '[{"host":"music.example","password":"test"}]';
        assert.equal(getLavalinkNodes()[0].host, 'music.example');
        assert.equal(getLavalinkNodes()[0].secure, true);
    } finally {
        for (const key of Object.keys({ ...old, ...process.env }).filter(key => key.startsWith('LAVALINK_'))) {
            if (old[key] === undefined) delete process.env[key];
            else process.env[key] = old[key];
        }
    }
});

test('music service choices match search prefixes and links take precedence', () => {
    for (const { value, name } of play.data.toJSON().options[1].choices) {
        const result = parseMusicQuery(' song ', value);
        assert.ok(name.startsWith(result.service));
        assert.equal(result.query, 'song');
        assert.equal(result.source, value);
    }
    for (const host of ['youtu.be', 'music.youtube.com', 'www.youtube.com', 'open.spotify.com', 'soundcloud.com', 'on.soundcloud.com']) {
        const query = 'https://' + host + '/test';
        const result = parseMusicQuery(query, 'spsearch');
        assert.equal(result.query, query);
        assert.equal(result.source, undefined);
    }
    for (const invalid of ['  ', 'https://youtube.com.example.com/video', 'http://localhost/private', 'https://user@youtu.be/x']) {
        assert.throws(() => parseMusicQuery(invalid));
    }
});

test('play resolves before joining, queues a playlist once and enforces channel ownership', async () => {
    const guild = { id: 'test', members: { me: {} } };
    const voice = { id: 'voice', guild, permissionsFor: () => new PermissionsBitField(['Connect', 'Speak']) };
    const request = { user: { id: '1' }, guild, member: { voice: { channel: voice } }, channel: { id: 'chat' } };
    const queue = [];
    queue.add = track => queue.push(track);
    let starts = 0;
    const player = {
        queue, connected: true, voiceChannel: 'voice', setVolume() {},
        play() { starts++; this.playing = true; },
    };
    const riffy = {
        players: new Map(), nodeMap: new Map([['music', { connected: true }]]),
        createConnection() { this.players.set(guild.id, player); return player; },
        resolve: async () => ({ loadType: 'empty', tracks: [] }),
    };
    const link = 'https://open.spotify.com/playlist/example';
    await assert.rejects(playQuery({ riffy }, request, link), error => error.userMessage.includes('LavaSrc'));
    assert.equal(riffy.players.size, 0);
    riffy.resolve = async ({ query }) => {
        assert.equal(query, link);
        return { loadType: 'playlist', tracks: ['one', 'two', 'one'].map(uri => ({ info: { uri } })) };
    };
    await playQuery({ riffy }, request, link);
    assert.equal(queue.length, 2);
    assert.equal(queue[0].info.requester, request.user);
    assert.equal(starts, 1);
    player.voiceChannel = 'other';
    await assert.rejects(playQuery({ riffy }, request, link), /Wrong voice channel/);
    await assert.rejects(joinVoiceChannel({ riffy }, request), /Wrong voice channel/);
});

test('simultaneous moderation cases retain distinct IDs and history', async t => {
    const records = new Map();
    t.mock.method(db, 'get', async key => structuredClone(records.get(key) ?? null));
    t.mock.method(db, 'set', async (key, data) => records.set(key, structuredClone(data)));
    const guild = { id: 'guild' };
    const client = { db, guilds: { cache: new Map([[guild.id, guild]]) } };
    const ids = await Promise.all(Array.from({ length: 12 }, () =>
        logModerationAction({ client, guild, event: { action: 'Member Timed Out' } })
    ));
    assert.equal(new Set(ids).size, 12);
    assert.equal(records.get('moderation_cases_list_guild').length, 12);
});
