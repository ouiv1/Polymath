import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, EmbedBuilder, MessageFlags, PermissionsBitField } from 'discord.js';
import builder from '../src/commands/Tools/embedbuilder.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getVideoSignupKey } from '../src/utils/database/keys.js';
import { signupPanel } from '../src/services/videoSignups.js';

const guildId = '123456789012345678';
const channelId = '123456789012345679';
const messageId = '123456789012345680';
const link = 'https://discord.com/channels/' + [guildId, channelId, messageId].join('/');
const key = getVideoSignupKey(guildId, messageId);
const time = '2026-01-01T00:00:00.000Z';

function fixture() {
    const user = { id: 'staff' };
    const client = { user: { id: 'bot' }, db: new MemoryStorage() };
    const collectors = [], edits = [], replies = [];
    const channel = {
        id: channelId, guildId,
        permissionsFor: () => new PermissionsBitField(['Administrator']),
        messages: { async fetch({ message }) { assert.equal(message, messageId); return post; } },
        createMessageComponentCollector({ filter }) {
            const collector = { filter, on(event, fn) { this[event] = fn; }, stop(reason) { this.end([], reason); } };
            collectors.push(collector);
            return collector;
        },
    };
    const post = {
        id: messageId, channel, channelId, guildId, author: client.user, type: 0,
        embeds: [new EmbedBuilder().setTitle('Original').setColor(0).setDescription('Details').setTimestamp(new Date(time))],
        components: [], content: '', attachments: new Collection(),
        async edit(payload) { edits.push(payload); Object.assign(this, payload); return this; },
    };
    const guild = { id: guildId, members: { me: {} }, channels: { async fetch() { return channel; } } };
    const base = { user, channel, guildId, guild, channelId, member: { user }, client };
    const dashboards = new Map();
    const root = id => ({
        ...base, id, async deferReply(payload) { assert.equal(payload.flags, MessageFlags.Ephemeral); this.deferred = true; },
        async editReply(payload) { dashboards.set(id, payload); },
        async fetchReply() { return { id }; },
    });
    async function open(reference) {
        await builder.execute({ ...root('main'), options: { getString: name => name === 'edit' ? reference : null } });
    }
    async function click(id, action, fields) {
        let modal;
        const button = {
            ...base, message: { id }, id: action, customId: 'eb_main_' + action,
            async deferUpdate() { this.deferred = true; },
            async followUp(payload) { replies.push(payload); },
            async showModal(value) { modal = value.toJSON(); },
            async awaitModalSubmit({ filter }) {
                const submitted = {
                    ...root('editor'), customId: modal.custom_id, async deferUpdate() {},
                    fields: { getTextInputValue: name => fields[name] },
                };
                return filter(submitted) ? submitted : null;
            },
        };
        const matches = collectors.filter(c => c.filter(button));
        assert.equal(matches.length, 1, 'only the intended editor handles the click');
        await matches[0].collect(button);
        return modal;
    }
    return { open, click, dashboards, post, edits, replies, db: client.db };
}

test('Edit Existing opens a separate preview and adds signups to the same post on Save Changes', async () => {
    const d = fixture();
    await d.open();
    await d.click('main', 'edit_existing', { reference: link });
    const editor = d.dashboards.get('editor');
    assert.equal(editor.embeds[0].toJSON().title, 'Original');
    assert.deepEqual(editor.components[0].toJSON().components.map(b => b.label),
        ['Add Join Button', 'Video Signups', 'Save Changes']);
    const modal = await d.click('editor', 'edit_content', { eb_title: 'New video', eb_description: 'Details' });
    assert.equal(modal.components[0].components[0].value, 'Original');
    await d.click('editor', 'toggle_join');
    assert.equal(d.edits.length, 0);
    assert.equal(d.post.embeds[0].toJSON().title, 'Original');
    await d.click('editor', 'save_changes');
    assert.equal(d.edits.length, 1);
    const saved = d.edits[0];
    assert.equal(saved.embeds[0].toJSON().title, 'New video');
    assert.equal(saved.embeds[0].toJSON().color, 0);
    assert.equal(saved.embeds[0].toJSON().timestamp, time);
    assert.equal(saved.components[0].toJSON().components[0].custom_id, 'video_signup:join');
    assert.equal((await d.db.get(key)).visibility, 'staff');
    assert.equal(d.dashboards.get('editor').components.length, 0);
    assert.equal(d.dashboards.get('main').components[0].toJSON().components[0].label, 'Add Join Button');
});

test('adding the button to an untitled post leaves the original embed text intact', async () => {
    const d = fixture();
    d.post.embeds = [new EmbedBuilder().setDescription('Sign up for the recording')];
    await d.open(link);
    await d.click('main', 'toggle_join');
    await d.click('main', 'save_changes');
    assert.deepEqual(d.edits[0].embeds[0].toJSON(), { description: 'Sign up for the recording' });
});

test('slash option accepts a local ID and rejects an overwrite when another editor saved first', async () => {
    const d = fixture();
    await d.open(messageId);
    d.post.embeds[0].setTitle('Edited by someone else');
    await d.click('main', 'save_changes');
    assert.equal(d.edits.length, 0);
    assert.match(d.replies[0].content, /changed after you opened/);
    assert.equal(d.replies[0].flags, MessageFlags.Ephemeral);
});

test('saving a signup restores missing controls and honors a new volunteer and a staff closure', async () => {
    const d = fixture();
    const state = { channelId, capacity: 3, visibility: 'staff', members: [], closed: false };
    await d.db.set(key, state);
    d.post.content = signupPanel(state).content;
    await d.open(link);
    await d.db.set(key, { ...state, members: ['volunteer'], closed: true });
    await d.click('main', 'save_changes');
    assert.match(d.edits[0].content, /Closed.*1 \/ 3 joined/);
    assert.ok(d.edits[0].components[0].toJSON().components[0].disabled);
    assert.deepEqual((await d.db.get(key)).members, ['volunteer']);
});
