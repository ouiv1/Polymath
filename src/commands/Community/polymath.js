import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import colors from './modules/colors.js';
import security from './modules/security.js';
import guard from '../Moderation/modules/guard.js';
import role from '../Moderation/modules/role.js';

// Keep the last available global command slot shared. Each group enforces
// its own permissions because role managers need not be server managers.
const groups = new Map([colors, guard, role, security].map(group => [group.data.name, group]));
const data = new SlashCommandBuilder()
    .setName('polymath')
    .setDescription('Manage embed colors, server protection and member roles')
    .setContexts(InteractionContextType.Guild);

for (const { data: definition } of groups.values()) {
    data.addSubcommandGroup(group => {
        group.setName(definition.name).setDescription(definition.description);
        for (const subcommand of definition.options) group.addSubcommand(subcommand);
        return group;
    });
}

export default {
    slashOnly: true,
    data,
    async autocomplete(interaction, client) {
        const group = groups.get(interaction.options.getSubcommandGroup(false));
        return group?.autocomplete ? group.autocomplete(interaction, client) : interaction.respond([]);
    },
    async execute(interaction, config, client) {
        const group = groups.get(interaction.options.getSubcommandGroup());
        if (!group) {
            return interaction.reply({ content: 'This command is no longer available.', flags: MessageFlags.Ephemeral });
        }
        return group.execute(interaction, config, client);
    },
};
