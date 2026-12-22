import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionsBitField } from 'discord.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getGuildConfigKey, getReactionRoleKey } from '../src/utils/database/keys.js';

process.env.NODE_ENV = 'test';
process.env.DISCORD_TOKEN = 'offline-test';
process.env.CLIENT_ID = '100000000000000000';
process.env.LOG_LEVEL = 'warn';
delete process.env.PROTECTED_ROLE_IDS;
const { default: roleCommand, staffRoleRestriction } = await import('../src/commands/Moderation/modules/role.js');
const { default: panels } = await import('../src/commands/Reaction_roles/reactroles.js');
const { createReactionRoleMessage, getReactionRoleMessage, roleRestriction, managedRoleRestriction, roleAccessCheck } = await import('../src/services/reactionRoleService.js');
const { panelPayload, resolveRoleEmoji, roleEditorModal } = await import('../src/services/reactionRolePanel.js');
const { handleReactionRolesSelectMenu } = await import('../src/handlers/interactionHandlers/reactionRolesSelectMenu.js');

const messageId = '100000000000000002';
const channelId = '100000000000000003';
const emojiId = '100000000000000004';
const mention = `<a:fang:${emojiId}>`;
function fixture() {
    const guild = {
        id: '100000000000000001',
        ownerId: 'owner',
        roles: { cache: new Collection() },
        channels: { cache: new Collection() },
        emojis: { cache: new Collection([[emojiId, {
            available: true, name: 'fang', roles: { cache: new Collection() }, toString: () => mention,
        }]]) },
    };
    const member = (id, position) => ({
        id, guild, user: { id, tag: id }, manageable: true,
        permissions: new PermissionsBitField(['ManageRoles']),
        roles: { highest: { position, comparePositionTo: role => position - role.position }, cache: new Collection() },
    });
    guild.members = { me: member('bot', 10) };
    guild.roles.everyone = { id: guild.id, permissions: new PermissionsBitField(['ViewChannel']) };
    const client = { guilds: { cache: new Collection([[guild.id, guild]]) }, db: new MemoryStorage() };
    client.db.getGuildRoleConfig = async () => ({});
    const roles = Array.from({ length: 25 }, (_, index) => ({
        guild, id: String(100000000000000010n + BigInt(index)), name: `Role ${index}`,
        position: 1, permissions: new PermissionsBitField(),
    }));
    for (const role of roles) guild.roles.cache.set(role.id, role);
    return { guild, client, actor: member('actor', 7), target: member('target', 2), roles };
}

test('commands expose five setup emoji options and separate give and take actions', () => {
    const setup = panels.data.toJSON().options.find(item => item.name === 'setup');
    assert.equal(setup.options.filter(item => item.name.startsWith('emoji')).length, 5);
    assert.deepEqual(roleCommand.data.toJSON().options.map(item => item.name), ['give', 'take']);
});

test('only one Unicode emoji or an accessible local emoji is accepted', () => {
    const { guild } = fixture();
    for (const value of ['🦇', '👩🏽‍🚀', '🇬🇧', '❤️']) assert.equal(resolveRoleEmoji(value, guild), value);
    assert.equal(resolveRoleEmoji(':fang:', guild), mention);
    assert.equal(resolveRoleEmoji(mention, guild), mention);
    for (const value of ['hi', '🦇🦇', '5', '<:other:999999999999999999>', ':unknown:']) {
        assert.equal(resolveRoleEmoji(value, guild), null);
    }
    guild.emojis.cache.get(emojiId).available = false;
    assert.equal(resolveRoleEmoji(mention, guild), null);
});

test('full panels retain all emoji pairs and stay within Discord field limits', () => {
    const { guild, roles } = fixture();
    const panel = { roles: roles.map(r => r.id), emojis: Object.fromEntries(roles.map(r => [r.id, mention])) };
    const { embeds, components } = panelPayload(panel, guild, 'Roles', 'Choose roles');
    const fields = embeds[0].toJSON().fields;
    assert.ok(fields.length > 1 && fields.every(field => field.value.length <= 1024));
    const menu = components[0].toJSON().components[0];
    assert.deepEqual(menu.options.map(o => o.value), panel.roles);
    assert.equal(menu.options[0].emoji.id, emojiId);
    assert.equal(roleEditorModal('rr_edit', panel, guild, false).toJSON().components.length, 2);
    assert.equal(roleEditorModal('rr_remove', panel, guild, true).toJSON().components[0].component.options.length, 25);
});

test('panel storage preserves emoji settings and loads older emoji-keyed data', async () => {
    const { guild, client, roles: [role] } = fixture();
    const emojis = { [role.id]: '🩸' };
    await createReactionRoleMessage(client, guild.id, channelId, messageId, [role.id], emojis);
    assert.deepEqual((await getReactionRoleMessage(client, guild.id, messageId)).emojis, emojis);
    await client.db.set(getReactionRoleKey(guild.id, messageId), { roles: { '🩸': role.id } });
    const legacy = await getReactionRoleMessage(client, guild.id, messageId);
    assert.deepEqual(legacy.roles, [role.id]);
    assert.deepEqual(legacy.emojis, emojis);
});

test('staff must outrank both the member and role, and cannot give protected roles', () => {
    const { guild, actor, target, roles: [role] } = fixture();
    const check = () => staffRoleRestriction(guild, actor, target, role);
    assert.equal(check(), null);
    assert.ok(staffRoleRestriction(guild, actor, actor, role));
    target.roles.highest.position = 7;
    assert.ok(check());
    target.roles.highest.position = 2;
    role.position = 7;
    assert.ok(check());
    role.position = 1;
    actor.permissions.remove('ManageRoles');
    assert.ok(check());
    actor.permissions.add('ManageRoles');
    role.managed = true;
    assert.ok(check());
    role.managed = false;
    guild.channels.cache.set(channelId, { permissionOverwrites: {
        cache: new Map([[role.id, { allow: new PermissionsBitField(['ManageMessages']) }]]),
    } });
    assert.ok(check());
    assert.ok(roleRestriction(guild, role));
});

test('an existing panel cannot grant or remove a role that gained a single staff permission', async () => {
    const { guild, client, target, roles: [role] } = fixture();
    await createReactionRoleMessage(client, guild.id, channelId, messageId, [role.id]);
    role.permissions.add('ModerateMembers');
    let changes = 0;
    target.roles.add = target.roles.remove = async () => { changes++; };
    for (const selected of [true, false]) {
        if (!selected) target.roles.cache.set(role.id, role);
        let reply;
        await handleReactionRolesSelectMenu({
            id: 'interaction', guild, guildId: guild.id, channelId, member: target, user: target.user,
            message: { id: messageId }, inGuild: () => true, values: selected ? [role.id] : [],
            deferReply: async () => {}, editReply: async payload => { reply = payload; },
        }, client);
        assert.match(reply.embeds[0].toJSON().description, /Skipped/);
    }
    assert.equal(changes, 0);
});

test('the dashboard updates the stored pair and live picker together', async () => {
    const { guild, client, actor, roles: [first, second] } = fixture();
    actor.permissions.add('Administrator');
    await createReactionRoleMessage(client, guild.id, channelId, messageId, [first.id]);
    const message = {
        id: messageId, embeds: [{ title: 'Roles', description: 'Choose' }],
        components: panelPayload({ roles: [first.id] }, guild, 'Roles', 'Choose').components,
        async edit(payload) { this.components = payload.components; return this; },
    };
    const collectors = [];
    const channel = {
        id: channelId, messages: { fetch: async () => message },
        permissionsFor: () => new PermissionsBitField(['ViewChannel']),
        createMessageComponentCollector() {
            return { on: (event, handler) => { if (event === 'collect') collectors.push(handler); } };
        },
    };
    guild.channels.cache.set(channelId, channel);
    guild.channels.fetch = async () => channel;
    const base = { guild, guildId: guild.id, user: actor.user, member: actor, client, channel };
    await panels.execute({
        ...base, id: 'dashboard', deferred: true, editReply: async () => {}, fetchReply: async () => ({ id: 'reply' }),
        options: { getSubcommand: () => 'dashboard', getString: () => messageId },
    });
    const change = async (emoji, remove = false) => {
        await collectors[0]({
            ...base, id: 'edit', values: [remove ? 'remove_role' : 'add_role'],
            showModal: async modal => modal.toJSON(),
            awaitModalSubmit: async () => ({
                ...base, deferReply: async () => {}, editReply: async () => {},
                fields: {
                    getSelectedRoles: () => new Collection([[second.id, second]]),
                    getStringSelectValues: () => [second.id],
                    getTextInputValue: () => emoji,
                },
            }),
        });
        return getReactionRoleMessage(client, guild.id, messageId);
    };
    assert.deepEqual((await change('🩸')).roles, [first.id, second.id]);
    assert.equal((await change('🌙')).emojis[second.id], '🌙');
    assert.equal(message.components[0].toJSON().components[0].options[1].emoji.name, '🌙');
    const after = await change(null, true);
    assert.deepEqual(after.roles, [first.id]);
    assert.equal(after.emojis[second.id], undefined);
    assert.equal(message.components[0].toJSON().components[0].options.length, 1);
});

test('staff changes use one role per request, preserve the audit reason and ignore repeats', async () => {
    const { guild, client, actor, target, roles: [role] } = fixture();
    const changes = [];
    target.roles.add = async (item, reason) => { changes.push(['give', reason]); target.roles.cache.set(item.id, item); };
    target.roles.remove = async (item, reason) => { changes.push(['take', reason]); target.roles.cache.delete(item.id); };
    for (const action of ['give', 'give', 'take', 'take']) {
        await roleCommand.execute({
            id: 'staff', guild, guildId: guild.id, member: actor, user: actor.user, client,
            deferred: true, editReply: async () => {},
            options: {
                getSubcommand: () => action, getMember: () => target, getRole: () => role, getString: () => 'event',
            },
        });
    }
    assert.deepEqual(changes.map(([name]) => name), ['give', 'take']);
    assert.ok(changes.every(([, reason]) => reason.includes('actor') && reason.includes('event')));
});

test('configured and designated roles are protected from staff give and take', async () => {
    const { guild, client, actor, target, roles: [mod, designated, ordinary] } = fixture();
    client.db.getGuildRoleConfig = async () => ({ modRole: { id: mod.id } });
    process.env.PROTECTED_ROLE_IDS = ` ${designated.id}, ${messageId} `;
    try {
        let changes = 0;
        target.roles.add = target.roles.remove = async () => { changes++; };
        for (const role of [mod, designated]) {
            for (const action of ['give', 'take']) {
                if (action === 'take') target.roles.cache.set(role.id, role);
                await assert.rejects(roleCommand.execute({
                    id: 'staff', guild, member: actor, user: actor.user, client, deferred: true,
                    options: { getSubcommand: () => action, getMember: () => target, getRole: () => role },
                }), error => /protected/.test(error.userMessage));
            }
        }
        assert.equal(changes, 0);
        assert.equal(await managedRoleRestriction(client, guild, ordinary, { actor }), null);
    } finally {
        delete process.env.PROTECTED_ROLE_IDS;
    }
});

test('verification reports the specific role restriction before making any changes', async () => {
    const { verifyUser, removeVerification } = await import('../src/services/verificationService.js');
    const { setGuildConfig } = await import('../src/services/config/guildConfig.js');
    const { guild, client, target, roles: [role] } = fixture();
    guild.members.fetch = async () => target;
    await setGuildConfig(client, guild.id, { verification: { enabled: true, roleId: role.id } });
    let changes = 0;
    target.roles.add = target.roles.remove = async () => { changes++; };
    const verify = () => verifyUser(client, guild.id, target.id, { source: 'button_click' });
    guild.members.me.permissions.remove('ManageRoles');
    await assert.rejects(verify(), error => /Manage Roles permission/.test(error.userMessage));
    guild.members.me.permissions.add('ManageRoles');
    role.position = 10;
    await assert.rejects(verify(), error => /highest role above/.test(error.userMessage));
    role.position = 1;
    client.db.getGuildRoleConfig = async () => ({ adminRole: role.id });
    await assert.rejects(verify(), error => /protected/.test(error.userMessage));
    target.roles.cache.set(role.id, role);
    assert.equal((await verify()).status, 'already_verified');
    await assert.rejects(removeVerification(client, guild.id, target.id), error => /protected/.test(error.userMessage));
    assert.equal(changes, 0);
});

async function memberAccessFixture() {
    const { setGuildConfig } = await import('../src/services/config/guildConfig.js');
    const { guild, client, target, roles: [role, other] } = fixture();
    const memberAccess = { roleId: role.id, channelIds: [channelId] };
    const verification = { enabled: true, roleId: role.id, memberAccess };
    await setGuildConfig(client, guild.id, { verification });
    client.db.getGuildRoleConfig = id => client.db.get(getGuildConfigKey(id));
    guild.channels.cache.set(channelId, {
        id: channelId,
        permissionsFor: item => new PermissionsBitField(item === role ? ['ViewChannel'] : []),
    });
    guild.members.fetch = async () => target;
    const changes = [];
    target.roles.add = async id => { changes.push(['add', id]); target.roles.cache.set(id, guild.roles.cache.get(id)); };
    target.roles.remove = async id => { changes.push(['remove', id]); target.roles.cache.delete(id); };
    return { guild, client, target, role, other, verification, changes };
}

test('manual verification grants and removes the approved member access role', async t => {
    const { db, pgDb } = await import('../src/utils/database.js');
    t.mock.method(db, 'initialize', async () => {});
    t.mock.method(db, 'isAvailable', () => true);
    t.mock.method(pgDb, 'insertVerificationAudit', async () => true);
    const { verifyUser, removeVerification } = await import('../src/services/verificationService.js');
    const { guild, client, target, role, changes } = await memberAccessFixture();
    target.id = target.user.id = '100000000000000005';
    assert.equal((await verifyUser(client, guild.id, target.id, { source: 'button_click' })).status, 'verified');
    assert.equal((await removeVerification(client, guild.id, target.id)).status, 'removed');
    assert.deepEqual(changes, [['add', role.id], ['remove', role.id]]);
});

test('setup and dashboard review member access privately and keep the existing panel', async () => {
    const { default: command } = await import('../src/commands/Verification/verification.js');
    const { getGuildConfig, setGuildConfig } = await import('../src/services/config/guildConfig.js');
    const { guild, client, actor, roles: [role] } = fixture();
    actor.permissions.add('Administrator');
    role.members = new Collection();
    const collectors = [];
    let posts = 0;
    const channel = {
        id: messageId,
        permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks']),
        send: async () => { posts++; return { id: emojiId }; },
        messages: { fetch: async () => ({ components: [{ type: 2, custom_id: 'verify_user' }] }) },
        createMessageComponentCollector() {
            return { on: (event, fn) => { if (event === 'collect') collectors.push(fn); } };
        },
    };
    guild.channels.fetch = async () => channel;
    guild.channels.cache.set(channel.id, channel);
    guild.channels.cache.set(channelId, {
        id: channelId, permissionsFor: item => new PermissionsBitField(item === role ? ['ViewChannel'] : []),
    });
    let reviews = 0;
    const base = {
        id: 'setup', guild, guildId: guild.id, channel, member: actor, memberPermissions: actor.permissions,
        user: actor.user, client, deferred: true, isChatInputCommand: () => true,
        deferUpdate: async () => {}, fetchReply: async () => ({ id: 'dashboard' }),
        editReply: async payload => {
            if (!payload.content?.includes('/verify')) return;
            reviews++;
            assert.equal(payload.embeds[0].description, `<#${channelId}>`);
            const customId = payload.components[0].toJSON().components[0].custom_id;
            return { awaitMessageComponent: async ({ filter }) => {
                assert.equal(filter({ user: { id: 'other' }, customId }), false);
                assert.equal(filter({ user: actor.user, customId }), true);
                return { ...base, customId, update: async () => {} };
            } };
        },
    };
    const setup = { getSubcommand: () => 'setup', getChannel: () => channel, getRole: () => role, getString: () => null };
    await command.execute({ ...base, options: setup }, {}, client);
    const config = await getGuildConfig(client, guild.id);
    const expected = { roleId: role.id, channelIds: [channelId] };
    assert.deepEqual(config.verification.memberAccess, expected);
    delete config.verification.memberAccess;
    await setGuildConfig(client, guild.id, config);
    await command.execute({ ...base, options: { getSubcommand: () => 'dashboard' } }, {}, client);
    await collectors[0]({ ...base, values: ['role'], followUp: async () => channel });
    await collectors[2]({ ...base, roles: new Collection([[role.id, role]]) });
    assert.deepEqual((await getGuildConfig(client, guild.id)).verification.memberAccess, expected);
    assert.equal(posts, 1);
    assert.equal(reviews, 2);
});

test('private role approval requires a current administrator and fails closed on cancellation or a lock', async () => {
    const { reviewVerificationRole } = await import('../src/commands/Verification/modules/verificationAccess.js');
    const { guild, client, actor, roles: [role] } = fixture();
    guild.channels.cache.set(channelId, {
        id: channelId, permissionsFor: item => new PermissionsBitField(item === role ? ['ViewChannel'] : []),
    });
    const interaction = { guild, member: actor, memberPermissions: actor.permissions, user: actor.user };
    const review = () => reviewVerificationRole(interaction, client, role);
    assert.match((await review()).denied, /administrator/);
    actor.permissions.add('Administrator');
    const button = { ...interaction, customId: 'verif_cancel_access', update: async () => {} };
    interaction.editReply = async () => ({ awaitMessageComponent: async () => button });
    assert.deepEqual(await review(), { cancelled: true });
    button.customId = 'verif_approve_access';
    button.memberPermissions = new PermissionsBitField(['ManageGuild']);
    assert.match((await review()).denied, /Administrator/);
    button.memberPermissions = actor.permissions;
    button.update = async () => { client.isSecurityLocked = () => true; };
    assert.match((await review()).denied, /lock/);
});

test('manual verification rechecks approval, channel access and role safety on every request', async () => {
    const { verifyUser } = await import('../src/services/verificationService.js');
    const { guild, client, target, role, other, verification, changes } = await memberAccessFixture();
    const verify = () => verifyUser(client, guild.id, target.id, { source: 'command_self' });
    const needsApproval = error => error.type === 'permission' && /verification dashboard/.test(error.userMessage);
    // The strict policy read must win over a previously saved approval.
    client.db.getGuildRoleConfig = async () => ({ verification: { enabled: true, roleId: role.id } });
    await assert.rejects(verify(), needsApproval);
    client.db.getGuildRoleConfig = async () => ({
        verification: { ...verification, memberAccess: { roleId: other.id, channelIds: [channelId] } },
    });
    await assert.rejects(verify(), needsApproval);
    client.db.getGuildRoleConfig = async () => ({ verification: { ...verification, roleId: other.id } });
    await assert.rejects(verify(), needsApproval);
    client.db.getGuildRoleConfig = async () => ({ verification });
    const newId = '100000000000000006';
    guild.channels.cache.set(newId, { ...guild.channels.cache.get(channelId), id: newId });
    await assert.rejects(verify(), needsApproval);
    guild.channels.cache.delete(newId);
    role.permissions.add('ManageRoles');
    await assert.rejects(verify(), error => /sensitive/.test(error.userMessage));
    role.permissions.remove('ManageRoles');
    client.db.getGuildRoleConfig = async () => ({ verification, modRole: role.id });
    await assert.rejects(verify(), error => /protected/.test(error.userMessage));
    assert.deepEqual(changes, []);
});

test('manual member access approval does not allow auto-verification or reaction role menus', async () => {
    const { autoVerifyOnJoin } = await import('../src/services/verificationService.js');
    const { guild, client, target, role, verification, changes } = await memberAccessFixture();
    const result = await autoVerifyOnJoin(client, guild, target, {
        ...verification, autoVerify: { enabled: true, roleId: role.id, criteria: 'none' },
    });
    assert.equal(result.reason, 'bot_cannot_assign_role');
    await assert.rejects(createReactionRoleMessage(client, guild.id, channelId, messageId, [role.id]),
        error => /private channels/.test(error.userMessage));
    assert.deepEqual(changes, []);
});

test('a private channel role cannot be self-assigned or configured for automatic verification', async () => {
    const { validateBotCanAssignRole } = await import('../src/services/verificationService.js');
    const { guild, client, actor, roles: [privateRole, publicRole] } = fixture();
    guild.channels.cache.set(channelId, {
        permissionsFor: role => new PermissionsBitField(role === privateRole ? ['ViewChannel'] : []),
    });
    assert.equal(await managedRoleRestriction(client, guild, privateRole, { actor }), null);
    assert.equal(await validateBotCanAssignRole(guild, privateRole.id, client), false);
    assert.equal(await validateBotCanAssignRole(guild, publicRole.id, client), true);
    await assert.rejects(createReactionRoleMessage(client, guild.id, channelId, messageId, [privateRole.id]),
        error => /private channels/.test(error.userMessage));
});

test('policy changes after posting apply to existing menus and automatic verification', async () => {
    const { autoVerifyOnJoin } = await import('../src/services/verificationService.js');
    const { client, guild, roles: [role], target } = fixture();
    await createReactionRoleMessage(client, guild.id, channelId, messageId, [role.id]);
    client.db.getGuildRoleConfig = async () => ({ modRole: role.id });
    let changes = 0;
    target.roles.add = target.roles.remove = async () => { changes++; };
    const result = await autoVerifyOnJoin(client, guild, target, {
        autoVerify: { enabled: true, roleId: role.id, criteria: 'none' },
    });
    assert.equal(result.reason, 'bot_cannot_assign_role');
    for (const selected of [true, false]) {
        if (!selected) target.roles.cache.set(role.id, role);
        let reply;
        await handleReactionRolesSelectMenu({
            id: 'interaction', guild, guildId: guild.id, channelId, member: target, user: target.user,
            message: { id: messageId }, inGuild: () => true, values: selected ? [role.id] : [],
            deferReply: async () => {}, editReply: async payload => { reply = payload; },
        }, client);
        assert.match(reply.embeds[0].toJSON().description, /Skipped/);
    }
    assert.equal(changes, 0);
});

test('unavailable role settings and active security locks prevent role changes', async () => {
    const { guild, client, roles: [role] } = fixture();
    const check = await roleAccessCheck(client, guild);
    assert.equal(check(role), null);
    client.isSecurityLocked = () => true;
    assert.match(check(role), /lock/);
    assert.match(await managedRoleRestriction(client, guild, role), /lock/);
    client.isSecurityLocked = () => false;
    for (const invalid of [null, [], { modRole: { invalid: true } }]) {
        client.db.getGuildRoleConfig = async () => invalid;
        assert.match(await managedRoleRestriction(client, guild, role), /unavailable/);
    }
    client.db.getGuildRoleConfig = async () => { throw new Error('offline'); };
    assert.match(await managedRoleRestriction(client, guild, role), /unavailable/);
});

test('a security lock halts onboarding and blocks pending verification and role panel interactions', async () => {
    const { default: joined } = await import('../src/events/guildMemberAdd.js');
    const { mayEditVerification } = await import('../src/commands/Verification/modules/verificationAccess.js');
    const { guild, client, actor } = fixture();
    actor.permissions.add('Administrator');
    actor.client = guild.client = client;
    client.isSecurityLocked = id => id === guild.id;
    let onboardingReads = 0;
    client.db.get = async key => {
        if (!key.endsWith(':guard')) onboardingReads++;
        return null;
    };
    await joined.execute(actor);
    assert.equal(onboardingReads, 0);
    const interaction = {
        guild, guildId: guild.id, client, member: actor, memberPermissions: actor.permissions, reply: async () => {},
    };
    assert.equal(await mayEditVerification(interaction), false);
    await assert.rejects(panels.execute(interaction), error => /lock/.test(error.userMessage));
});
