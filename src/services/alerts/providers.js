// Fetch only from fixed provider endpoints. No URLs from the command, relay or
// provider are ever requested or used as announcement destinations.
export const platforms = { youtube: 'YouTube', twitch: 'Twitch', tiktok: 'TikTok' };

export function creatorId(platform, input) {
    if (typeof input !== 'string') return null;
    const value = input.trim();
    if (platform === 'youtube') return /^UC[\w-]{22}$/.test(value) ? value : null;
    const user = value.replace(/^@/, '').toLowerCase();
    if (platform === 'twitch' && /^\w{1,25}$/.test(user)) return user;
    if (platform === 'tiktok' && /^(?!.*\.\.)(?!.*\.$)[\w.]{1,24}$/.test(user)) return user;
    return null;
}

export function watchLink({ platform, creator }, { kind, id }) {
    if (!creatorId(platform, creator) || typeof id !== 'string') return null;
    if (platform === 'youtube') {
        return /^[\w-]{11}$/.test(id) ? 'https://www.youtube.com/watch?v=' + id : null;
    }
    if (!/^\d{1,24}$/.test(id)) return null;
    if (platform === 'twitch') {
        return 'https://www.twitch.tv/' + (kind === 'live' ? creator : 'videos/' + id);
    }
    return 'https://www.tiktok.com/@' + creator + (kind === 'live' ? '/live' : '/video/' + id);
}

async function request(url, init = {}) {
    const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Provider HTTP ' + response.status, { cause: response.status });
    return response;
}

// YouTube's public Atom feed uses a fixed entry structure. Extract only these
// tags and ignore all HTML, media URLs, entity declarations and descriptions.
export function readFeed(xml, creator) {
    if (!xml.includes('</feed>')) throw new Error('Invalid YouTube feed');
    const videos = [];
    for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
        if (!entry.includes('<yt:channelId>' + creator + '</yt:channelId>')) continue;
        const id = entry.match(/<yt:videoId>([\w-]{11})<\/yt:videoId>/)?.[1];
        if (!id) continue;
        const title = entry.match(/<title>([^<]*)<\/title>/)?.[1] ?? '';
        videos.push({
            id, kind: 'video', published: Date.parse(entry.match(/<published>([^<]+)<\/published>/)?.[1]),
            title: title.replaceAll('&quot;', '"').replaceAll('&apos;', "'")
                .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'),
            name: entry.match(/<name>([^<]+)<\/name>/)?.[1],
        });
    }
    return videos.reverse();
}

async function youtubeApi(method, params) {
    const url = new URL('https://www.googleapis.com/youtube/v3/' + method);
    url.search = new URLSearchParams({ part: 'snippet', ...params });
    const response = await request(url, { headers: { 'X-Goog-Api-Key': process.env.YOUTUBE_API_KEY } });
    return (await response.json()).items;
}

export async function youtube(creator) {
    const response = await request('https://www.youtube.com/feeds/videos.xml?channel_id=' + creator);
    const feed = readFeed(await response.text(), creator);
    if (!feed.length || !process.env.YOUTUBE_API_KEY) return feed;
    const items = await youtubeApi('videos', { id: feed.map(item => item.id).join(',') });
    return feed.flatMap(video => {
        const snippet = items.find(item => item.id === video.id)?.snippet;
        if (!snippet || snippet.liveBroadcastContent === 'upcoming') return [];
        return [{ ...video, kind: snippet.liveBroadcastContent === 'live' ? 'live' : 'video' }];
    });
}

// Some ongoing live broadcasts aren't in the uploads feed. Search is subject
// to a separate daily quota, so rotate across creators in the scheduler.
export async function searchLive(creator) {
    const items = await youtubeApi('search', { channelId: creator, type: 'video', eventType: 'live' });
    return items.filter(item => item.snippet.channelId === creator).map(item => ({
        kind: 'live', id: item.id.videoId, title: item.snippet.title, name: item.snippet.channelTitle,
    }));
}

let twitchToken;
async function helix(method, params) {
    const clientId = process.env.TWITCH_CLIENT_ID;
    if (!twitchToken || twitchToken.expires <= Date.now()) {
        const response = await request('https://id.twitch.tv/oauth2/token', {
            method: 'POST',
            body: new URLSearchParams({
                client_id: clientId, client_secret: process.env.TWITCH_CLIENT_SECRET,
                grant_type: 'client_credentials',
            }),
        });
        const auth = await response.json();
        twitchToken = { token: auth.access_token, expires: Date.now() + (auth.expires_in - 60) * 1000 };
    }
    try {
        const response = await request('https://api.twitch.tv/helix/' + method + '?' + new URLSearchParams(params), {
            headers: { 'Client-Id': clientId, Authorization: 'Bearer ' + twitchToken.token },
        });
        return (await response.json()).data;
    } catch (error) {
        if (error.cause === 401) twitchToken = null;
        throw error;
    }
}

export async function twitch(creator) {
    const [user] = await helix('users', { login: creator });
    if (!user) throw new Error('Unknown Twitch login');
    const [stream] = await helix('streams', { user_id: user.id });
    const videos = await helix('videos', { user_id: user.id, sort: 'time', first: '10' });
    const events = videos.filter(video => !stream || video.stream_id !== stream.id)
        .reverse().map(video => ({
            kind: 'video', id: video.id, title: video.title, published: Date.parse(video.published_at),
        }));
    if (stream) events.push({ kind: 'live', id: stream.id, title: stream.title });
    return events;
}
