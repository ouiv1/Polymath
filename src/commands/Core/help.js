import {
    SlashCommandBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
} from "discord.js";
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { createEmbed } from "../../utils/embeds.js";
import {
    createSelectMenu,
} from "../../utils/components.js";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CATEGORY_SELECT_ID = "help-category-select";
const ALL_COMMANDS_ID = "help-all-commands";
const BUG_REPORT_BUTTON_ID = "help-bug-report";
const HELP_MENU_TIMEOUT_MS = 5 * 60 * 1000;

const CATEGORY_ICONS = {
    Core: "ℹ️",
    Moderation: "🛡️",
    Economy: "💰",
    Music: "🎵",
    Fun: "🎮",
    Leveling: "📊",
    Utility: "🔧",
    Ticket: "🎫",
    Welcome: "👋",
    Giveaway: "🎉",
    Counter: "🔢",
    Tools: "🛠️",
    Search: "🔍",
    "Reaction Roles": "🎭",
    Community: "👥",
    Birthday: "🎂",
    "Join To Create": "🔌",
    Verification: "✅",
};

function formatCategoryName(rawCategory) {
    return rawCategory
        .replace(/_/g, ' ')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/\b\w/g, (char) => char.toUpperCase());
}

export async function createInitialHelpMenu(client) {
    const commandsPath = path.join(__dirname, "../../commands");
    const categoryDirs = (
        await fs.readdir(commandsPath, { withFileTypes: true })
    )
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name)
        .sort();

    const options = [
        {
            label: "📋 All Commands",
            description: "Browse every available command in a single list",
            value: ALL_COMMANDS_ID,
        },
        ...categoryDirs.map((category) => {
            const categoryName = formatCategoryName(category);
            const icon = CATEGORY_ICONS[categoryName] || "🔍";
            return {
                label: `${icon} ${categoryName}`,
                description: `View commands in the ${categoryName} category`,
                value: category,
            };
        }),
    ];

    const embed = createEmbed({
        title: '🦇  Polymath  •  The Crimson Court',
        description: 'Choose a category below or start with one of these commands.',
        color: 'primary',
        thumbnail: client.user?.displayAvatarURL?.({ size: 1024 }),
        fields: [
            {
                name: 'Midnight sessions',
                value: [
                    'Join voice and use `/play` with a title or link.',
                    'See what’s next with `/queue` or pause with `/music pause`.',
                    '`/reminder set` schedules a message with an optional ping and image. Try `time:1h30m repeat:1w` for weekly reminders.',
                ].join('\n'),
                inline: false,
            },
            {
                name: 'Roles and embeds',
                value: [
                    'Use `/embedbuilder` → **🎬 Add Join Button** for video volunteers. **Video Signups** sets privacy and limits.',
                    'To update a post, choose **Edit Existing**, paste its message link and select **Save Changes**.',
                    '`/reactroles setup` creates a panel. Edit it with `/reactroles dashboard`.',
                    '`/polymath role give` and `/polymath role take` change a member’s roles.',
                    '`/polymath colors set` changes embed colors for the server, a category or a command.',
                ].join('\n'),
                inline: false,
            },
            {
                name: 'Night watch',
                value: [
                    'Start with `/configwizard` and `/logging dashboard`.',
                    'Use `/logging deleted` for private deletion previews. Toggle **Voice** in the logging dashboard.',
                    'Use `/purge message` with a message link or `/purge amount` with filters. Set `preview:true` to check first.',
                    '`/polymath guard setup` controls spam and raid protection.',
                    'Server owners can pause Polymath with `/polymath security lock`.',
                    '`/commands dashboard` manages command access.',
                ].join('\n'),
                inline: false,
            },
        ],
    });

    embed.setFooter({ text: 'Polymath  •  Menu closes in 5 minutes' });

    const bugReportButton = new ButtonBuilder()
        .setCustomId(BUG_REPORT_BUTTON_ID)
        .setLabel("Report Bug")
        .setStyle(ButtonStyle.Danger);

    const supportButton = new ButtonBuilder()
        .setLabel(process.env.SUPPORT_SERVER_URL ? "Support Server" : "Polymath on GitHub")
        .setURL(process.env.SUPPORT_SERVER_URL || "https://github.com/ouiv1/Polymath")
        .setStyle(ButtonStyle.Link);

    const selectRow = createSelectMenu(
        CATEGORY_SELECT_ID,
        "Select to view the commands",
        options,
    );

    const buttonRow = new ActionRowBuilder().addComponents([
        bugReportButton,
        supportButton,
    ]);

    return {
        embeds: [embed],
        components: [buttonRow, selectRow],
    };
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName("help")
        .setDescription("Displays the help menu with all available commands"),

    async execute(interaction, guildConfig, client) {
        
        await InteractionHelper.safeDefer(interaction);
        
        const { embeds, components } = await createInitialHelpMenu(client);

        await InteractionHelper.safeEditReply(interaction, {
            embeds,
            components,
        });

        setTimeout(async () => {
            try {
                if (!InteractionHelper.isInteractionValid(interaction)) {
                    return;
                }

                const closedEmbed = createEmbed({
                    title: "Help menu closed",
                    description: "Help menu has been closed, use /help again.",
                    color: "secondary",
                });

                await InteractionHelper.safeEditReply(interaction, {
                    embeds: [closedEmbed],
                    components: [],
                });
            } catch (error) {
                logger.debug('Help menu close edit failed (interaction may have expired):', error?.message);
            }
        }, HELP_MENU_TIMEOUT_MS);
    },
};
