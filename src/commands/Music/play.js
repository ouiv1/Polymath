import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { playQuery, replyMusicSuccess } from '../../services/music/musicActions.js';

export default {
    slashOnly: true,
    category: 'Music',
    data: new SlashCommandBuilder()
        .setName('play')
        .setDescription('Play a song or add it to the queue')
        .addStringOption((opt) =>
            opt.setName('query').setDescription('Song name or YouTube, Spotify or SoundCloud link').setRequired(true).setMaxLength(2000),
        )
        .addStringOption((opt) =>
            opt.setName('source').setDescription('Search service for song names. Links use their own service.').addChoices(
                { name: 'YouTube', value: 'ytsearch' },
                { name: 'Spotify (matched audio)', value: 'spsearch' },
                { name: 'SoundCloud', value: 'scsearch' },
            ),
        ),

    async execute(interaction, config, client) {
        const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferred) {
            return;
        }

        const result = await playQuery(client, interaction, interaction.options.getString('query'), interaction.options.getString('source'));
        await replyMusicSuccess(interaction, result.embed);
    },
};
