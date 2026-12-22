import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionsBitField, StringSelectMenuComponent } from 'discord.js';
import { handleReactionRolesSelectMenu } from '../src/handlers/interactionHandlers/reactionRolesSelectMenu.js';
import { panelPayload } from '../src/services/reactionRolePanel.js';
import { logger } from '../src/utils/logger.js';
import { getReactionRoleKey } from '../src/utils/database/keys.js';
import { Mutex } from '../src/utils/mutex.js';

const guildId = '200000000000000001';
const messageId = '200000000000000002';
const channelId = '200000000000000003';
const key = getReactionRoleKey(guildId, messageId);
const [a, b, c] = ['200000000000000004', '200000000000000005', '200000000000000006'];

function fixture(initial = [], settings = {}) {
    const panel = { guildId, messageId, channelId, roles: [a, b, c], ...settings };
    const user = { id: 'member', tag: 'Member' };
    const held = new Set(initial);
    const writes = [];
    const guild = { id: guildId, roles: { cache: new Map(), everyone: {} }, channels: { cache: new Map() } };
    for (const id of panel.roles) guild.roles.cache.set(id, { id, guild, name: id, permissions: new PermissionsBitField() });
    // The interaction snapshot and Discord's member cache can lag behind REST writes.
    const snapshot = () => ({
        id: user.id, user,
        roles: {
            cache: new Set(held),
            async add({ id }) { writes.push(['add', id]); held.add(id); },
            async remove({ id }) { writes.push(['remove', id]); held.delete(id); },
        },
    });
    guild.members = {
        me: { permissions: new PermissionsBitField(['ManageRoles']), roles: { highest: { comparePositionTo: () => 1 } } },
        async fetch({ user: id, force }) {
            assert.equal(id, user.id);
            assert.equal(force, true);
            return snapshot();
        },
    };
    const client = {
        guilds: { cache: new Map([[guildId, guild]]) },
        db: { get: async id => id === key ? panel : null, getGuildRoleConfig: async () => ({}) },
    };
    async function select(values, overrides = {}) {
        let response;
        await handleReactionRolesSelectMenu({
            id: 'interaction', guild, guildId, channelId, member: snapshot(), user, values, message: { id: messageId },
            inGuild: () => true, deferReply: async () => {},
            editReply: async payload => { response = payload.embeds?.[0].toJSON().description ?? payload; },
            ...overrides,
        }, client);
        return response;
    }
    return { panel, guild, held, writes, select };
}

test('rejects paused, forged, over-limit and stale choices before any removal', async () => {
    const { select, panel, guild, writes } = fixture([a], { maxSelections: 2 });
    panel.paused = true;
    assert.match(await select([]), /paused/);
    panel.paused = false;
    assert.match(await select([a, b, c]), /at most 2/);
    for (const values of [[b, b], ['outside'], null]) assert.match(await select(values), /changed/);
    assert.match(await select([b], { channelId: 'wrong' }), /changed/);
    const component = { maxValues: 2, options: [{ value: b }, { value: c }] };
    assert.match(await select([b], { component }), /changed/);
    guild.roles.cache.delete(c);
    assert.match(await select([c]), /changed/);
    for (const invalid of [0, 1.5, 26, '2']) {
        panel.maxSelections = invalid;
        assert.match(await select([b]), /changed/);
    }
    assert.deepEqual(writes, []);
});

test('single-choice switches release the old slot first and allow clearing', async () => {
    const { select, held, writes, panel, guild } = fixture([c], { maxSelections: 1, emojis: { [a]: '📰', [c]: '🎬' } });
    const menu = panelPayload(panel, guild, 'Roles', 'Choose one').components[0].toJSON().components[0];
    const component = new StringSelectMenuComponent(menu);
    assert.equal(component.maxValues, 1);
    const confirmation = await select([a], { component });
    assert.match(confirmation, /Added.*📰/);
    assert.match(confirmation, /Removed.*🎬/);
    assert.deepEqual(writes, [['remove', c], ['add', a]]);
    panel.maxSelections = 2;
    assert.match(await select([], { component }), /changed/);
    await select([]);
    assert.equal(held.size, 0);
});

test('a protected held role or a failed removal still uses a slot', async t => {
    const log = t.mock.method(logger, 'error', () => {});
    const { select, guild, writes, held } = fixture([c], { maxSelections: 1 });
    guild.roles.cache.get(c).managed = true;
    assert.match(await select([a]), /Skipped/);
    guild.roles.cache.get(c).managed = false;
    const fetch = guild.members.fetch;
    guild.members.fetch = async options => {
        const member = await fetch(options);
        member.roles.remove = async () => { throw new Error('Cannot remove'); };
        return member;
    };
    assert.match(await select([a]), /Skipped/);
    assert.equal(log.mock.callCount(), 1);
    assert.deepEqual([...held], [c]);
    assert.deepEqual(writes, []);
});

test('unavailable member state or a protected replacement leaves existing roles alone', async () => {
    const { select, guild, writes } = fixture([a], { maxSelections: 1 });
    guild.roles.cache.get(b).permissions.add('ManageRoles');
    assert.match(await select([b]), /unavailable|no longer available/);
    guild.members.fetch = async () => { throw new Error('offline'); };
    assert.match(await select([c]), /could not verify/);
    assert.deepEqual(writes, []);
});

test('simultaneous selections refresh the member between switches', async () => {
    const { select, held, writes } = fixture([], { maxSelections: 1 });
    await Promise.all([select([a]), select([b])]);
    assert.deepEqual(writes, [['add', a], ['remove', a], ['add', b]]);
    assert.deepEqual([...held], [b]);
});

test('queued selections observe a panel pause saved by the dashboard', async () => {
    const { select, panel, writes } = fixture();
    const edit = Mutex.runExclusive(key, async () => {
        await new Promise(resolve => setImmediate(resolve));
        panel.paused = true;
    });
    const reply = await select([a]);
    await edit;
    assert.match(reply, /paused/);
    assert.deepEqual(writes, []);
});

test('legacy, unlimited and multi-choice panels keep all selected roles', async () => {
    for (const settings of [{}, { maxSelections: null }, { maxSelections: 2 }, { maxSelections: 25 }]) {
        const { select, held } = fixture([c], settings);
        await select([a, b]);
        assert.deepEqual([...held], [a, b]);
    }
});
