import test from 'node:test';
import assert from 'node:assert/strict';
import { Events } from 'discord.js';
import onDelete from '../src/events/messageDelete.js';
import onBulkDelete from '../src/events/messageDeleteBulk.js';
import { getReactionRoleKey, getVideoSignupKey } from '../src/utils/database/keys.js';

const guildId = '123456789012345678';
const first = '123456789012345679';
const second = '123456789012345680';
const signupKey = id => getVideoSignupKey(guildId, id);

function fixture() {
  const deleted = [];
  const reads = [];
  const guild = { id: guildId };
  const client = {
    user: { id: 'bot', bot: true },
    guilds: { cache: new Map([[guildId, guild]]) },
    db: {
      get: async key => { reads.push(key); return null; },
      delete: async key => { deleted.push(key); return true; },
    },
  };
  const message = {
    client, guild, id: first, author: client.user, channel: { id: 'channel' },
    components: [{ components: [{ customId: 'video_signup:join' }] }],
  };
  return { client, message, deleted, reads };
}

test('deleting a Polymath signup post removes only its own signup record', async () => {
  assert.equal(onDelete.name, Events.MessageDelete);
  const { message, deleted } = fixture();
  await onDelete.execute(message);
  assert.deepEqual(deleted, [signupKey(first)]);
});

test('other bots, unrelated buttons and direct messages skip signup storage', async () => {
  const { message, deleted, reads } = fixture();
  await onDelete.execute({ ...message, author: { id: 'other', bot: true } });
  await onDelete.execute({ ...message, components: [{ components: [{ customId: 'video_signup_other' }] }] });
  await onDelete.execute({ ...message, guild: null });
  assert.deepEqual(deleted, []);
  assert.deepEqual(reads, [getReactionRoleKey(guildId, first), getReactionRoleKey(guildId, first)]);
});

test('bulk deletion cleans signup posts and guild partials without querying unrelated messages', async () => {
  assert.equal(onBulkDelete.name, Events.MessageBulkDelete);
  const { message, deleted, reads } = fixture();
  await onBulkDelete.execute(new Map([
    [first, message],
    [second, { ...message, id: second, author: null, partial: true, components: [] }],
    ['other', { ...message, id: 'other', author: { id: 'other' } }],
    ['plain', { ...message, id: 'plain', components: [] }],
  ]));
  assert.deepEqual(deleted, [signupKey(first), signupKey(second)]);
  assert.deepEqual(reads, []);
});

test('a signup cleanup failure leaves reaction role cleanup and subsequent deletions working', async () => {
  const { client, message, deleted } = fixture();
  const roleKey = getReactionRoleKey(guildId, first);
  client.db.get = async key => key === roleKey ? { roles: [] } : null;
  client.db.delete = async key => {
    if (key === signupKey(first)) throw new Error('Offline');
    deleted.push(key);
    return true;
  };
  await onDelete.execute(message);
  await onBulkDelete.execute(new Map([[first, message], [second, { ...message, id: second }]]));
  assert.deepEqual(deleted, [roleKey, signupKey(second)]);
});
