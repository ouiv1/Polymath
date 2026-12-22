import { creatorId, platforms, twitch, watchLink, youtube } from './providers.js';

// Inspect the same events as polling without touching subscriptions or seen IDs.
// Leave YouTube's quota-limited search endpoint to the scheduled rotation.
export async function checkProvider({ platform, creator } = {}, kind) {
    if (!['youtube', 'twitch'].includes(platform) || !['live', 'video'].includes(kind)) {
        return { status: 'Choose a YouTube or Twitch stream or video.' };
    }
    const name = platforms[platform];
    const id = creatorId(platform, creator);
    if (!id) return { status: 'Enter a valid ' + name + ' creator.' };
    if (platform === 'twitch' && !(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET)) {
        return { status: 'Direct Twitch checks need TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET.' };
    }
    const feedOnly = platform === 'youtube' && !process.env.YOUTUBE_API_KEY;
    if (feedOnly && kind === 'live') {
        return { status: 'Direct YouTube live checks need YOUTUBE_API_KEY.' };
    }

    try {
        const events = await (platform === 'youtube' ? youtube(id) : twitch(id));
        // Both providers return videos oldest first.
        const event = events.findLast(item => item.kind === kind);
        if (!event) {
            if (platform === 'twitch') {
                return { status: kind === 'live' ? 'Twitch reports this channel is offline.'
                    : 'Twitch returned no recent public videos outside the active stream.' };
            }
            return { status: kind === 'live'
                ? 'No live stream found in the YouTube feed. Some broadcasts only appear in scheduled live searches.'
                : 'No matching recent uploads found in the YouTube feed.' };
        }
        if (!watchLink({ platform, creator: id }, event) || (event.title != null && typeof event.title !== 'string')) {
            return { status: name + ' returned an invalid event.' };
        }
        if (feedOnly) {
            return { status: 'Found a YouTube feed item. Without YOUTUBE_API_KEY it could also be a broadcast.', event };
        }
        return { status: name + (kind === 'live' ? ' confirmed a live stream.' : ' returned a recent video.'), event };
    } catch (error) {
        if (platform === 'twitch' && error?.message === 'Unknown Twitch login') {
            return { status: 'Twitch could not find this channel. Check the login.' };
        }
        if (platform === 'youtube' && error?.cause === 404) {
            return { status: 'YouTube could not find this feed. Check the channel ID.' };
        }
        // Keep request details, credentials and raw provider errors out of Discord.
        const code = Number.isInteger(error?.cause) ? ' (HTTP ' + error.cause + ')' : '';
        return { status: name + ' check failed' + code + '. Check credentials and provider availability.' };
    }
}
