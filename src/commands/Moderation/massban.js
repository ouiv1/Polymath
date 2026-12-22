import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, InteractionContextType,
  PermissionFlagsBits as Permissions, SlashCommandBuilder, escapeMarkdown,
} from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed } from '../../utils/embeds.js';
import { logModerationAction } from '../../utils/moderation.js';
import { checkRateLimit } from '../../utils/rateLimiter.js';
import { logger } from '../../utils/logger.js';

const MAX_TARGETS = 5;
const CONFIRM_MS = 30_000;
const COOLDOWN_MS = 60_000;

function parseTargets(input) {
  const parts = input.trim().split(/[\s,]+/);
  const ids = parts.map(part => part.replace(/^<@!?(\d+)>$/, '$1'));
  if (ids.length > MAX_TARGETS || new Set(ids).size !== ids.length ||
      ids.some(id => !/^\d{17,20}$/.test(id))) return null;
  return ids;
}

function protectedTarget(target, actor, bot, isBan) {
  if (!target || !actor || !bot || target.id === actor.id || target.id === actor.guild.ownerId ||
      target.user.bot || target.user.system || target.permissions.any([
        Permissions.Administrator, Permissions.ManageGuild, Permissions.ManageRoles,
        Permissions.ManageMessages, Permissions.ManageChannels, Permissions.ManageWebhooks,
        Permissions.KickMembers, Permissions.BanMembers, Permissions.ModerateMembers,
      ])) return true;
  if (actor.guild.ownerId !== actor.id && actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) return true;
  if (bot.roles.highest.comparePositionTo(target.roles.highest) <= 0) return true;
  return !(isBan ? target.bannable : target.kickable);
}

async function confirm(interaction, action, ids, reason, days) {
  const yes = `bulkmod_${interaction.id}_confirm`;
  const no = `bulkmod_${interaction.id}_cancel`;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(no).setStyle(ButtonStyle.Secondary).setLabel('Cancel'),
    new ButtonBuilder().setCustomId(yes).setStyle(ButtonStyle.Danger).setLabel(`Confirm ${action} (${ids.length})`),
  );
  const description = [
    ...ids.map(id => `<@${id}> • \`${id}\``),
    `\n**Reason** • ${escapeMarkdown(reason)}`,
    ...(days ? [`Also delete up to ${days} days of message history per member. This cannot be undone.`] : []),
    'Only you can confirm. This request expires in 30 seconds.',
  ].join('\n');
  const prompt = await interaction.editReply({
    embeds: [createEmbed({ title: `Review mass ${action}`, description, color: 'warning' })],
    components: [row], allowedMentions: { parse: [] },
  });
  const click = await prompt.awaitMessageComponent({
    componentType: ComponentType.Button,
    time: CONFIRM_MS,
    filter: event => event.user.id === interaction.user.id && event.guildId === interaction.guild.id &&
      (event.customId === yes || event.customId === no),
  }).catch(() => null);
  if (!click) return false;
  await click.deferUpdate();
  return click.customId === yes;
}

// Both commands use the same review, authorization and cooldown checks.
export function createBulkCommand(action) {
  const isBan = action === 'ban';
  const permission = isBan ? Permissions.BanMembers : Permissions.KickMembers;
  const required = Permissions.ManageGuild | permission;
  const data = new SlashCommandBuilder()
    .setName(`mass${action}`)
    .setDescription(`Review and ${action} up to ${MAX_TARGETS} current server members.`)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(required)
    .addStringOption(opt => opt.setName('users').setRequired(true).setMaxLength(150)
      .setDescription('Distinct member IDs or mentions separated by spaces or commas'))
    .addStringOption(opt => opt.setName('reason').setRequired(true).setMaxLength(300)
      .setDescription('Reason for this action in the audit log'));
  if (isBan) data.addIntegerOption(opt => opt.setName('delete_days')
    .setDescription('Delete this many days of message history (default 0)').setMinValue(0).setMaxValue(7));

  return {
    data,
    slashOnly: true,
    category: 'moderation',
    abuseProtection: { maxAttempts: 2, windowMs: COOLDOWN_MS },
    async execute(interaction, config, client) {
      if (interaction._isPrefixCommand || !await InteractionHelper.ensureReady(interaction)) return;
      const { guild, options, user } = interaction;
      const finish = description => interaction.editReply({
        embeds: [createEmbed({ title: `Mass ${action}`, description })],
        components: [], allowedMentions: { parse: [] },
      });
      const canAct = actor => actor?.permissions?.has(required) && guild.members.me?.permissions.has(permission);
      if (!guild || !canAct(interaction.member)) {
        return finish(`You need Manage Server and ${isBan ? 'Ban' : 'Kick'} Members. Polymath also needs the action permission.`);
      }
      if (await client.isSecurityLocked?.(guild.id)) return finish('Bulk moderation is suspended during lockdown.');
      const ids = parseTargets(options.getString('users') ?? '');
      const reason = options.getString('reason')?.trim();
      const days = isBan ? options.getInteger('delete_days') ?? 0 : 0;
      if (!ids || !reason || reason.length > 300 || !Number.isInteger(days) || days < 0 || days > 7) {
        return finish(`Provide 1–${MAX_TARGETS} distinct member IDs or mentions and a reason of up to 300 characters.`);
      }

      const fetchMember = id => guild.members.fetch({ user: id, force: true }).catch(() => null);
      for (const id of ids) {
        if (protectedTarget(await fetchMember(id), interaction.member, guild.members.me, isBan)) {
          return finish(`Cannot verify or moderate <@${id}>. No actions taken. Choose current members below both you and Polymath, excluding bots and staff.`);
        }
      }
      if (!await confirm(interaction, action, ids, reason, days)) {
        return finish('Review cancelled or expired. No actions taken.');
      }
      await finish('Review confirmed. Rechecking permissions before each action.');
      if (await client.isSecurityLocked?.(guild.id)) return finish('Bulk moderation is suspended during lockdown.');
      if (!await checkRateLimit(`bulkmod:${guild.id}`, 1, COOLDOWN_MS)) {
        return finish('This server allows one confirmed mass ban or kick per minute. No actions taken.');
      }

      const results = [];
      for (const id of ids) {
        const [actor, target] = await Promise.all([fetchMember(user.id), fetchMember(id)]);
        if (!canAct(actor) || await client.isSecurityLocked?.(guild.id)) {
          results.push('Stopped due to lockdown or changed permissions. Remaining members were skipped.');
          break;
        }
        if (protectedTarget(target, actor, guild.members.me, isBan)) {
          results.push(`<@${id}> • Skipped after eligibility changed`);
          continue;
        }
        const auditReason = `Mass ${action} by ${actor.id} • ${reason}`;
        try {
          if (isBan) await target.ban({ reason: auditReason, deleteMessageSeconds: days * 86_400 });
          else await target.kick(auditReason);
        } catch (error) {
          logger.warn('Bulk moderation action failed', { action, userId: id, guildId: guild.id, code: error.code });
          results.push(`<@${id}> • Could not confirm action. Review Discord’s audit log.`);
          continue;
        }
        results.push(`<@${id}> • ${isBan ? 'Banned' : 'Kicked'}`);
        try {
          await logModerationAction({
            client, guild, event: {
              action: isBan ? 'Member Banned' : 'Member Kicked',
              target: `${target.user.tag} (${id})`, executor: `${user.tag} (${user.id})`,
              reason: auditReason,
              metadata: { userId: id, moderatorId: user.id, ...(isBan ? { massBan: true, permanent: true, deleteDays: days } : { massKick: true }) },
            },
          });
        } catch {
          results.push('Case logging failed. Review Discord’s audit log.');
        }
      }
      return finish(results.join('\n'));
    },
  };
}

export default createBulkCommand('ban');
