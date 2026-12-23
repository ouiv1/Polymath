import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, MessageFlagsBitField } from 'discord.js';
import { clearText, rememberText, takeText } from '../src/services/deletedTextCache.js';
import onCreate from '../src/events/messageCreate.js';
import onUpdate from '../src/events/messageUpdate.js';

function fixture(t) {
  const logging = { enabled: true, deletedText: true, channels: { audit: 'audit' } };
  const guild = { id: 'guild', roles: { everyone: {} }, members: { me: {} }, channels: { cache: new Map() } };
  const audit = { guild, type: ChannelType.GuildText, permissionsFor: () => ({ has: () => false }) };
  guild.channels.cache.set('audit', audit);
  guild.channels.cache.set('other', audit);
  const message = {
    id: '123', author: { id: 'person', bot: true }, guild, channel: { id: 'source' },
    content: 'hello https://example.org/secret password=hidden',
    client: { guilds: { cache: new Map([[guild.id, guild]]) }, db: { get: async () => ({ logging }) } },
  };
  const partial = { ...message, author: null, content: null, partial: true };
  t.after(() => clearText(guild.id));
  return { logging, message, partial, audit };
}

test('an immediate partial deletion recovers redacted text once and preserves author identity', async t => {
  const { message, partial } = fixture(t);
  await onCreate.execute(message, message.client);
  const saved = await takeText(partial);
  assert.deepEqual(saved, { authorId: 'person', bot: true, text: 'hello [url] [redacted]', auditId: 'audit' });
  assert.equal(await takeText(partial), null);
  await rememberText({ ...message, content: 'a'.repeat(2000) });
  assert.equal((await takeText(partial)).text.length, 1500);
  await rememberText(message);
  assert.equal(await takeText(message), null);
  assert.equal(await takeText(partial), null);
});

test('an edit replaces the prior excerpt and cleared or partial content cannot replay it', async t => {
  const { message, partial } = fixture(t);
  await rememberText(message);
  await onUpdate.execute(message, { ...message, content: 'edited' });
  assert.equal((await takeText(partial)).text, 'edited');
  for (const edit of [{ ...message, content: '' }, partial]) {
    await rememberText(message);
    await onUpdate.execute(message, edit);
    assert.equal(await takeText(partial), null);
  }
});

test('capture and recovery require an opted-in private destination and allowed source', async t => {
  const { logging, message, partial, audit } = fixture(t);
  for (const options of [{ deletedText: false }, { enabled: false }, { enabledEvents: { 'message.*': false } },
    { ignore: { users: ['person'] } }, { ignore: { channels: ['source'] } }]) {
    const initial = structuredClone(logging);
    Object.assign(logging, options);
    await rememberText(message);
    for (const key of Object.keys(options)) logging[key] = initial[key];
    assert.equal(await takeText(partial), null);
    await rememberText(message);
    Object.assign(logging, options);
    assert.equal(await takeText(partial), null);
    for (const key of Object.keys(options)) logging[key] = initial[key];
  }
  for (const source of [{ channel: { id: 'source', nsfw: true } }, { flags: new MessageFlagsBitField('Ephemeral') }]) {
    await rememberText({ ...message, ...source });
    assert.equal(await takeText(partial), null);
  }
  await rememberText(message);
  logging.channels.audit = 'other';
  assert.equal(await takeText(partial), null);
  await rememberText(message);
  audit.permissionsFor = () => ({ has: () => true });
  assert.equal(await takeText(partial), null);
});

test('clear invalidates pending work, oldest entries are evicted and excerpts expire', async t => {
  const { message, partial } = fixture(t);
  const pending = rememberText(message);
  clearText(message.guild.id);
  await pending;
  assert.equal(await takeText(partial), null);
  await rememberText(message);
  for (let n = 0; n < 1000; n++) await rememberText({ ...message, id: 'other' + n });
  assert.equal(await takeText(partial), null);
  assert.ok(await takeText({ ...partial, id: 'other0' }));
  const later = Date.now() + 600001;
  t.mock.method(Date, 'now', () => later);
  assert.equal(await takeText({ ...partial, id: 'other999' }), null);
});
