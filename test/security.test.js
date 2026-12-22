import test from 'node:test';
import assert from 'node:assert/strict';
import { Events, MessageFlags, PermissionsBitField } from 'discord.js';
import { ProtectedClient } from '../src/services/securityLock.js';
import security from '../src/commands/Community/modules/security.js';
import { PostgreSQLDatabase } from '../src/utils/postgresDatabase.js';
import { resolvePostgresPoolConfig } from '../src/config/database/postgres.js';
import { GuildConfigSchema } from '../src/utils/schemas.js';
import { getCommandDefaultPermissions, memberMeetsCommandPermissions } from '../src/utils/permissionGuard.js';

const guildId = '123456789012345678';
const secondGuild = '222222222222222222';

function fixture(t) {
    const client = new ProtectedClient({ intents: [] });
    t.after(() => client.destroy());
    const records = new Map();
    const db = new PostgreSQLDatabase();
    db.isConnected = true;
    db.pool = { query: async (sql, [key, json, expires]) => {
        if (sql.includes('INSERT INTO')) {
            assert.equal(expires, null);
            records.set(key, JSON.parse(json));
            return { rows: [] };
        }
        assert.match(sql, /SELECT value/);
        return { rows: records.has(key) ? [{ value: records.get(key) }] : [] };
    } };
    client.db = db;
    return { client, db, records };
}

test('security locks persist across restart and simultaneous changes remain guild-specific', async t => {
    const { client, db, records } = fixture(t);
    let disconnected = false;
    client.riffy = { players: new Map([[guildId, { destroy() { disconnected = true; } }]]) };
    await Promise.all([guildId, secondGuild].map(id => client.setSecurityLock(id, true)));
    assert.equal(disconnected, true);
    assert.deepEqual(records.get('security:locked_guilds'), [guildId, secondGuild]);
    const restarted = fixture(t).client;
    restarted.db = db;
    await restarted.restoreLocks();
    assert.ok(restarted.isSecurityLocked(guildId));
    await restarted.setSecurityLock(guildId, false);
    assert.deepEqual(records.get('security:locked_guilds'), [secondGuild]);
    assert.ok(restarted.isSecurityLocked(secondGuild));
    assert.ok(!restarted.isSecurityLocked(guildId));
});

test('failed saves cannot unlock the bot and invalid saved data blocks recovery at startup', async t => {
    const { client, db, records } = fixture(t);
    db.set = async () => false;
    await assert.rejects(client.setSecurityLock(guildId, true));
    assert.ok(client.isSecurityLocked(guildId));
    await assert.rejects(client.setSecurityLock(guildId, false));
    assert.ok(client.isSecurityLocked(guildId));
    records.set('security:locked_guilds', ['bad-id']);
    await assert.rejects(client.restoreLocks(), /Invalid security/);
    db.isConnected = false;
    await assert.rejects(client.restoreLocks(), /unavailable/);
});

test('locked servers suppress existing collectors but leave owner controls and other servers reachable', async t => {
    const { client } = fixture(t);
    await client.setSecurityLock(guildId, true);
    const received = [];
    const replies = [];
    client.on(Events.InteractionCreate, i => received.push(i.id));
    const base = { guildId, isAutocomplete: () => false, isChatInputCommand: () => false,
        reply: async message => replies.push(message), respond: async choices => replies.push(choices) };
    client.emit(Events.InteractionCreate, { ...base, id: 'old-button' });
    client.emit(Events.InteractionCreate, { ...base, id: 'auto', isAutocomplete: () => true });
    client.emit(Events.InteractionCreate, { ...base, id: 'different', guildId: secondGuild });
    client.emit(Events.InteractionCreate, { ...base, id: 'security', isChatInputCommand: () => true,
        commandName: 'polymath', options: { getSubcommandGroup: () => 'security' } });
    assert.equal(replies[0].flags, MessageFlags.Ephemeral);
    assert.deepEqual(replies[1], []);
    assert.deepEqual(received, ['different', 'security']);
});

test('only the Discord guild owner may change the security lock', async t => {
    const { client } = fixture(t);
    const guild = { id: guildId, ownerId: 'owner' };
    const messages = [];
    const interaction = { guild, client, user: { id: 'admin' }, options: { getSubcommand: () => 'lock' },
        reply: async data => messages.push(data.content), deferReply: async () => {},
        editReply: async message => messages.push(message) };
    await security.execute(interaction);
    assert.match(messages[0], /Only the Discord server owner/);
    assert.ok(!client.isSecurityLocked(guildId));
    client.guilds.cache.set(guildId, guild);
    client.db.get = async () => ({ logging: { enabled: false } });
    await security.execute({ ...interaction, user: { id: 'owner' } });
    assert.ok(client.isSecurityLocked(guildId));
    assert.match(messages.at(-1), /locked/);
});

test('role policy read distinguishes missing, legacy, malformed and unavailable settings', async () => {
    const db = new PostgreSQLDatabase();
    await assert.rejects(db.getGuildRoleConfig(guildId));
    db.isConnected = true;
    db.pool = { query: async () => ({ rows: [] }) };
    assert.deepEqual(await db.getGuildRoleConfig(guildId), {});
    db.pool.query = async () => ({ rows: [{ config: { ok: true, value: { modRole: secondGuild } } }] });
    assert.equal((await db.getGuildRoleConfig(guildId)).modRole, secondGuild);
    db.pool.query = async () => ({ rows: [{ config: null }] });
    await assert.rejects(db.getGuildRoleConfig(guildId));
    db.pool.query = async () => { throw new Error('offline'); };
    await assert.rejects(db.getGuildRoleConfig(guildId), /offline/);
});

test('public PostgreSQL always verifies certificates and URL parameters cannot weaken policy', t => {
    const vars = ['POSTGRES_URL', 'POSTGRES_SSL', 'POSTGRES_CA_CERT'];
    for (const key of vars) {
        const old = process.env[key];
        t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    }
    process.env.POSTGRES_URL = 'postgresql://db.example/database?sslmode=disable&ssl=false&application_name=test';
    process.env.POSTGRES_SSL = 'true';
    process.env.POSTGRES_CA_CERT = 'test\\nca';
    const config = resolvePostgresPoolConfig();
    assert.deepEqual(config.ssl, { rejectUnauthorized: true, ca: 'test\nca' });
    assert.doesNotMatch(config.connectionString, /ssl/);
    assert.match(config.connectionString, /application_name=test/);
    process.env.POSTGRES_SSL = 'false';
    assert.throws(resolvePostgresPoolConfig, /require verified TLS/);
    process.env.POSTGRES_URL = 'postgresql://db.railway.internal/database';
    assert.equal(resolvePostgresPoolConfig().ssl, false);
});

test('guild settings validate record values and disabled-by-default commands require administrators', () => {
    assert.ok(GuildConfigSchema.safeParse({ disabledCommands: { test: true } }).success);
    assert.ok(!GuildConfigSchema.safeParse({ disabledCommands: { test: 'true' } }).success);
    const permission = getCommandDefaultPermissions({ default_member_permissions: '0' });
    assert.equal(permission, 0n);
    assert.equal(memberMeetsCommandPermissions({ id: 'user', permissions: new PermissionsBitField() }, permission), false);
});
