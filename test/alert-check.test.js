import test from 'node:test';
import assert from 'node:assert/strict';
import { checkProvider } from '../src/services/alerts/check.js';
import { watchLink } from '../src/services/alerts/providers.js';

const yt = { platform: 'youtube', creator: 'UC' + 'a'.repeat(22) };
const tw = { platform: 'twitch', creator: 'alice' };

function credentials(t, enabled = true) {
    for (const key of ['YOUTUBE_API_KEY', 'TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET']) {
        const previous = process.env[key];
        process.env[key] = enabled ? 'fake' : '';
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
    }
}

function feed(...ids) {
    return new Response('<feed>' + ids.map(id =>
        '<entry><yt:channelId>' + yt.creator + '</yt:channelId><yt:videoId>' + id
        + '</yt:videoId><published>2025-01-01T00:00:00Z</published></entry>').join('') + '</feed>');
}

test('provider checks reject invalid input and missing credentials before network access', async t => {
    credentials(t, false);
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request'); });
    assert.match((await checkProvider(yt, 'live')).status, /YOUTUBE_API_KEY/);
    assert.match((await checkProvider(tw, 'video')).status, /TWITCH_CLIENT_ID/);
    assert.match((await checkProvider({ ...tw, creator: 'example.org/path' }, 'live')).status, /valid/);
    assert.match((await checkProvider(yt, 'unknown')).status, /Choose/);
    assert.equal(fetch.mock.callCount(), 0);
});

test('YouTube checks distinguish feed-only results, live streams, upcoming items and videos without live search', async t => {
    credentials(t, false);
    const ids = ['abcdefghijk', '12345678901', '01234567890', 'xyz12345678'];
    const paths = [];
    t.mock.method(globalThis, 'fetch', async url => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === '/feeds/videos.xml') return feed(...ids);
        return Response.json({ items: ids.map((id, i) => ({
            id, snippet: { liveBroadcastContent: ['live', 'upcoming', 'none', 'none'][i] },
        })) });
    });
    const result = await checkProvider(yt, 'video');
    assert.match(result.status, /feed item/);
    assert.equal(result.event.id, ids[0]);
    assert.deepEqual(paths, ['/feeds/videos.xml']);
    process.env.YOUTUBE_API_KEY = 'fake';
    assert.equal((await checkProvider(yt, 'live')).event.id, ids[0]);
    assert.equal((await checkProvider(yt, 'video')).event.id, ids[2]);
    assert.deepEqual([...new Set(paths)], ['/feeds/videos.xml', '/youtube/v3/videos']);
});

test('empty YouTube feeds do not imply the creator is offline or provide a fake event', async t => {
    credentials(t);
    t.mock.method(globalThis, 'fetch', async () => feed());
    const result = await checkProvider(yt, 'live');
    assert.equal(result.event, undefined);
    assert.match(result.status, /scheduled live searches/);
    assert.match((await checkProvider(yt, 'video')).status, /No matching/);
});

test('Twitch checks select a stream or latest video and distinguish offline, missing and invalid responses', async t => {
    credentials(t);
    const data = {
        '/helix/users': [{ id: '1' }],
        '/helix/streams': [{ id: '22' }],
        '/helix/videos': ['22', '11', '10'].map(id => ({ id, stream_id: id, published_at: '2025-01-01T00:00:00Z' })),
    };
    t.mock.method(globalThis, 'fetch', async url => {
        const path = new URL(url).pathname;
        if (path === '/oauth2/token') return Response.json({ access_token: 'test', expires_in: 3600 });
        return Response.json({ data: data[path] });
    });
    assert.equal((await checkProvider(tw, 'live')).event.id, '22');
    assert.equal(watchLink(tw, (await checkProvider(tw, 'video')).event), 'https://www.twitch.tv/videos/11');
    data['/helix/streams'] = [];
    assert.match((await checkProvider(tw, 'live')).status, /offline/);
    data['/helix/videos'] = [{ id: '1/redirect' }];
    assert.equal((await checkProvider(tw, 'video')).event, undefined);
    data['/helix/users'] = [];
    assert.match((await checkProvider(tw, 'live')).status, /could not find/);
});

test('provider checks never pass request errors to Discord', async t => {
    credentials(t);
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('secret URL', { cause: 403 }); });
    const { status, event } = await checkProvider(yt, 'live');
    assert.match(status, /HTTP 403/);
    assert.doesNotMatch(status, /secret/);
    assert.equal(event, undefined);
});
