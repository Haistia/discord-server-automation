# discord-server-automation

A command-line tool for changing one Discord server through reviewed plans. You describe the change in a JSON
plan, the tool dry-runs it against the live server, you approve it with a code, the tool applies it, checks the
result and can roll it back.

It is not a bot that stays online. It runs when you call it, talks to the Discord REST API and exits.

## Why

Discord's settings screens make it easy to change channels, roles and permissions, and hard to answer the
questions that come later: what changed, who approved it, and how do I undo it. One wrong permission overwrite
can expose a private channel, and a deleted role or channel cannot be brought back with the same ID.

discord-server-automation puts every change on the path that infrastructure changes usually take: a written plan,
a dry run that shows old and new values with a risk level, an explicit approval, an applied run with a record of
what happened, a verification step and a rollback plan. The same gate helps when a coding agent writes the plans:
the agent can prepare and dry-run a plan, but apply only runs a plan whose content hash matches the code from the
dry run a person reviewed, and only if the server has not changed since that dry run.

## How it works

```text
plan.json --> npm run plan --> dry-run report + approval code
                                  |  (a person reads the report)
                                  v
              npm run apply -- plan.json --confirm <code>
                                  |
                  checks, backup, ordered writes, run journal
                                  v
              verification against the live server --> npm run rollback (if needed)
```

1. **Read.** `npm run audit` takes a read-only snapshot of the server, writes a dated backup and audit reports.
   The reports and `data/reports/<date>_SERVER_STRUCTURE.json` give you the channel and role IDs for a plan.
2. **Plan.** A plan is a JSON file with a list of operations (see [Plan files](#plan-files)). The schema rejects
   unknown fields, so a typo fails instead of being ignored.
3. **Dry run.** `npm run plan -- <plan.json>` reads the live server, compares every operation with the current
   state and labels it low, medium or high risk, or "already in place". It lists blockers, warnings and how
   each step can be undone, stores the result as `data/plans/<plan-id>.dryrun.json` with a Markdown summary
   (`.dryrun.md`), and prints the approval code: the first 8 hex characters of the SHA-256 hash of the plan and
   the content files it uses.
4. **Apply.** `npm run apply -- <plan.json> --confirm <code>` reads the server again and refuses to write when
   any of these is true:
   - the plan or one of its content files changed after the dry run, or the code does not match;
   - the server ID or name does not match the configuration;
   - the objects the plan touches changed since the dry run (a fingerprint of their live state);
   - the dry-run record is older than 24 hours, dated in the future, or does not match a fresh analysis of the
     same plan (for example because the file was edited by hand);
   - the plan contains a high-risk operation and `--high-risk` was not given.

   Otherwise it writes a backup, lifts the write lock, runs the operations in order, stops at the first failure
   and restores the lock. Each step's previous state, result and inverse operations go to `data/runs/<run-id>.json`.
   Requests that Discord records in the server audit log carry the reason
   `discord-server-automation: <plan-id> #<step> <summary>`.
5. **Verify.** After applying, the tool reads the server again and checks every step against the intended
   state. An HTTP 200 alone does not count as success, and a failed or skipped step never counts as done.
6. **Roll back.** `npm run rollback -- <run-id|latest>` builds a new plan from the recorded inverse operations,
   in reverse order, and dry-runs it. Applying that plan goes through the same approval code.

### Safety rules in the code

- **Read-only by default.** The REST client starts with writes locked; every write method throws before a
  request is sent unless `apply` has lifted the lock after all checks (`src/discord/rest.ts`,
  `src/executor/execute.ts`). `health`, `audit`, `backup`, `diff`, `plan`, `validate` and `rollback` never write
  to Discord.
- **One server.** Every server-scoped call uses the configured ID. Channel, message and webhook targets are
  checked to belong to that server before any write.
- **Risk packaging.** Deletions, high-risk operations and three or more permission changes each have to be in
  their own plan. Five or more deletions need `"acknowledge": ["mass-deletion"]`. Changing server features
  (for example Community) needs `community-settings`, and removing Administrator, Manage Server or Manage Roles
  needs `admin-access-reduction`.
- **Hierarchy.** Editing a role at or above the bot's highest role is reported as a blocker instead of being
  attempted, and so is deleting or renaming an integration-managed role. Role positions are compared with
  Discord's tie rule: for equal positions, the older role (smaller ID) is higher.
- **No accidental pings.** Messages are sent with mentions disabled unless the plan allows them; an `@everyone`
  mention is a high-risk operation. Onboarding options cannot hand out roles with moderation or admin
  permissions.
- **Retries.** GET, PATCH and PUT are retried at most twice on timeouts, connection resets and 5xx responses.
  POST and DELETE are never retried, and a write whose result is unknown is reported instead of repeated, so a
  timeout cannot create a duplicate channel, role or message.
- **Circuit breaker.** After 15 responses with status 401 or 403 the client stops sending requests.
- **Idempotent messages.** Each bot message in a plan has a `key`. The key is recorded in
  `data/state/messages.json`, and a message with the same key is never sent twice.
- **Secrets.** The token is read only from `.env`. The token, token-shaped strings and webhook URLs are masked in
  console output, reports, backups and run journals, and every file the tool writes (other than `.env` itself)
  is checked first: the write stops with `SecretLeakError` if a secret is still in it. Webhook tokens are never
  written to disk. `npm run config-check` scans the project for leaked tokens without using the network.

## Requirements

- Node.js 22.18 or newer. The CLI runs the TypeScript sources directly with Node's built-in type stripping,
  so there is no build step.
- A Discord application with a bot user that has joined your server. Administrator is the simplest setup. A
  narrower role works for most plans: Manage Channels, Manage Roles, Manage Webhooks, Manage Server (server
  settings, Community, onboarding), View Channels, Send Messages, Read Message History, Pin Messages, and
  Manage Messages if you delete other users' messages.
- The bot's role has to be above every role it should edit. Only someone above it (usually the owner) can move
  it in Server Settings > Roles.
- No privileged gateway intents are needed.

## Install

```sh
git clone https://github.com/Haistia/discord-server-automation
cd discord-server-automation
npm ci
cp .env.example .env        # on Windows: copy .env.example .env
```

## Configuration

All settings live in `.env` (see [`.env.example`](.env.example)). `.env` is git-ignored.

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token from the Developer Portal, without a `Bot ` prefix. |
| `DISCORD_GUILD_ID` | yes, except for `health` | The one server to manage. If empty, `npm run health` lists the bot's servers and writes the ID when there is exactly one. |
| `EXPECTED_GUILD_NAME` | recommended | Exact server name. If the live name differs, `apply` refuses to write and the other commands warn. |
| `MAX_RATE_LIMIT_WAIT_MS` | no | Longest wait for one rate-limited request, 1000 to 900000 (default 120000). A longer wait stops the command with a "try again in N seconds" message. |

Then check the setup:

```sh
npm run config-check   # offline: .env is git-ignored, token format, leak scan
npm run health         # DNS, TLS, REST, Gateway, bot identity, server access, role hierarchy
```

## Usage

| Command | What it does | Writes to Discord |
|---|---|---|
| `npm run health` | Environment, network (DNS, TLS, REST, WebSocket), bot identity, Gateway login, server access and the bot's place in the role hierarchy | no |
| `npm run config-check` | Checks that `.env` is git-ignored and untracked, validates the token format, scans the project for leaked tokens and webhook URLs | no |
| `npm run audit` | Read-only inspection, backup and reports in `data/reports/` | no |
| `npm run backup` | Dated JSON backup in `data/backups/` with a SHA-256 index | no |
| `npm run diff -- [backup] [backup\|live]` | Differences between two backups, or a backup and the live server (default: latest backup and live) | no |
| `npm run plan -- <plan.json>` | Validates and dry-runs a plan, prints the approval code | no |
| `npm run apply -- <plan.json> --confirm <code> [--high-risk]` | Applies an approved plan, then verifies it | **yes** |
| `npm run validate -- <run-id\|latest\|plan.json>` | Compares a run, or a plan's target state, with the live server | no |
| `npm run rollback -- <run-id\|latest>` | Builds and dry-runs a rollback plan for a run | no |
| `npm run runs` | Lists past runs | no |
| `npm run check` | Typecheck, lint, tests and config check | no |

A full round trip with the example plan in [`examples/`](examples/2026-12-06_staff-category.json), which creates
a private STAFF category, a channel inside it and a pinned notice:

```sh
npm run audit
cp examples/2026-12-06_staff-category.json data/plans/
# edit data/plans/2026-12-06_staff-category.json:
#   replace REPLACE_WITH_GUILD_ID and REPLACE_WITH_STAFF_ROLE_ID with IDs from the audit report
npm run plan -- data/plans/2026-12-06_staff-category.json
# read data/plans/2026-12-06_staff-category.dryrun.md, then run the command printed at the end:
npm run apply -- data/plans/2026-12-06_staff-category.json --confirm <code>
npm run validate -- latest
npm run rollback -- latest   # prints the rollback plan's path and its own approval code
```

If Discord rate-limits a channel rename or the command stops halfway, run `npm run plan` again: steps that were
already applied show up as "already in place" and the new dry run gives a new approval code for the rest.

## Plan files

The schema is [`src/planner/schema.ts`](src/planner/schema.ts). A plan has an `id` of the form
`YYYY-MM-DD_short-name` (the file name must match), a `title`, the `guildId`, a `createdAt` timestamp and a list
of `operations`. Optional fields: `description`, `author` (`human`, `agent` or `tool`) and `acknowledge`.

```json
{
  "schemaVersion": 1,
  "id": "2026-12-06_rename-rules",
  "title": "Rename the rules channel",
  "guildId": "<server id>",
  "createdAt": "2026-12-06T12:00:00+00:00",
  "operations": [
    { "op": "channel.update", "id": "<channel id>", "set": { "name": "server-rules" } }
  ]
}
```

| Operation | Changes |
|---|---|
| `channel.create`, `channel.update`, `channel.delete` | Text, voice, category, announcement, forum, stage and media channels: name, topic, NSFW, slow mode, bitrate, user limit, category, position, permission sync |
| `overwrite.set`, `overwrite.delete` | A channel permission overwrite for a role, a member or `@everyone` |
| `channel.positions` | Channel order and category moves |
| `role.create`, `role.update`, `role.delete` | Role name, color, hoist, mentionable, permissions, unicode emoji |
| `role.positions` | Role order |
| `message.send`, `message.edit` | Bot messages identified by `key`, with inline `content`, a `contentFile` or embeds, optionally pinned |
| `message.pin`, `message.unpin`, `message.delete` | Pins and deletion |
| `webhook.create`, `webhook.update`, `webhook.delete` | Channel webhooks |
| `guild.update` | Server name, description, system, rules, updates, safety and AFK channels, verification level, content filter, notifications, locale, features |
| `onboarding.set` | Onboarding prompts, options and default channels |
| `welcome-screen.set` | The Community welcome screen |

Other rules:

- Permissions use the `PermissionFlagsBits` names from discord.js, for example `ViewChannel` or `SendMessages`.
  An unknown name is rejected with the closest valid name as a hint.
- An object created earlier in the same plan can be used later through a reference: give it `"ref": "staff"`
  and use `"$ref:staff"` wherever an ID is expected.
- Long message texts live in `data/content/` and are referenced with `contentFile`. Paths cannot leave that
  folder. Changing a content file changes the plan hash, so the old approval code stops working.

## Architecture

TypeScript on Node.js, [discord.js](https://discord.js.org) for the REST client, API types and the Gateway check,
[zod](https://zod.dev) for the plan schema, [vitest](https://vitest.dev) for tests. State is kept in plain JSON,
JSONL and Markdown files under `data/`; there is no database.

| Path | Responsibility |
|---|---|
| `src/config/` | Loads and validates `.env` |
| `src/discord/` | REST client (write lock, server lock, retry policy, circuit breaker), permission math, error messages, Gateway and network diagnostics |
| `src/inventory/` | Read-only snapshot of the server, channel and role ordering, snapshot diff |
| `src/backup/` | Dated backups with a SHA-256 index and a manifest |
| `src/analysis/`, `src/reports/` | Audit findings, naming suggestions, bot recognition, Markdown and JSON reports |
| `src/planner/` | Plan schema and loading, target state, risk rules, dry-run analysis, state fingerprint, output |
| `src/executor/` | Apply: refusal checks, ordered execution, run journal with inverse operations |
| `src/validation/` | Verification of a run or a plan against the live server |
| `src/rollback/` | Rollback plan from a run journal |
| `src/state/` | Registry of messages the bot has sent |
| `src/audit/` | JSONL event log in `data/audit/` |
| `src/cli/` | One module per command |
| `tests/` | Vitest suites. `tests/fakes/fakeApi.ts` is an in-memory Discord server that enforces the write lock, the server lock, channel name normalization, the role hierarchy and other API rules |

Everything under `data/` (plans, dry runs, content, backups, run journals, reports, audit log, message registry)
is git-ignored, because it describes a real server. If you want to version your plans, do it in a private
repository and adjust `.gitignore` there.

## Limitations

- CLI output, reports, dry-run summaries and validation errors are in Turkish, and so are the code comments.
  The tool was first written for a Turkish-speaking community; translating the messages is open work.
- The audit's naming suggestions translate English channel names into Turkish, with a word list aimed at gaming
  communities.
- One server per configuration.
- Deletions cannot be rolled back. The rollback plan lists them as irreversible; a deleted channel or role can be
  re-created from a backup, but it gets a new ID and the message history is gone.
- It does not read other users' message contents or the member list, so it cannot moderate or act on messages.
  Role member counts come from Discord's role member count endpoint.
- Settings that are missing from the public API, such as the Server Guide, and the dashboards of third-party
  bots have to be changed by hand.
- Discord limits channel name and topic changes to about two per channel every ten minutes. When the wait is
  longer than `MAX_RATE_LIMIT_WAIT_MS`, the command stops and says when to try again.
- The tests run against the in-memory fake, not against Discord. The fake covers the API rules the tool relies
  on, but a Discord API change can still break a step; the verification step is there to catch that.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and checks, and [SECURITY.md](SECURITY.md) for reporting a
vulnerability.

Built and maintained by Batuhan Erdal (BatuEnchant, https://batuenchant.com).

## License

MIT, see [LICENSE](LICENSE).
