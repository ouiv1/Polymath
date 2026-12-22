// The bot validates deployment variables at import time. Tests use mock clients.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'error';
process.env.DISCORD_TOKEN = 'offline-test';
process.env.CLIENT_ID = '123456789012345678';
