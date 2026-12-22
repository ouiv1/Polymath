import { test } from 'node:test';
import assert from 'node:assert/strict';
import alerts from '../src/commands/Community/modules/alerts.js';
import { alertsWebhook, deliver, pollAlerts, updateAlert } from '../src/services/alerts/index.js';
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
    assert.deepEqual(alerts.data.toJSON().options.map(item => item.name), ['set', 'remove', 'list']);
    const response = await alerts.execute({ guild: {}, memberPermissions: { has: () => false }, reply: x => x });
    assert.match(response.content, /Manage Server/);
    assert.equal(creatorId('tiktok', '@Alice'), 'alice');
    assert.equal(creatorId('youtube', youtube.creator), youtube.creator);
    assert.equal(creatorId('twitch', 'example.com/avatar'), null);
    assert.equal(watchLink(tiktok, { id: '1/hack', kind: 'live' }), null);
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
