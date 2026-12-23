import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';
import { clearImages, imageCount, rememberImages, takeImages } from '../src/services/deletedImageCache.js';

const gif = Buffer.from('GIF89a');
function file(id, options = {}) {
  return {
    id, name: 'private.gif', contentType: 'image/gif', size: gif.length,
    url: `https://cdn.discordapp.com/attachments/123/${id}/private.gif`, ...options,
  };
}

function setup(t) {
  const logging = { enabled: true, deletedImages: true, channels: { audit: 'audit' } };
  const guild = { id: 'guild', roles: { everyone: {} }, channels: { cache: new Map() } };
  const audit = { id: 'audit', guild, type: ChannelType.GuildText, permissionsFor: () => ({ has: () => false }) };
  guild.channels.cache.set('audit', audit);
  const message = {
    id: '123', guild, author: { id: 'member', bot: true }, channel: { id: 'general' },
    client: { db: { get: async () => ({ logging }) } },
    attachments: new Map([['1', file('1', { spoiler: true })]]),
  };
  const download = t.mock.method(globalThis, 'fetch', async () => new Response(gif));
  t.after(() => clearImages(guild.id));
  return { message, logging, audit, download };
}

test('deletion while capture is pending consumes a bot attachment once and preserves spoilers', async t => {
  const { message, download } = setup(t);
  const pending = rememberImages(message);
  const deleted = { ...message, partial: true, author: null, attachments: new Map() };
  assert.deepEqual(await takeImages(deleted), [{ name: 'SPOILER_deletion-123-1.gif', attachment: gif }]);
  await pending;
  assert.deepEqual(await takeImages(deleted), []);
  assert.equal(download.mock.callCount(), 1);
  assert.equal(download.mock.calls[0].arguments[1].redirect, 'error');
});

test('no downloads without permission, opt-in, eligible event, private audit and allowed source', async t => {
  const { message, logging, audit, download } = setup(t);
  for (const channel of [{ id: 'audit' }, { id: 'x', nsfw: true }, { id: 'x', parent: { nsfw: true } }]) {
    await rememberImages({ ...message, channel });
  }
  await rememberImages({ ...message, guild: null });
  for (const options of [
    { deletedImages: false }, { enabled: false }, { ignore: { users: ['member'] } },
    { ignore: { channels: ['general'] } }, { enabledEvents: { 'message.*': false } },
  ]) {
    await rememberImages({ ...message, client: { db: { get: async () => ({ logging: { ...logging, ...options } }) } } });
  }
  audit.permissionsFor = () => ({ has: () => true });
  await rememberImages(message);
  assert.equal(download.mock.callCount(), 0);
});

test('ignore changes, edits, opt-out, expiry and clearing prevent later recovery', async t => {
  const { message, logging } = setup(t);
  await rememberImages(message);
  logging.ignore = { users: ['member'] };
  assert.deepEqual(await takeImages({ ...message, partial: true, author: null }), []);
  logging.ignore = {};
  await rememberImages(message);
  assert.deepEqual(await takeImages({ ...message, attachments: new Map() }), []);
  await rememberImages(message);
  logging.deletedImages = false;
  assert.deepEqual(await takeImages(message), []);
  logging.deletedImages = true;
  const pending = rememberImages(message);
  clearImages(message.guild.id);
  await pending;
  assert.deepEqual(await takeImages(message), []);
  await rememberImages(message);
  const later = Date.now() + 600_001;
  t.mock.method(Date, 'now', () => later);
  assert.deepEqual(await takeImages(message), []);
});

test('capture skips large or untrusted files, caps downloads at three and checks image bytes', async t => {
  const { message, download } = setup(t);
  message.attachments = [
    file('1', { url: 'https://untrusted.invalid/secret.gif' }),
    file('2', { size: 2 * 1024 * 1024 + 1 }),
    file('3', { ephemeral: true }), file('4'), file('5'), file('6'), file('7'),
  ];
  download.mock.mockImplementationOnce(async () => new Response(Buffer.from('broken')));
  assert.equal(imageCount(message), 5);
  await rememberImages(message);
  assert.equal(download.mock.callCount(), 3);
  assert.equal((await takeImages(message)).length, 2);
});

test('in-flight bytes remain reserved even when an administrator clears the cache', async t => {
  const { message, download } = setup(t);
  const gate = Promise.withResolvers();
  download.mock.mockImplementation(async () => {
    await gate.promise;
    return new Response(null, { status: 404 });
  });
  const size = 2 * 1024 * 1024;
  message.attachments = [file('1', { size }), file('2', { size }), file('3', { size })];
  const pending = Array.from({ length: 5 }, (_, n) => rememberImages({ ...message, id: String(n) }));
  await new Promise(resolve => setImmediate(resolve));
  clearImages(message.guild.id);
  try {
    await rememberImages(message);
    assert.equal(download.mock.callCount(), 15);
  } finally {
    gate.resolve();
    await Promise.all(pending);
  }
  await rememberImages(message);
  assert.equal(download.mock.callCount(), 18);
  assert.deepEqual(await takeImages(message), []);
});
