import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, ComponentType, ModalSubmitFields } from 'discord.js';
import { readRoleOptions, roleOptionsModal } from '../src/commands/Reaction_roles/modules/roleOptions.js';
import { DEFAULT_EMOJI } from '../src/services/reactionRolePanel.js';

const mention = '<a:fang:123456789012345678>';
const guild = {
    roles: { cache: new Collection([['news', { name: 'News alerts' }]]) },
    emojis: { cache: new Collection([['123456789012345678', {
        name: 'fang', available: true, roles: { cache: new Collection() }, toString: () => mention,
    }]]) },
};
const panel = {
    roles: ['chat', 'news', 'art'],
    emojis: { chat: '💬', news: mention },
    roleLabels: { chat: 'Community', news: 'Updates' },
    roleDescriptions: { chat: 'Talk to others', news: 'Get announcements' },
};

function editor(saved = panel) {
    const modal = roleOptionsModal('rr_edit_news', saved, guild, 'news').toJSON();
    const inputs = Object.fromEntries(modal.components.map(({ component }) => [component.custom_id, component]));
    function submit(values, current = saved) {
        const fields = new ModalSubmitFields(modal.components.map(({ component }) => ({
            type: ComponentType.Label,
            component: {
                customId: component.custom_id, type: component.type,
                value: values[component.custom_id] ?? component.value,
            },
        })));
        return readRoleOptions(fields, current, guild, 'news');
    }
    return { modal, inputs, submit };
}

test('role editor serializes saved values and a one-based position and round-trips unchanged', () => {
    const { modal, inputs, submit } = editor();
    assert.equal(modal.custom_id, 'rr_edit_news');
    assert.equal(modal.components.length, 4);
    assert.equal(inputs.emoji.value, mention);
    assert.equal(inputs.label.value, 'Updates');
    assert.equal(inputs.description.value, 'Get announcements');
    assert.equal(inputs.position.value, '2');
    assert.equal(inputs.position.required, true);
    assert.equal(inputs.label.max_length, 100);
    assert.equal(inputs.description.max_length, 100);
    for (const key of ['emoji', 'label', 'description']) assert.equal(inputs[key].required, false);
    assert.deepEqual(submit({}).changes, panel);
});

test('reordering uses the latest panel and preserves other edits without mutating the original', () => {
    const { submit } = editor();
    const current = {
        ...panel, roles: ['new', 'art', 'chat', 'news'],
        emojis: { ...panel.emojis, new: '✨' }, roleLabels: { ...panel.roleLabels, art: 'Artwork' },
    };
    const before = structuredClone(current);
    const { changes } = submit({ position: '1', label: ' Press ', description: ' Weekly ', emoji: '👩🏽‍🚀' }, current);
    assert.deepEqual(changes, {
        roles: ['news', 'new', 'art', 'chat'],
        emojis: { chat: '💬', news: '👩🏽‍🚀', new: '✨' },
        roleLabels: { chat: 'Community', news: 'Press', art: 'Artwork' },
        roleDescriptions: { chat: 'Talk to others', news: 'Weekly' },
    });
    assert.deepEqual(current, before);
    assert.deepEqual(submit({ position: '3' }).changes.roles, ['chat', 'art', 'news']);
});

test('blank fields restore defaults and older panels can use server emoji without freezing role names', () => {
    const { changes } = editor().submit({ emoji: '', label: ' ', description: '' });
    assert.deepEqual(changes.emojis, { chat: '💬', news: DEFAULT_EMOJI });
    assert.deepEqual(changes.roleLabels, { chat: 'Community' });
    assert.deepEqual(changes.roleDescriptions, { chat: 'Talk to others' });
    const { inputs, submit } = editor({ roles: ['news'] });
    assert.equal(inputs.label.placeholder, 'News alerts');
    assert.equal(inputs.label.value, '');
    assert.deepEqual(submit({ emoji: ':fang:' }).changes, {
        roles: ['news'], emojis: { news: mention }, roleLabels: {}, roleDescriptions: {},
    });
});

test('invalid emoji, excessive text, out-of-range positions and removed roles yield no changes', () => {
    const { submit } = editor();
    for (const values of [
        { emoji: ':missing:' }, { emoji: '🦇🦇' }, { label: 'a'.repeat(101) }, { description: 'b'.repeat(101) },
        ...['', '0', '-1', '1.5', '2x', '4'].map(position => ({ position })),
    ]) {
        const result = submit(values);
        assert.ok(result.error);
        assert.equal(result.changes, undefined);
    }
    assert.match(submit({}, { roles: ['art'] }).error, /no longer/);
    assert.match(submit({ position: '3' }, { roles: ['art', 'news'] }).error, /position/);
});
