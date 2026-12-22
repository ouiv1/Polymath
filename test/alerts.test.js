import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags, PermissionsBitField } from 'discord.js';
import alerts from '../src/commands/Community/modules/alerts.js';
import { alertsWebhook, deliver, listAlerts, pollAlerts, updateAlert } from '../src/services/alerts/index.js';
import { creatorId, watchLink } from '../src/services/alerts/providers.js';

const guildId = '123456789012345678';
const settings = { channelId: 'channel', events: 'both' };
const youtube = { platform: 'youtube', creator: 'UC' + 'X'.repeat(22) };
const tiktok = { platform: 'tiktok', creator: 'alice' };

function fixture() {
    const db = new Map();
    const sent = [];
    const channel = { isSendable: () => true, send: payload => sent.push(payload) };
    const guild = { channels: { cache: new Map([['channel', channel]]) } };
    const client = {
        guilds: { cache: new Map([[guildId, guild]]) },
        db: { get: (key, fallback) => db.get(key) ?? fallback, set: (key, value) => db.set(key, value) },
        isReady: () => true,
    };
    return { sent, channel, client };
}

function commandFixture() {
    const { sent, channel, client } = fixture();
    const guild = client.guilds.cache.get(guildId);
    const member = { guild, id: 'manager', permissions: new PermissionsBitField(['ManageGuild', 'ViewChannel', 'SendMessages', 'MentionEveryone']) };
    const bot = { guild, id: 'bot', permissions: new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks', 'MentionEveryone']) };
    const role = { guild, id: '123456789012345679', mentionable: true };
    Object.assign(guild, { id: guildId, members: { me: bot }, roles: { cache: new Map([[role.id, role]]) } });
    Object.assign(channel, { id: settings.channelId, guild, guildId, permissionsFor: actor => actor.permissions });
    async function run(action, values) {
        let response;
        await alerts.execute({
            guildId, guild, client, member, memberPermissions: member.permissions, user: { id: member.id }, channel,
            options: {
                getSubcommand: () => action,
                getString: key => values[key] ?? null,
                getChannel: key => values[key] ?? null,
                getRole: key => values[key] ?? null,
            },
            deferReply: async options => assert.equal(options.flags, MessageFlags.Ephemeral),
            editReply: async payload => { response = payload; },
        });
        return response;
    }
    return { sent, client, channel, member, bot, guild, role, run };
}

function environment(t, fields) {
    for (const [key, value] of Object.entries(fields)) {
        const original = process.env[key];
        t.after(() => {
            if (original === undefined) delete process.env[key];
            else process.env[key] = original;
        });
        process.env[key] = value;
    }
}

test('alerts commands serialize and require Manage Server even in a shared group', async () => {
    const commands = alerts.data.toJSON().options;
    assert.deepEqual(commands.map(item => item.name), ['set', 'remove', 'list', 'test']);
    for (const option of ['live_ping', 'video_ping', 'live_role', 'video_role']) {
        assert.ok(commands[0].options.some(item => item.name === option));
    }
    const response = await alerts.execute({ guild: {}, memberPermissions: { has: () => false }, reply: x => x });
    assert.match(response.content, /Manage Server/);
    assert.equal(creatorId('tiktok', '@Alice'), 'alice');
    assert.equal(creatorId('youtube', youtube.creator), youtube.creator);
    assert.equal(creatorId('twitch', 'example.com/avatar'), null);
    assert.equal(watchLink(tiktok, { id: '1/hack', kind: 'live' }), null);
});

test('live and video audiences can be edited independently without replaying events', async () => {
    const { run, channel, client, role, sent } = commandFixture();
    await run('set', { ...youtube, channel, live_role: role, video_ping: 'here' });
    const live = { kind: 'live', id: 'abcdefghijk', title: '@everyone <@123456789012345678>' };
    await deliver(client, guildId, youtube, live);
    await deliver(client, guildId, youtube, { kind: 'video', id: '12345678901', title: '@everyone' });
    assert.equal(sent[0].content, '<@&' + role.id + '>');
    assert.deepEqual(sent[0].allowedMentions, { parse: [], roles: [role.id] });
    assert.equal(sent[1].content, '@here');
    assert.deepEqual(sent[1].allowedMentions, { parse: ['everyone'] });

    const [before] = structuredClone(await listAlerts(client, guildId));
    await run('set', { ...youtube, video_ping: 'everyone' });
    const [after] = await listAlerts(client, guildId);
    assert.deepEqual(after, { ...before, livePing: role.id, videoPing: 'everyone' });
    assert.equal(await deliver(client, guildId, youtube, live), 'duplicate');
    await deliver(client, guildId, youtube, { kind: 'video', id: '23456789012' });
    assert.equal(sent[2].content, '@everyone');
    await run('set', { ...youtube, video_ping: 'none' });
    await deliver(client, guildId, youtube, { kind: 'video', id: '34567890123' });
    assert.ok(!sent[3].content);
    assert.deepEqual(sent[3].allowedMentions, { parse: [] });
});

test('conflicting options and missing destination permissions cannot add a ping', async () => {
    const { run, client, channel, member, bot, role, guild } = commandFixture();
    await run('set', { ...youtube, channel, live_role: role, live_ping: 'here' });
    member.permissions.remove('MentionEveryone');
    await run('set', { ...youtube, channel, video_ping: 'everyone' });
    member.permissions.add('MentionEveryone');
    bot.permissions.remove('MentionEveryone');
    await run('set', { ...youtube, channel, live_ping: 'here' });
    assert.deepEqual(await listAlerts(client, guildId), []);

    bot.permissions.add('MentionEveryone');
    await run('set', { ...youtube, channel, live_ping: 'here' });
    const restricted = {
        ...channel, id: 'restricted',
        permissionsFor: actor => actor === member ? new PermissionsBitField(['ViewChannel', 'SendMessages']) : bot.permissions,
    };
    guild.channels.cache.set(restricted.id, restricted);
    await run('set', { ...youtube, channel: restricted });
    assert.equal((await listAlerts(client, guildId))[0].channelId, channel.id);
});

test('deleted roles and lost bot permissions fall back to an announcement with no ping', async () => {
    const { client, guild, bot, sent, role } = commandFixture();
    await updateAlert(client, guildId, youtube, { ...settings, livePing: 'everyone', videoPing: role.id });
    guild.roles.cache.delete(role.id);
    bot.permissions.remove('MentionEveryone');
    await deliver(client, guildId, youtube, { kind: 'video', id: 'abcdefghijk' });
    await deliver(client, guildId, youtube, { kind: 'live', id: '12345678901' });
    assert.equal(sent.length, 2);
    for (const payload of sent) {
        assert.ok(!payload.content);
        assert.deepEqual(payload.allowedMentions, { parse: [] });
    }
});

test('default YouTube and Twitch samples preview both event types without fetching, posting or saving', async t => {
    const { run, client, sent } = commandFixture();
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected provider request'));
    for (const platform of ['youtube', 'twitch']) {
        for (const event of ['live', 'video']) {
            const preview = await run('test', { platform, event });
            const embed = preview.embeds[0].toJSON();
            assert.match(JSON.stringify(embed), /test/i);
            assert.match(embed.title, event === 'live' ? /live/i : /video/i);
        }
    }
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(sent.length, 0);
    assert.deepEqual(await listAlerts(client, guildId), []);
});

test('test posts are silent unless explicitly pinging a saved audience and never consume event IDs', async () => {
    const { run, client, sent, member, guild, channel } = commandFixture();
    await updateAlert(client, guildId, youtube, { ...settings, livePing: 'here' });
    const original = structuredClone(await listAlerts(client, guildId));
    const request = { ...youtube, event: 'live' };
    await run('test', { ...request, mode: 'post' });
    assert.match(JSON.stringify(sent[0].embeds[0].toJSON()), /test/i);
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
    await run('test', { ...request, mode: 'ping' });
    assert.equal(sent[1].content, '@here');
    assert.deepEqual(sent[1].allowedMentions, { parse: ['everyone'] });

    const other = { ...channel, id: 'other' };
    guild.channels.cache.set(other.id, other);
    await run('test', { ...request, mode: 'ping', channel: other });
    member.permissions.remove('MentionEveryone');
    await run('test', { ...request, mode: 'ping' });
    member.permissions.remove('SendMessages');
    await run('test', { ...request, mode: 'post' });
    member.permissions.add('SendMessages');
    client.isSecurityLocked = () => true;
    await run('test', { ...request, mode: 'post' });
    assert.equal(sent.length, 2);
    assert.deepEqual(await listAlerts(client, guildId), original);
});

test('Twitch settings and private samples work before credentials are available', async t => {
    environment(t, { TWITCH_CLIENT_ID: '', TWITCH_CLIENT_SECRET: '', ALERTS_WEBHOOK_SECRET: '' });
    const { run, channel, client, role, sent, member } = commandFixture();
    const source = { platform: 'twitch', creator: 'alice' };
    const result = await run('set', { ...source, channel, live_role: role, video_ping: 'everyone', events: 'live' });
    assert.match(result, /Inactive.*TWITCH_CLIENT_ID/);
    const preview = await run('test', { ...source, event: 'video' });
    assert.match(preview.embeds[0].toJSON().description, /@everyone.*\n.*disabled/);
    const list = await run('list', {});
    const field = list.embeds[0].toJSON().fields[0];
    assert.ok(field.value.includes('<@&' + role.id + '>') && field.value.includes('@everyone'));
    assert.deepEqual(list.allowedMentions, { parse: [] });
    const choices = await alerts.autocomplete({
        client, guildId, guild: member.guild, memberPermissions: member.permissions,
        options: { getString: () => 'twitch', getFocused: () => '@AL' }, respond: items => items,
    });
    assert.deepEqual(choices, [{ name: 'Twitch · alice', value: 'alice' }]);
    await run('test', { ...source, mode: 'ping', event: 'video' });
    assert.equal(sent.length, 0);
});

test('private checks use provider results and never claim or announce the matching event', async t => {
    environment(t, { YOUTUBE_API_KEY: '' });
    const { run, sent, client } = commandFixture();
    await updateAlert(client, guildId, youtube, { ...settings, videoPing: 'everyone' });
    const event = { kind: 'video', id: 'abcdefghijk' };
    t.mock.method(globalThis, 'fetch', async () => new Response(
        '<feed><entry><yt:channelId>' + youtube.creator + '</yt:channelId><yt:videoId>' + event.id
        + '</yt:videoId><published>2099-01-01T12:00:00Z</published></entry></feed>'));
    const response = await run('test', { ...youtube, mode: 'check', event: 'video' });
    assert.equal(response.embeds[0].toJSON().url, watchLink(youtube, event));
    assert.deepEqual(response.allowedMentions, { parse: [] });
    assert.equal(sent.length, 0);
    assert.equal(await deliver(client, guildId, youtube, event), 'sent');
    assert.equal(sent[0].content, '@everyone');
});

test('moving an alert rechecks the saved broadcast in the new channel', async () => {
    const { run, channel, member, client } = commandFixture();
    await run('set', { ...youtube, channel, video_ping: 'here' });
    const other = { ...channel, id: 'other', permissionsFor: actor =>
        actor === member ? new PermissionsBitField(['ViewChannel', 'SendMessages']) : actor.permissions };
    await run('set', { ...youtube, channel: other });
    assert.equal((await listAlerts(client, guildId))[0].channelId, channel.id);
    await run('set', { ...youtube, channel: other, video_ping: 'none' });
    assert.equal((await listAlerts(client, guildId))[0].channelId, other.id);
});

test('set requires access to the destination and public feed polling works without a key', async t => {
    const { client, sent, channel } = fixture();
    environment(t, { YOUTUBE_API_KEY: '', ALERTS_WEBHOOK_SECRET: '' });
    const me = {};
    const interaction = {
        client, guildId, guild: { members: { me } }, member: {}, memberPermissions: { has: () => true },
        options: {
            getSubcommand: () => 'set',
            getString: key => youtube[key],
            getChannel: () => channel,
            getRole: () => null,
        },
        deferReply: async () => {}, editReply: value => value,
    };
    channel.guildId = guildId;
    channel.id = settings.channelId;
    channel.permissionsFor = member => ({ has: () => member !== me });
    assert.match(await alerts.execute(interaction), /Embed Links/);
    channel.permissionsFor = () => ({ has: () => true });
    assert.match(await alerts.execute(interaction), /Uploads only/);
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(
        '<feed><entry><yt:channelId>' + youtube.creator + '</yt:channelId><yt:videoId>abcdefghijk</yt:videoId>'
        + '<published>2099-01-01T12:00:00Z</published></entry></feed>'));
    await pollAlerts(client, 0);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].embeds[0].toJSON().url, 'https://www.youtube.com/watch?v=abcdefghijk');
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
});

test('webhook accepts only authenticated events matching an existing subscription', async t => {
    const { client, sent } = fixture();
    const secret = 'a'.repeat(32);
    environment(t, { ALERTS_WEBHOOK_SECRET: secret });
    const event = { guildId, ...tiktok, kind: 'video', id: '1234', title: 'New video' };
    const relay = (body, token = secret) => alertsWebhook({
        headers: { authorization: 'Bearer ' + token }, body,
    }, { sendStatus: status => status }, client);
    assert.equal(await relay(event, 'b'.repeat(32)), 401);
    assert.equal(await relay(event), 404);
    await updateAlert(client, guildId, tiktok, settings);
    assert.equal(await relay({ ...event, channelId: 'channel' }), 400);
    assert.equal(await relay({ ...event, videoPing: 'everyone' }), 400);
    assert.equal(await relay({ ...event, title: 'https://example.org' }), 400);
    assert.equal(await relay({ ...event, id: '12/34' }), 400);
    assert.equal(await relay({ ...event, creator: 'other' }), 404);
    assert.deepEqual(await Promise.all([relay(event), relay(event)]), [204, 204]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].embeds[0].toJSON().url, 'https://www.tiktok.com/@alice/video/1234');
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
    await updateAlert(client, guildId, tiktok, { ...settings, events: 'live' });
    assert.equal(await relay({ ...event, id: '111' }), 404);
    assert.equal(await relay({ ...event, kind: 'live' }), 204);
    assert.equal(sent[1].embeds[0].toJSON().url, 'https://www.tiktok.com/@alice/live');
    await updateAlert(client, guildId, tiktok, null);
    assert.equal(await relay(event), 404);
});

test('failed Discord sends can be retried and old uploads stay quiet', async () => {
    const { client, sent, channel } = fixture();
    await updateAlert(client, guildId, youtube, settings);
    const event = { id: 'abcdefghijk', kind: 'video', published: 0 };
    assert.equal(await deliver(client, guildId, youtube, event), 'old');
    event.published = Date.now() + 10000;
    const send = channel.send;
    channel.send = () => { throw new Error('mock failure'); };
    await assert.rejects(deliver(client, guildId, youtube, event), /mock failure/);
    channel.send = send;
    assert.equal(await deliver(client, guildId, youtube, event), 'sent');
    assert.equal(await deliver(client, guildId, youtube, event), 'duplicate');
    assert.equal(sent.length, 1);
});

test('security lock pauses polling and relay delivery without consuming event IDs', async t => {
    const { client, sent } = fixture();
    const secret = 'a'.repeat(32);
    environment(t, { ALERTS_WEBHOOK_SECRET: secret });
    await updateAlert(client, guildId, youtube, settings);
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected poll'); });
    client.isSecurityLocked = async id => id === guildId;
    await pollAlerts(client, 0);
    assert.equal(fetch.mock.callCount(), 0);
    const body = { ...youtube, guildId, kind: 'live', id: 'abcdefghijk' };
    const submit = () => alertsWebhook({ headers: { authorization: 'Bearer ' + secret }, body },
        { sendStatus: status => status }, client);
    assert.equal(await submit(), 503);
    assert.equal(sent.length, 0);
    client.isSecurityLocked = async () => false;
    assert.equal(await submit(), 204);
    assert.equal(sent.length, 1);
});

test('YouTube ignores upcoming broadcasts, detects live, and filters repeated feed items', async t => {
    const { client, sent } = fixture();
    await updateAlert(client, guildId, youtube, settings);
    environment(t, { YOUTUBE_API_KEY: 'fake' });
    const ids = ['abcdefghijk', '12345678901', '01234567890'];
    const feed = ids.map(id => '<entry><yt:channelId>' + youtube.creator + '</yt:channelId><yt:videoId>'
        + id + '</yt:videoId><title>Test &amp; test</title><published>2099-01-01T12:00:00Z</published></entry>');
    t.mock.method(globalThis, 'fetch', async url => {
        if (String(url).includes('/feeds/')) return new Response('<feed>' + feed.join('') + '</feed>');
        if (String(url).includes('/search')) return Response.json({ items: [{
            id: { videoId: ids[0] }, snippet: { channelId: youtube.creator, title: 'Now live' },
        }] });
        return Response.json({ items: ids.map((id, i) => ({
            id, snippet: { liveBroadcastContent: ['live', 'upcoming', 'none'][i] },
        })) });
    });
    await pollAlerts(client, 0);
    await pollAlerts(client);
    assert.equal(sent.length, 2);
    assert.match(sent[0].embeds[0].toJSON().title, /Live now/);
    assert.match(sent[1].embeds[0].toJSON().title, /Test & test/);
});

test('Twitch public videos and streams are distinct, with active archives suppressed', async t => {
    const { client, sent } = fixture();
    await updateAlert(client, guildId, { platform: 'twitch', creator: 'alice' }, settings);
    environment(t, { TWITCH_CLIENT_ID: 'fake', TWITCH_CLIENT_SECRET: 'fake' });
    t.mock.method(globalThis, 'fetch', async url => {
        const path = new URL(url).pathname;
        if (path === '/oauth2/token') return Response.json({ access_token: 'test', expires_in: 3600 });
        const data = {
            '/helix/users': [{ id: '1' }],
            '/helix/streams': [{ id: '22', title: 'Live' }],
            '/helix/videos': ['11', '22'].map(id => ({ id, stream_id: id, published_at: '2099-01-01T12:00:00Z' })),
        };
        return Response.json({ data: data[path] });
    });
    await pollAlerts(client);
    await pollAlerts(client);
    assert.deepEqual(sent.map(send => send.embeds[0].toJSON().url), [
        'https://www.twitch.tv/videos/11', 'https://www.twitch.tv/alice',
    ]);
});
