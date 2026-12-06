# Contributing

## Setup

Node.js 22.18 or newer, then:

```sh
npm ci
```

There is no build step: the CLI and the tests run the TypeScript sources directly.

## Checks

```sh
npm run typecheck
npm run lint
npm test
npm run config-check
```

`npm run check` runs all four. CI runs the same steps on every push and pull request.

## Tests

- Tests never talk to Discord. Use the in-memory server in `tests/fakes/fakeApi.ts` and the fixture in
  `tests/fakes/fixture.ts`. If you rely on a Discord behavior the fake does not model yet, add it to the fake
  together with a test.
- Build test IDs with `sf()` from `tests/fakes/ids.ts` instead of writing 17 to 20 digit numbers. The repository
  contains no such numbers, so a search for them only finds real Discord IDs that should not be there.
- Keep fixtures synthetic: no real server, channel, role or user names.

## Code

- TypeScript in strict mode, ES modules, no build output. Only syntax that Node can strip is allowed
  (`erasableSyntaxOnly`), so no enums or namespaces.
- The bot token is read only in `src/config/env.ts`; a lint rule rejects direct `process.env.DISCORD_TOKEN` access.
- CLI messages and code comments are currently in Turkish. Match the language of the module you change; a full
  translation is welcome as its own change.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`,
`refactor:`, `ci:` or `chore:`, with a short subject in the imperative mood, for example
`fix: keep channel position when the category is unchanged`.

Keep pull requests focused on one change, include tests for behavior changes, and make sure the checks pass.
