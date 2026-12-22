import { PermissionFlagsBits as P } from 'discord.js';

const isRoleId = target => typeof target === 'string' && /^\d{17,20}$/.test(target);

export function mentionLabel(target) {
    if (target === 'here' || target === 'everyone') return '@' + target;
    return isRoleId(target) ? '<@&' + target + '>' : 'Off';
}

function silent(issue = null) {
    return { content: undefined, allowedMentions: { parse: [] }, issue };
}

// Recheck the bot at delivery time. A stale target should never suppress the
// announcement or fall back to a wider audience.
export function alertMention(channel, target, actor = null) {
    if (target == null || target === 'none') return silent();
    const content = mentionLabel(target);
    if (content === 'Off') return silent('Choose a role, @here, @everyone or Off.');
    const guild = channel?.guild;
    const bot = guild?.members?.me;
    if (!guild?.id || !bot || (channel.guildId && channel.guildId !== guild.id) ||
        (actor?.guild && actor.guild.id !== guild.id)) {
        return silent('Could not verify mention permissions in the announcement channel.');
    }

    const roleTarget = isRoleId(target);
    const role = roleTarget ? guild.roles?.cache?.get(target) : null;
    if (roleTarget && (target === guild.id || role?.id !== target || (role.guild && role.guild.id !== guild.id))) {
        return silent('Choose an existing role in this server. Use the everyone option to notify everyone.');
    }
    if (role?.mentionable !== true) {
        const canMention = member => channel.permissionsFor?.(member)?.has(P.MentionEveryone);
        if (actor && !canMention(actor)) {
            return silent(roleTarget ? 'You need permission to mention that role there. Choose a mentionable role instead.'
                : 'You need permission to mention everyone in the announcement channel.');
        }
        if (!canMention(bot)) {
            return silent(roleTarget ? 'Polymath cannot mention that role there. Choose a mentionable role instead.'
                : 'Polymath needs permission to mention everyone in the announcement channel.');
        }
    }

    // Discord uses the same parser for @here and @everyone. Only the fixed
    // token above belongs in content. Creator names and titles stay in embeds.
    const allowedMentions = roleTarget ? { parse: [], roles: [target] } : { parse: ['everyone'] };
    return { content, allowedMentions, issue: null };
}
