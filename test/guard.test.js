import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelType, MessageFlags, PermissionsBitField } from 'discord.js';
import guard from '../src/commands/Moderation/modules/guard.js';
import { getGuard, guardJoin, guardMessage, updateGuard } from '../src/services/moderation/guardService.js';
import { ModerationService } from '../src/services/moderation/moderationService.js';

function fixture() {
  const config = { logging: { enabled: true, channels: { audit: 'audit' } } };
  const storage = new Map([['guild:123:config', config]]);
  const audit = [];
  const channel = {
    type: ChannelType.GuildText,
    permissionsFor: () => new PermissionsBitField('Administrator'),
    send: async ({ embeds }) => audit.push(embeds[0].toJSON()),
  };
  const guild = {
    id: '123', ownerId: 'owner', name: 'Test', iconURL: () => null,
    members: { me: { permissions: new PermissionsBitField('Administrator') } },
    channels: { cache: new Map([['audit', channel]]) },
  };
  guild.client = {
    guilds: { cache: new Map([[guild.id, guild]]) },
    db: {
      get: async key => storage.get(key) ?? null,
      set: async (key, value) => Boolean(storage.set(key, value)),
    },
  };
  const member = (id, permissions = []) => ({
    id, guild, user: { id, createdTimestamp: Date.now() - 60_000 },
    permissions: new PermissionsBitField(permissions), joinedTimestamp: Date.now(),
    moderatable: true, isCommunicationDisabled: () => false,
  });
  const deleted = [];
  const message = (sender, users = 0, roles = 0) => ({
    guild, member: sender, author: sender.user, channelId: '456', createdTimestamp: Date.now(),
    mentions: { users: { size: users }, roles: { size: roles } },
    deletable: true, delete: async () => deleted.push(sender.id),
  });
  return { config, storage, audit, guild, member, message, deleted };
}

test('guard defaults to logging, persists concurrent partial edits separately and rejects unsafe values', async () => {
  const { guild, message, member, storage } = fixture();
  assert.deepEqual(await getGuard(guild), { automod: 'log', raid: 'log', botalerts: false, messages: 6, mentions: 5, joins: 8 });
  assert.equal(await guardMessage(message(member('a'), 12)), false);
  await Promise.all([updateGuard(guild, { automod: 'off' }), updateGuard(guild, { joins: 9 })]);
  const saved = storage.get('guild:123:guard');
  assert.equal(saved.automod, 'off');
  assert.equal(saved.joins, 9);
  assert.deepEqual(await getGuard({ ...guild }), saved);
  await assert.rejects(updateGuard(guild, { joins: 1 }));
  await assert.rejects(updateGuard(guild, { raid: 'kick' }));
  guild.client.db.set = async () => false;
  await assert.rejects(updateGuard(guild, { raid: 'timeout' }));
  assert.deepEqual(await getGuard(guild), saved);
});

test('optional bot alerts show selected permissions without penalizing bots', async () => {
  const { guild, member, audit } = fixture();
  const bot = member('bot', ['ManageWebhooks']);
  bot.user.bot = true;
  await guardJoin(bot);
  assert.equal(audit.length, 0);
  await updateGuard(guild, { botalerts: true });
  await guardJoin(bot);
  assert.match(audit[0].description, /ManageWebhooks/);
  await updateGuard(guild, { botalerts: false });
  await guardJoin(bot);
  assert.equal(audit.length, 1);
});

test('lockdown suspends automated deletion and timeouts while preserving alert logs', async t => {
  const { guild, member, audit, deleted, message } = fixture();
  const timeout = t.mock.method(ModerationService, 'timeoutUser', async () => {});
  guild.client.isSecurityLocked = async id => id === guild.id;
  await updateGuard(guild, { raid: 'timeout', automod: 'delete', joins: 4 });
  assert.equal(await guardMessage(message(member('1'), 10)), false);
  assert.match(audit[0].description, /lockdown/);
  assert.equal(deleted.length, 0);
  for (const id of ['1', '2', '3', '4', '5']) await guardJoin(member(id));
  assert.equal(timeout.mock.callCount(), 0);
});

test('mass mentions respect log-only mode, audit filters and staff exemptions', async () => {
  const { config, guild, member, message, deleted, audit } = fixture();
  await updateGuard(guild, { automod: 'log' });
  assert.equal(await guardMessage(message(member('1'), 3, 2)), false);
  assert.match(audit[0].description, /Logged only/);
  await updateGuard(guild, { automod: 'delete' });
  for (const exempt of [member('owner'), member('mod', ['KickMembers']), member('admin', ['Administrator'])]) {
    assert.equal(await guardMessage(message(exempt, 12)), false);
  }
  const channel = { permissionsFor: () => new PermissionsBitField('ManageMessages') };
  assert.equal(await guardMessage({ ...message(member('channelMod'), 12), channel }), false);
  assert.equal(await guardMessage({ ...message(member('3'), 12), webhookId: '42' }), false);
  assert.deepEqual(deleted, []);
  config.logging.enabledEvents = { 'moderation.guard': false };
  assert.equal(await guardMessage(message(member('1'), 2, 3)), true);
  assert.deepEqual(deleted, ['1']);
  assert.equal(audit.length, 1);
});

test('message bursts are per sender and guild, ignore stale events and limit repeated alerts', async () => {
  const { guild, member, message, deleted, audit } = fixture();
  const other = fixture();
  await updateGuard(guild, { automod: 'delete', messages: 4 });
  await updateGuard(other.guild, { automod: 'delete', messages: 4 });
  const sender = member('1');
  assert.equal(await guardMessage({ ...message(sender), createdTimestamp: Date.now() - 6_000 }), false);
  for (let i = 0; i < 3; i++) assert.equal(await guardMessage(message(sender)), false);
  assert.equal(await guardMessage(other.message(other.member('1'))), false);
  assert.equal(await guardMessage(message(member('2'))), false);
  assert.equal(await guardMessage(message(sender)), true);
  assert.equal(await guardMessage(message(sender)), true);
  assert.deepEqual(deleted, ['1', '1']);
  assert.equal(audit.length, 1);
  assert.match(audit[0].description, /Message deleted/);
});

test('raid timeouts only apply to eligible new arrivals at threshold, never a prior arrival or bot', async t => {
  const { guild, member, audit } = fixture();
  const timeout = t.mock.method(ModerationService, 'timeoutUser', async () => {});
  await updateGuard(guild, { raid: 'timeout', joins: 4 });
  const bot = member('bot');
  bot.user.bot = true;
  for (const person of [bot, member('owner'), member('mod', ['ManageMessages']),
    { ...member('stale'), joinedTimestamp: Date.now() - 31_000 },
    member('1'), member('1'), member('2'), member('3')]) {
    await guardJoin(person);
  }
  assert.equal(timeout.mock.callCount(), 0);
  const fresh = member('4');
  await guardJoin(fresh);
  const old = member('5');
  old.user.createdTimestamp -= 86_400_000;
  await guardJoin(old);
  await guardJoin({ ...member('6'), isCommunicationDisabled: () => true });
  await guardJoin({ ...member('7'), moderatable: false });
  assert.equal(timeout.mock.callCount(), 1);
  const [options] = timeout.mock.calls[0].arguments;
  assert.equal(options.durationMs, 300_000);
  assert.equal(options.member, fresh);
  assert.equal(options.moderator, guild.members.me);
  assert.equal(audit.filter(entry => entry.title === 'Join surge').length, 1);
  assert.match(audit.at(-1).description, /role order/);
  timeout.mock.mockImplementationOnce(async () => { throw new Error('Discord rejected timeout'); });
  await guardJoin(member('8'));
  assert.match(audit.at(-1).title, /could not confirm/);
  await updateGuard(guild, { raid: 'log' });
  for (let i = 0; i < 6; i++) await guardJoin(member(String(i)));
  assert.equal(timeout.mock.callCount(), 2);
});

test('slash command checks native permissions, replies privately and identifies Discord bot accounts', async () => {
  const { guild, config, member, storage } = fixture();
  assert.deepEqual(guard.data.toJSON().options.map(o => o.name), ['status', 'identify', 'setup']);
  async function run(permissions, subcommand) {
    let result;
    const actor = member('1', permissions);
    const interaction = {
      guild, member: actor, user: actor.user, id: '234',
      options: {
        getSubcommand: () => subcommand,
        get: key => key === 'raid' ? { value: 'timeout' } : null,
        getUser: () => ({ ...member('2').user, bot: true }),
      },
      async deferReply({ flags }) {
        assert.equal(flags, MessageFlags.Ephemeral);
        this.deferred = true;
      },
      async editReply({ embeds }) { result = embeds[0].toJSON(); },
    };
    await guard.execute(interaction, config);
    return result;
  }
  assert.match((await run([], 'setup')).description, /Manage Server/);
  assert.match((await run(['ManageGuild'], 'setup')).description, /Moderate Members/);
  assert.equal(storage.has('guild:123:guard'), false);
  assert.match((await run(['Administrator'], 'setup')).title, /updated/);
  assert.equal(storage.get('guild:123:guard').raid, 'timeout');
  assert.equal((await run(['ManageGuild'], 'identify')).title, 'Bot');
});
