import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionsBitField } from 'discord.js';
import { alertMention, mentionLabel } from '../src/services/alerts/mentions.js';

const roleId = '123456789012345679';
function fixture() {
    const guild = { id: '123456789012345678', roles: { cache: new Map() } };
    const role = { guild, id: roleId, mentionable: false };
    guild.roles.cache.set(roleId, role);
    const actor = { guild, permissions: new PermissionsBitField() };
    const bot = { guild, permissions: new PermissionsBitField() };
    guild.members = { me: bot };
    const channel = { guild, guildId: guild.id, permissionsFor: member => member.permissions };
    return { actor, bot, role, channel, guild };
}

function assertSilent(result, pattern) {
    assert.equal(result.content, undefined);
    assert.deepEqual(result.allowedMentions, { parse: [] });
    if (pattern) assert.match(result.issue, pattern);
    else assert.equal(result.issue, null);
}

test('old subscriptions and disabled alerts stay silent, malformed targets never become mentions', () => {
    for (const target of [undefined, null, 'none']) {
        assert.equal(mentionLabel(target), 'Off');
        assertSilent(alertMention(null, target));
    }
    const { channel } = fixture();
    for (const target of ['@here', 'everyone <@123>', roleId + ' @everyone', '<@&' + roleId + '>', [roleId], 12]) {
        assert.equal(mentionLabel(target), 'Off');
        assertSilent(alertMention(channel, target), /Choose/);
    }
});

test('broadcasts require both channel permissions and allow only the chosen broadcast content', () => {
    for (const target of ['here', 'everyone']) {
        const { channel, actor, bot } = fixture();
        assert.equal(mentionLabel(target), '@' + target);
        actor.permissions.add('MentionEveryone');
        assertSilent(alertMention(channel, target, actor), /Polymath/);
        bot.permissions.add('MentionEveryone');
        assert.deepEqual(alertMention(channel, target, actor), {
            content: '@' + target, allowedMentions: { parse: ['everyone'] }, issue: null,
        });
        actor.permissions.remove('MentionEveryone');
        assertSilent(alertMention(channel, target, actor), /You need/);
        assert.equal(alertMention(channel, target).content, '@' + target);
        bot.permissions.remove('MentionEveryone');
        assertSilent(alertMention(channel, target), /Polymath/);
    }
});

test('role notifications allow only the selected role and recheck mentionability on delivery', () => {
    const { guild, actor, bot, channel, role } = fixture();
    const expected = { content: '<@&' + roleId + '>', allowedMentions: { parse: [], roles: [roleId] }, issue: null };
    assert.equal(mentionLabel(roleId), expected.content);
    role.mentionable = true;
    assert.deepEqual(alertMention(channel, roleId, actor), expected);
    role.mentionable = false;
    assertSilent(alertMention(channel, roleId), /Polymath/);
    bot.permissions.add('MentionEveryone');
    assertSilent(alertMention(channel, roleId, actor), /You need/);
    actor.permissions.add('MentionEveryone');
    assert.deepEqual(alertMention(channel, roleId, actor), expected);
    guild.roles.cache.delete(roleId);
    assertSilent(alertMention(channel, roleId), /existing role/);
});

test('the default role, foreign roles and unavailable permissions fail closed', () => {
    const { guild, bot, channel, role } = fixture();
    bot.permissions.add('Administrator');
    guild.roles.cache.set(guild.id, { id: guild.id, guild, mentionable: true });
    assertSilent(alertMention(channel, guild.id), /existing role/);
    role.guild = { id: '223456789012345678' };
    assertSilent(alertMention(channel, roleId), /existing role/);
    assertSilent(alertMention(channel, 'everyone', { guild: role.guild }), /verify/);
    channel.permissionsFor = () => null;
    assertSilent(alertMention(channel, 'everyone'), /Polymath/);
    assertSilent(alertMention(null, 'here'), /verify/);
});
