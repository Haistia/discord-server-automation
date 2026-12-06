# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting instead:
the "Report a vulnerability" button on the repository's Security tab.

A useful report includes the commit you tested, the steps to reproduce, and what an attacker could do with it,
for example write to Discord without an approval code, act on a server other than the configured one, or get the
bot token or a webhook URL written to disk or printed.

Only the latest commit on the default branch is supported. There are no release branches yet.

## What this tool can do to a server

discord-server-automation acts with the permissions of your bot. If the bot has Administrator, `npm run apply` can:

- create, edit, reorder and delete channels and categories, and change their permission overwrites;
- create, edit, reorder and delete roles below the bot's highest role, including their permissions;
- send, edit, pin, unpin and delete messages (it only edits messages the bot sent itself; deleting another
  user's message needs Manage Messages);
- create, edit and delete webhooks;
- change server settings and features, onboarding and the welcome screen.

Every write goes through `apply`, for the server in `DISCORD_GUILD_ID` only, and only after the checks described
in the README: a matching approval code, an unchanged plan and server state since the dry run, a matching
server name, a pre-apply backup, and `--high-risk` for high-risk plans. All other commands are read-only and the
REST client refuses write requests while they run.

## What it cannot do

- Act on any server other than the configured one. Channel, message and webhook targets are checked to belong to
  that server before a write.
- Edit roles at or above the bot's highest role. This is Discord's rule; the dry run reports such steps as
  blockers.
- Kick, ban, time out or change the roles of members. The plan schema has no member operations.
- Read other users' message contents or the member list. It does not use privileged gateway intents.
- Undo a deletion. A deleted channel, role, message or webhook cannot be restored with its ID or history.

## The bot token

- The token belongs in `.env`, which is git-ignored. `npm run config-check` reports if `.env` is tracked by git
  and scans the project for token-shaped strings and webhook URLs.
- The token is sent only to Discord: the REST API and, in `npm run health`, one Gateway login. `health` also
  resolves `discord.com` through 1.1.1.1 to detect DNS tampering; no token is sent there.
- If the token may have leaked, reset it in the Developer Portal (Bot > Reset Token). The old token stops working
  at once.
- Keep "Public Bot" off in the Developer Portal so nobody else can add your bot; `health` warns when it is on.

## Data stored on disk

`data/` holds backups, reports, plans, dry runs, run journals, an event log and the registry of messages the bot
sent. These files contain your server's structure: IDs, channel and role names, permission settings, and the text
of the bot's own messages. They are git-ignored by default; keep them out of public repositories.

The tool does not store the bot token, webhook tokens or URLs, invite links, the member list, members' user names,
other users' message contents or the ban list.
