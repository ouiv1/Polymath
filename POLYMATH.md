# Polymath · The Crimson Court

The fork keeps the existing slash commands. Use `/help` for the new menu. The new staff tools share one `/polymath` command to fit [Discord's global command limit](https://docs.discord.com/developers/interactions/application-commands). Each action checks the caller's permissions. The theme applies to bot messages and status. The profile and banner stay under your control.

## Railway

Keep your existing bot service and database. Review the following [service variables](https://docs.railway.com/guides/variables) before the first deployment. Store credentials in Railway and keep them out of Git, Discord and screenshots.

| Setting | What to check |
| --- | --- |
| `DISCORD_TOKEN`, `CLIENT_ID` | Keep the existing bot token and application ID. |
| `DATABASE_URL` or `POSTGRES_URL` | Reference the existing PostgreSQL database. If both are set, `POSTGRES_URL` wins. No new tables are required. |
| `SUPPORT_SERVER_URL` | Optional Discord invite. The support button otherwise links to the fork. |
| `POSTGRES_CA_CERT` | If PostgreSQL uses a private certificate authority, provide its trusted PEM certificate. The database hostname must match the certificate. |
| `PROTECTED_ROLE_IDS` | Comma-separated Discord role IDs. Include staff and any other roles that the bot should leave alone. An invalid ID pauses changes covered by the role policy. |
| `LAVALINK_HOST`, `LAVALINK_PORT`, `LAVALINK_PASSWORD`, `LAVALINK_SECURE` | Choose a trusted music server. Use a hostname without a scheme. External hosts require TLS. An existing `LAVALINK_NODES` JSON array overrides these values. Leave `LAVALINK_NODES_FILE` unset unless you supply a trusted file. Without a valid configuration music stays disabled. |
| `CORS_ORIGIN` | Leave empty for server-to-server requests. For browser access list exact HTTPS origins separated by commas. Wildcards are ignored. |
| `LOG_MESSAGE_CONTENT`, `LOG_TO_FILE` | Both default to false. The first enables short, redacted excerpts of edited and deleted messages in Discord audit logs. The second enables rotating application logs on disk. Neither clears existing logs. |

Use one running bot instance so security locks, moderation counters and case writes stay coordinated. The Dockerfile runs Node 26 as a non-root user. On startup the bot restores locks from PostgreSQL before connecting to Discord. Production startup stops if storage or lock restoration fails. Use `/ready` for deployment readiness. Use `/health` only to check the web process. These endpoints no longer display internal metrics. The service does not need a public domain for Discord.

**Before deploying**, confirm PostgreSQL accepts verified TLS. The bot applies its own [PostgreSQL TLS settings](https://node-postgres.com/features/ssl) and ignores SSL parameters in the URL. If a private service cannot support verified TLS, `POSTGRES_SSL=false` is accepted only for a private `.railway.internal` hostname, loopback or the local Compose database. This turns off PostgreSQL TLS. Prefer a matching hostname and trusted CA. Never use the public database proxy for unencrypted traffic.

For local Compose, set a unique `POSTGRES_PASSWORD` in the ignored environment file. Use the existing database password if the volume already contains data. The web port binds only to loopback. If using the local music profile, configure `LAVALINK_HOST=lavalink`, port 2333 and a unique shared password.

## Discord setup

1. In the Developer Portal, open Polymath → Bot → Privileged Gateway Intents. Enable Server Members Intent and Message Content Intent for member events and message processing.
2. In Server Settings → Roles, place Polymath above the roles and members it should manage. Give it Manage Roles for role changes, and only the moderation permissions you intend to use. Ban Members, Kick Members, Manage Messages and Moderate Members control different actions.
3. Give it View Channel, Send Messages, Embed Links and Read Message History in panel and logging channels. For music, allow View Channel, Connect and Speak in the voice channel.
4. Run `/logging channel` with **Audit** and a private staff channel. In `/logging dashboard`, enable logging and the moderation, member and role events you want.
5. Check `/polymath guard status` for settings and audit destination. New configurations default to **Log only** for both options. Previously saved values still apply. Set `botalerts` to true in `/polymath guard setup` for a summary of sensitive permissions when a bot joins.

### Edited messages, deleted messages, images and voice activity

If logs are missing, run `/logging check` in the channel where an event happened. It privately checks the saved destination, permissions, enabled event counts and ignore filters. Deletions inside the audit channel are skipped to prevent loops.

1. Pick a staff-only text channel with `/logging channel destination:Audit channel:#staff-logs`. Hide it from @everyone and review which roles can read it. Give Polymath View Channel, Send Messages, Embed Links and Attach Files.
2. Open `/logging dashboard` → **Event Categories**. Enable **Messages** for edits and deletions, **Moderation** for purge actions and **Voice** for joins, moves and leaves by bots and members. Voice events record account, channel and time without recording audio. Ignoring either channel suppresses a move.
3. Run `/logging deleted text:true images:true` to opt in to previews. Omit both options to check settings. Use `text:false images:false` to turn them off. The existing global `LOG_MESSAGE_CONTENT=true` override still enables excerpts for edits and individual member deletions. Tell members what the server logs and limit access to staff.

Edit previews follow the deleted text setting unless you override it with `/logging edited text:true` or `/logging edited text:false`. Use `/logging edited` to check the setting. Each text change by a member or another bot shows **Before** and **After** excerpts of up to 900 characters each, plus a link to the message. If the original was unavailable, the log says so. Polymath skips its own edits, edits in the audit channel and updates that only refresh link previews.

With previews enabled, deleted text appears as a quote in the audit channel. Image uploads appear inline and spoilers stay covered. The log identifies the author when available. Discord's deletion event does not identify who deleted the post. Polymath records the moderator for its own purges.

Text excerpts redact links and common secrets. A temporary backup holds up to 1,000 redacted excerpts for ten minutes in case Discord evicts the message. Single deletion previews show up to 1,500 characters. Bulk previews can be shorter. Image previews require a private audit channel and use a temporary memory cache of up to three PNG, JPEG, GIF or WebP uploads per message, each at most 2 MiB. The image cache lasts up to ten minutes and can evict earlier at 500 messages or 32 MiB. Restarting clears both caches. External links, age-restricted channels and ephemeral uploads are excluded from image capture. Posted audit copies stay until removed from Discord.

### Purge messages

Use `/purge message:<message link or ID>` for one post in the current channel. For several, try `/purge amount:10 type:images preview:true`. Preview shows the count and up to five links without deleting anything. Run again without preview to delete current matches. The selection is recalculated each time.

Bulk purge searches the latest 100 messages for up to 100 matches less than 14 days old. Combine `user`, `contains` and `type` to narrow the selection. Types include bots, members, images, attachments and links. Pinned messages are skipped. Both you and Polymath need View Channel, Read Message History and Manage Messages.

### Emergency controls

Only the Discord server owner can use `/polymath security lock`, `/polymath security status` and `/polymath security unlock`. The owner can recover even if the Community command category is disabled inside the bot. Keep the owner able to run slash commands in Discord.

Locking pauses new commands, buttons and forms, automatic role assignments and automatic guard enforcement in this server. It requests a voice disconnect. Audit logs and unrelated scheduled jobs may continue. The lock does not change Discord permissions, freeze the server itself, cancel requests already sent, or undo completed actions. If a lock cannot be saved, it lasts only for the current process. Restore database access and repeat the lock before restarting. A failed unlock keeps the lock active.

### Protection and staff commands

- `/massban` and `/masskick` are slash-only. The caller needs Manage Server and the corresponding native permission. Specify a reason and up to five distinct current members. Confirm the private preview within 30 seconds. Both actions share a limit of one confirmed batch per server per minute. A restart resets this cooldown. A configured moderator role or bot-owner ID alone cannot authorize moderation commands with declared Discord permissions.
- The role policy protects configured moderator and administrator roles, designated IDs and roles with sensitive permissions. Automatic assignments, level rewards and self-service role panels also block roles that open a private channel. Authorized staff can still give ordinary private roles manually. The policy leaves existing memberships in place.
- For an existing verification panel, use `/verification dashboard` → **Change Verified Role** and select the role again. For a new panel, use `/verification setup`. Polymath needs **Manage Roles** and a role above the verified role.
- If the role opens channels hidden from @everyone, a server administrator must review the list. Select **Approve Member Access** only if every channel and category shown is intended for anyone who presses **Verify** or runs `/verify`. Cancel if a staff or restricted channel appears. Adding another private channel to the role requires a new review before Polymath can assign it again.

- `/polymath guard setup` changes only supplied settings. Defaults flag 6 messages from one account in 5 seconds, 5 distinct user or role mentions in one message, or 8 distinct eligible joins in 30 seconds. Staff, the owner and bots are exempt. Counters reset at restart.
- **Delete** removes flagged messages. **Timeout** applies a five-minute timeout to eligible arrivals at or above the join threshold whose accounts are under 24 hours old. Earlier arrivals are left alone. These modes require Manage Messages and Moderate Members respectively. Guard configuration requires Manage Server.
- `/polymath guard identify` shows the account age and [Discord bot flag](https://docs.discord.com/developers/resources/user). A standard account can still be automated. Join logs label bots separately.
- Existing `/ban`, `/kick`, `/timeout`, `/warn` and `/cases` remain available. Use `/polymath role give` or `/polymath role take` with a member, role and optional reason. The caller needs Manage Roles. Both the caller and bot must outrank the target and role. Managed, staff and other sensitive roles are blocked.

### Reminders

Run `/reminder set time:30m message:Start practice` to ping yourself in the current channel in half an hour. Only you see the confirmation. Everyone who can see the channel can read the reminder when it arrives.

- **Time** accepts delays like `20s`, `1h30m` or `1w 2d`, a date like `2028-03-15 18:00` (UTC), an explicit offset like `2028-03-15T18:00-04:00`, a Discord timestamp or Unix seconds. The confirmation shows your local time.
- **Audience** defaults to you. Choose a `user`, a `role`, or `no_ping:true`. Only the selected target can be pinged. Mentions in the message text are silent. You and Polymath must both be able to mention the role. The everyone role is blocked.
- **Channel** can be any text or announcement channel in the server where you and Polymath can post. Polymath needs Embed Links. If you include an image, you need Embed Links too.
- **Image** accepts one PNG, JPEG, GIF or WebP upload up to 2 MiB if you and Polymath have Attach Files. Alternatively, use `image_url` for a public HTTPS link that will still work at delivery time.

To repeat a reminder, try `/reminder set time:30m message:Start practice repeat:1w occurrences:4`. The first reminder arrives in 30 minutes, followed by three more a week apart. The optional `repeat` interval can be as short as `1m`. A day is always 24 hours. Choose 2 to 1,000 total sends or leave `occurrences` blank to continue until cancelled. If the bot misses several intervals, it sends one catch-up reminder and resumes the original schedule.

Use `/reminder list` to see your next delivery and remaining count privately. In `/reminder cancel`, search by message or paste the original ID to stop the whole series. You can have 10 pending reminders per server. Each series uses one slot. Cancelling or using `/wipedata` removes your queued messages and uploads.

Polymath checks every five seconds. PostgreSQL keeps reminders across restarts. A security lock pauses delivery, and overdue reminders expire after seven days. Polymath checks permissions again at delivery and drops reminders if access was revoked or the command was disabled. Temporary delivery failures get up to two retries, 30 seconds apart.

### Embed colors

With **Manage Server**, run `/polymath colors set` and pick a preset or enter six hex digits with or without `#`. The bot shows a private preview and saves the change for this server. Use the optional **target** field to search for a command, category or automated feature.

| To change | Example |
| --- | --- |
| Server default | `/polymath colors set color:#980C30` |
| Reaction-role panels | `/polymath colors set color:purple target:reactroles` |
| Music category | `/polymath colors set color:teal target:music` |
| One command | `/polymath colors set color:#336699 target:queue` |
| Welcome messages | `/polymath colors set color:gold target:welcome` |

Use `/polymath colors show` to list overrides or add a target to preview its color. Run `/polymath colors reset target:queue` to inherit the music color again. Reset without a target removes only the server default. Choose `target:all` to clear all theme settings for this server.

Changes apply when the bot sends or updates an embed. A command override takes priority over its category, then the server default, then the original colors. A server default also recolors status messages, including errors. Explicit panel colors, colors chosen in `/embedbuilder` and `/hexcolor` samples keep their chosen shade.

### Images in the embed builder

Run `/embedbuilder` and click **Set Images**. Drag a PNG, JPEG, GIF or WebP into **Large image** or **Thumbnail**, or click the box to browse. You can fill both boxes at once, use image URLs instead, or mix a file and a link. An upload takes priority over a link for the same box.

Submit to preview your changes. Blank fields keep the current images. Use **Remove existing images** to clear either one. **Post Embed** also works with just an image. Polymath needs **Attach Files** in the destination channel to publish uploads and keep them attached to the post.

### Video signups in the embed builder

1. Run `/embedbuilder` and use **Edit Content** to describe the video, recording time and what volunteers will do.
2. Click **🎬 Add Join Button** at the top. The greyed-out buttons are a preview. The default list is staff-only with unlimited spots.
3. Optionally open **Video Signups** to let everyone in the channel view names or set a limit of 1 to 999 participants.
4. Select **Post Embed** and the destination channel. Staff need **Manage Messages** in that channel. Members can now use **🎬 Join Video** under the embed.

Each post has its own list and shows the participant count and who can see names. **Join Video** adds your Discord account once. **Leave** removes you and frees a spot, even when signups are closed. **View List** shows names in a private reply, 20 at a time, without pinging anyone. On staff-only posts, members can check their own status and only staff can see the roster.

Staff can use **Close Signups** and **Reopen Signups** on the post. The list survives bot restarts. Signing up expresses interest in participating. Confirm recording and publishing permissions separately.

### Edit a posted embed

1. Use **Copy Message Link** on the original Polymath post. Run `/embedbuilder`, click **Edit Existing** and paste the link. You can also use the command’s `edit` option with the link or a message ID from the current channel.
2. Change the content or click **🎬 Add Join Button**. If the signup preview is already visible, saving will restore missing controls.
3. Click **Save Changes** to update the original message in place. Closing the editor without saving leaves the post alone.

Use a single standalone Polymath embed or a video signup in this server. The editor checks your **Manage Messages** permission in the original channel. It preserves volunteers and the current open or closed status. Once someone joins, you can close signups but cannot remove the list, make a private list public or set a limit below the number already signed up.

### Emoji role panels

An administrator can run `/reactroles setup` with a channel, title, description, `role1` and `emoji1`. Add up to five pairs at creation. Use a single emoji like 🩸 or a local name like `:moon:`. Blank emoji fields default to 🦇.

To color just one panel, supply the optional `color` field during setup. For an existing post, open `/reactroles dashboard`, select the panel and choose **Edit Text & Color**. Enter a hex color or leave it blank to inherit the current theme. Submitting the form updates that post immediately.

Open `/reactroles dashboard` as an administrator and select an existing panel. Each server can have five panels with up to 25 roles each. Saving changes updates the original post in place.

- Pick a role in the first dropdown to edit its emoji, label, description and position. Position 1 goes first. Each role’s emoji appears in the public list, the dropdown and the member’s private confirmation. Leave the label blank to follow the Discord role name.
- Use **Add or remove a role** to change which roles the panel offers. Removing an option leaves existing memberships intact.
- **Edit Text & Color** also controls the role list heading and footer. A blank footer restores the automatic selection instructions.
- **Set Images** accepts uploads and URLs for a large image and thumbnail. Uploaded files stay with the post across edits. If the post is deleted, upload those files again after reposting.
- **Menu Settings** changes the dropdown prompt and the maximum number of choices. Enter 1 for single selection, 2–25 for a limit, or leave the limit blank to allow all. Members select every role they want to keep, or clear the menu to remove their selections. A new limit applies when members next use the panel.
- **Pause** disables the menu without changing anyone’s roles. **Resume** reopens it.

### Music

Join voice, then use `/play` with a link or a title. Choose YouTube, SoundCloud or Spotify from **source** for a title search. A link determines its own service. Use `/queue`, `/nowplaying` and `/music` for playback controls.

Use a [Lavalink 4.2 or newer node with DAVE support](https://github.com/lavalink-devs/Lavalink/releases/tag/4.2.0). Check for [YouTube source support](https://github.com/lavalink-devs/youtube-source), SoundCloud and [LavaSrc](https://github.com/topi314/LavaSrc) with Spotify enabled. Configure search credentials and playable sources on the node. Spotify metadata is used to match audio elsewhere, so a match may be missing or differ from the original. Public node capabilities can change.

## Local checks

Run `npm test` with the locked dependencies installed. The tests use simulated Discord and storage responses. After deployment, verify a disposable role, a log-only rule and a track from each enabled music source.
