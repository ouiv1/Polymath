import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags, PermissionsBitField } from 'discord.js';
import massban from '../src/commands/Moderation/massban.js';
import masskick from '../src/commands/Moderation/masskick.js';
import { botConfig } from '../src/config/bot.js';
import { db } from '../src/utils/database.js';
import { enforceDefaultCommandPermissions, memberMeetsCommandPermissions } from '../src/utils/permissionGuard.js';

const A = '10000000000000001';
const B = '10000000000000002';
let sequence = 0;

function setup(t) {
  const log = new Map();
  t.mock.method(db, 'get', async key => log.get(key) ?? null);
  t.mock.method(db, 'set', async (key, value) => Boolean(log.set(key, value)));
  const guild = { id: String(++sequence), ownerId: 'owner' };
  const client = {
    guilds: { cache: new Map([[guild.id, guild]]) }, db,
    isSecurityLocked: () => false,
  };
  const calls = [];
  function member(id, position, permissions = []) {
    return {
      id, guild, user: { id, tag: id }, permissions: new PermissionsBitField(permissions),
      roles: {
        cache: new Map([['mod', {}]]),
        highest: { position, comparePositionTo: role => position - role.position },
      },
      bannable: true, kickable: true,
      ban: async options => calls.push({ id, action: 'ban', ...options }),
      kick: async reason => calls.push({ id, action: 'kick', reason }),
    };
  }
  const me = member('bot', 5, ['BanMembers', 'KickMembers']);
  const actor = member('actor', 4, ['ManageGuild', 'BanMembers', 'KickMembers']);
  const targets = [member(A, 1), member(B, 1)];
  guild.members = {
    me,
    fetch: async ({ user, force }) => {
      assert.equal(force, true);
      return [me, actor, ...targets].find(m => m.id === user);
    },
  };
  const replies = [];
  async function run(command, { users = A, reason = 'Reviewed', days = 0, click = 'confirm', onClick } = {}) {
    const interaction = {
      id: '123', member: actor, user: actor.user, guild, guildId: guild.id,
      options: {
        getString: key => key === 'users' ? users : reason,
        getInteger: () => days,
      },
      async deferReply({ flags }) {
        assert.equal(flags, MessageFlags.Ephemeral);
        this.deferred = true;
      },
      async editReply({ embeds, components }) {
        replies.push(embeds[0].toJSON().description);
        if (!components.length) return;
        return {
          async awaitMessageComponent({ time, filter }) {
            const buttons = components[0].toJSON().components;
            const selected = buttons.find(button => button.custom_id.endsWith(click));
            const event = { user: actor.user, guildId: guild.id, customId: selected?.custom_id, deferUpdate: async () => {} };
            if (!selected) throw new Error('Expired');
            const valid = time === 30_000 && filter(event) &&
              !filter({ ...event, user: { id: 'other' } }) && !filter({ ...event, guildId: 'other' });
            if (!valid) throw new Error('Unexpected confirmation scope');
            onClick?.();
            return event;
          },
        };
      },
    };
    await command.execute(interaction, {}, client);
    return replies.at(-1);
  }
  return { guild, actor, client, run, targets, calls, log, replies };
}

test('native moderation permissions are mandatory even for configured staff and bot owners', async t => {
  const { actor, guild } = setup(t);
  actor.permissions = new PermissionsBitField();
  const context = { commandCategory: 'Moderation', guildConfig: { modRole: 'mod' } };
  const previous = botConfig.commands.owners;
  botConfig.commands.owners = [actor.id];
  t.after(() => { botConfig.commands.owners = previous; });
  for (const command of [massban, masskick]) {
    assert.equal(command.slashOnly, true);
    const required = BigInt(command.data.toJSON().default_member_permissions);
    assert.equal(memberMeetsCommandPermissions(actor, required, context), false);
    for (const prefix of [false, true]) {
      const interaction = {
        id: '123', member: actor, user: actor.user, guildId: guild.id, commandName: command.data.name,
        _isPrefixCommand: prefix, reply: async () => ({}),
      };
      assert.equal(await enforceDefaultCommandPermissions(interaction, command, context), false);
    }
  }
});

test('bulk commands reject malformed targets, duplicates, oversized lists, missing reasons and insufficient permissions', async t => {
  const { run, actor, calls, replies } = setup(t);
  for (const users of [A + ' broken', A + ',<@' + A + '>', Array.from({ length: 6 }, (_, i) => String(BigInt(A) + BigInt(i))).join(' ')]) {
    assert.match(await run(massban, { users }), /distinct/);
  }
  assert.match(await run(masskick, { reason: ' ' }), /reason/);
  actor.permissions = new PermissionsBitField('BanMembers');
  assert.match(await run(massban), /Manage Server/);
  actor.permissions = new PermissionsBitField('ManageGuild');
  assert.match(await run(masskick), /Kick Members/);
  assert.equal(replies.length, 6);
  assert.deepEqual(calls, []);
});

test('bulk commands require current, eligible targets and an explicit confirmation', async t => {
  const { run, targets, calls } = setup(t);
  assert.match(await run(massban, { users: '10000000000000003' }), /Cannot verify/);
  targets[1].user.bot = true;
  assert.match(await run(massban, { users: A + ',' + B }), /Cannot verify/);
  targets[1].user.bot = false;
  targets[1].roles.highest.position = 4;
  assert.match(await run(masskick, { users: B }), /Cannot verify/);
  assert.match(await run(massban, { click: 'cancel' }), /cancelled/);
  assert.match(await run(masskick, { click: 'expired' }), /expired/);
  assert.deepEqual(calls, []);
});

test('a confirmed ban includes the reviewed delete period and shares its server cooldown with kicks', async t => {
  const { run, guild, calls, replies, log } = setup(t);
  assert.match(await run(massban, { users: '<@' + A + '>, <@!' + B + '>', days: 2 }), /Banned/);
  assert.match(replies[0], /2 days/);
  assert.deepEqual(calls.map(c => c.id), [A, B]);
  assert.equal(calls[0].deleteMessageSeconds, 172_800);
  assert.equal(log.get('moderation_cases_list_' + guild.id).length, 2);
  assert.match(await run(masskick), /per minute/);
  assert.equal(calls.length, 2);
});

test('the actor and targets are rechecked after confirmation', async t => {
  const { run, targets, calls } = setup(t);
  await run(masskick, { users: A + ' ' + B, onClick: () => {
    targets[0].permissions = new PermissionsBitField('ManageRoles');
  } });
  assert.deepEqual(calls.map(c => c.id), [B]);
});

test('lost moderator permissions abort a confirmed batch', async t => {
  const { run, actor, calls } = setup(t);
  await run(massban, { onClick: () => { actor.permissions = new PermissionsBitField(); } });
  assert.deepEqual(calls, []);
});

test('lockdown stops pending confirmation and the remainder of an executing batch', async t => {
  const { run, client, calls } = setup(t);
  assert.match(await run(massban, { onClick: () => { client.isSecurityLocked = () => true; } }), /lockdown/);
  assert.equal(calls.length, 0);
  client.isSecurityLocked = () => calls.length >= 1;
  assert.match(await run(masskick, { users: A + ' ' + B }), /lockdown/);
  assert.equal(calls.length, 1);
});
