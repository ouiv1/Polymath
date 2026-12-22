import { PermissionFlagsBits as Permissions } from 'discord.js';
import { z } from 'zod';
import { Mutex } from '../../utils/mutex.js';
import { logger } from '../../utils/logger.js';
import { EVENT_TYPES, logEvent } from '../loggingService.js';
import { ModerationService } from './moderationService.js';

const settings = z.object({
  automod: z.enum(['off', 'log', 'delete']).default('log'),
  raid: z.enum(['off', 'log', 'timeout']).default('log'),
  botalerts: z.boolean().default(false),
  messages: z.number().int().min(4).max(30).default(6),
  mentions: z.number().int().min(3).max(50).default(5),
  joins: z.number().int().min(4).max(100).default(8),
});

const MESSAGE_WINDOW = 5_000;
const RAID_WINDOW = 30_000;
const ONE_DAY = 86_400_000;
const staffPermissions = [
  Permissions.ManageGuild, Permissions.ManageMessages, Permissions.ManageRoles,
  Permissions.ModerateMembers, Permissions.KickMembers, Permissions.BanMembers,
];

// Short-lived counters belong to the live guild. Persist only the rules.
const states = new WeakMap();
function stateFor(guild) {
  if (!states.has(guild)) {
    states.set(guild, { authors: new Map(), joins: new Map(), nextSweep: 0, nextAlert: 0 });
  }
  return states.get(guild);
}

function exempt(member) {
  return !member || member.user.bot || member.user.system || member.id === member.guild.ownerId ||
    (member.permissions?.any(staffPermissions) ?? true);
}

const guardKey = guild => `guild:${guild.id}:guard`;

export function getGuard(guild) {
  const state = stateFor(guild);
  if (!state.rules || Date.now() >= state.expiresAt) {
    // Share a single read between concurrent events, including in unconfigured guilds.
    state.expiresAt = Date.now() + 30_000;
    state.rules = guild.client.db.get(guardKey(guild)).then(value => settings.parse(value ?? {}));
  }
  return state.rules;
}

export async function updateGuard(guild, changes) {
  return Mutex.runExclusive(guardKey(guild), async () => {
    const current = await getGuard(guild);
    const rules = settings.parse({ ...current, ...changes });
    if (!await guild.client.db.set(guardKey(guild), rules)) {
      throw new Error('Failed to save guard settings');
    }
    states.delete(guild);
    const state = stateFor(guild);
    state.rules = Promise.resolve(rules);
    state.expiresAt = Date.now() + 30_000;
    return rules;
  });
}

function audit(guild, data) {
  return logEvent({ client: guild.client, guildId: guild.id, eventType: EVENT_TYPES.MODERATION_GUARD, data });
}

function messageViolation(message, rules, state, now) {
  if (now >= state.nextSweep) {
    for (const [id, author] of state.authors) {
      if (author.times.at(-1) <= now - MESSAGE_WINDOW) state.authors.delete(id);
    }
    state.nextSweep = now + MESSAGE_WINDOW;
  }

  const id = message.author.id;
  const author = state.authors.get(id) ?? { times: [], nextAlert: 0 };
  state.authors.set(id, author);
  author.times = author.times.filter(t => t > now - MESSAGE_WINDOW);
  author.times.push(message.createdTimestamp);
  if (author.times.length > rules.messages) author.times.shift();

  const mentions = message.mentions.users.size + message.mentions.roles.size;
  if (mentions >= rules.mentions) return `${mentions} distinct user or role mentions`;
  if (author.times.length >= rules.messages) return `${rules.messages} messages in 5 seconds`;
  return null;
}

// Only enforcement mode consumes the message before prefix commands, counting and XP.
export async function guardMessage(message) {
  const { guild, member, author } = message;
  if (!guild || message.webhookId || message.system || author.bot || exempt(member)) return false;
  try {
    const rules = await getGuard(guild);
    const now = Date.now();
    if (rules.automod === 'off' || message.createdTimestamp <= now - MESSAGE_WINDOW ||
        message.channel?.permissionsFor(member)?.has(Permissions.ManageMessages)) return false;
    const state = stateFor(guild);
    const reason = messageViolation(message, rules, state, now);
    if (!reason) return false;

    const suspended = rules.automod === 'delete' && await guild.client.isSecurityLocked?.(guild.id);
    const block = rules.automod === 'delete' && !suspended;
    const sender = state.authors.get(author.id);
    const report = sender.nextAlert <= now;
    if (report) sender.nextAlert = now + MESSAGE_WINDOW;
    let action = suspended ? 'Deletion suspended during lockdown' : 'Logged only';
    if (block) {
      action = 'Unable to delete. Check Manage Messages in this channel.';
      if (message.deletable) {
        try {
          await message.delete();
          action = 'Message deleted';
        } catch (error) {
          action = error.code === 10008 ? 'Message already removed' : 'Discord rejected deletion';
        }
      }
    }
    if (report) {
      await audit(guild, {
        title: 'Automatic moderation',
        description: `<@${author.id}> in <#${message.channelId}> • ${reason}\n${action}`,
        userId: author.id, channelId: message.channelId,
      });
    }
    return block;
  } catch (error) {
    logger.warn('Could not check message guard', { guildId: guild.id, error: error.message });
    return false;
  }
}

export async function guardJoin(member) {
  const { guild, user } = member;
  try {
    if (user.bot) {
      if (member.id === guild.members.me?.id || !(await getGuard(guild)).botalerts) return;
      const sensitive = member.permissions.toArray().filter(name => [
        'Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks',
        'ManageMessages', 'ModerateMembers', 'BanMembers', 'KickMembers', 'MentionEveryone',
      ].includes(name));
      return await audit(guild, {
        title: 'Bot installation detected',
        description: `<@${user.id}> • \`${user.id}\`\nReview this installation and its roles in Server Settings.\nSelected permissions at join • ${sensitive.join(', ') || 'None detected'}`,
        userId: user.id,
      });
    }
    if (exempt(member)) return;
    const rules = await getGuard(guild);
    const now = Date.now();
    if (rules.raid === 'off' || !member.joinedTimestamp || member.joinedTimestamp <= now - RAID_WINDOW) return;
    const state = stateFor(guild);
    for (const [id, joined] of state.joins) {
      if (joined <= now - RAID_WINDOW) state.joins.delete(id);
    }
    if (state.joins.has(member.id)) return;
    state.joins.set(member.id, member.joinedTimestamp);
    if (state.joins.size < rules.joins) return;

    const reason = `Possible raid • ${state.joins.size} distinct joins in 30 seconds`;
    if (state.nextAlert <= now) {
      state.nextAlert = now + RAID_WINDOW;
      void audit(guild, { title: 'Join surge', description: reason });
    }
    const age = now - user.createdTimestamp;
    if (rules.raid !== 'timeout' || !Number.isFinite(age) || age < 0 || age >= ONE_DAY || member.isCommunicationDisabled()) return;
    if (await guild.client.isSecurityLocked?.(guild.id)) return;
    if (!member.moderatable) {
      await audit(guild, {
        title: 'Raid protection could not apply a timeout',
        description: `Check Moderate Members and role order for <@${member.id}>.`, userId: member.id,
      });
      return;
    }
    // This records the same case and audit entry as a manual timeout.
    try {
      await ModerationService.timeoutUser({
        guild, member, moderator: guild.members.me, durationMs: 300_000,
        reason: `${reason}. Account created less than 24 hours ago.`,
      });
    } catch {
      await audit(guild, {
        title: 'Raid protection could not confirm a timeout',
        description: `Review the moderation status of <@${member.id}>.`, userId: member.id,
      });
    }
  } catch (error) {
    logger.warn('Could not apply join guard', { guildId: guild.id, userId: member.id, error: error.message });
  }
}
