import { LabelBuilder, ModalBuilder, RadioGroupBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';

const choices = [
    { label: 'Off', value: 'off' },
    { label: 'Staff only', value: 'staff' },
    { label: 'Everyone in this channel', value: 'public' },
];

export function signupModal(id, settings) {
    const selected = settings?.visibility ?? 'staff';
    const visibility = new RadioGroupBuilder().setCustomId('signup_visibility').setRequired(true)
        .addOptions(choices.map(option => ({ ...option, default: option.value === selected })));
    const capacity = new TextInputBuilder().setCustomId('signup_capacity')
        .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(3).setPlaceholder('Unlimited');
    if (settings?.capacity) capacity.setValue(String(settings.capacity));
    return new ModalBuilder().setCustomId(id).setTitle('Video Signups').addLabelComponents(
        new LabelBuilder().setLabel('Who can see the signup list?')
            .setDescription('Choose Staff only to keep names private to members with Manage Messages in the destination.')
            .setRadioGroupComponent(visibility),
        new LabelBuilder().setLabel('Maximum participants')
            .setDescription('Enter 1–999 or leave blank for unlimited signups.').setTextInputComponent(capacity),
    );
}

export function readSignups(fields) {
    const visibility = fields.getRadioGroup('signup_visibility');
    if (visibility === 'off') return { settings: null };
    if (visibility !== 'staff' && visibility !== 'public') return { error: 'Choose who can see the signup list.' };
    const limit = fields.getTextInputValue('signup_capacity').trim();
    if (limit && !/^[1-9]\d{0,2}$/.test(limit)) {
        return { error: 'Enter a whole number from 1 to 999 or leave the limit blank.' };
    }
    return { settings: { visibility, capacity: limit ? Number(limit) : null } };
}

export function signupSummary(settings) {
    if (!settings) return 'Off';
    const audience = settings.visibility === 'public' ? 'Everyone in the destination channel' : 'Staff only';
    const limit = settings.capacity ? 'Limit of ' + settings.capacity : 'Unlimited';
    return 'List visible to ' + audience + ' · ' + limit;
}
