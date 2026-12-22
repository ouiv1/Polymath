// The bot validates deployment variables at import time. Tests use mock clients.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'error';
process.env.DISCORD_TOKEN = 'offline-test';
process.env.CLIENT_ID = '123456789012345678';
for (const key of ['ALERTS_WEBHOOK_SECRET', 'TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'YOUTUBE_API_KEY']) {
    delete process.env[key];
}
