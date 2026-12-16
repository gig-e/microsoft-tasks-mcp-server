# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Common Development Commands

### Build and Development

```bash
pnpm install         # Install dependencies (pnpm 12)
pnpm run build       # Build with ts-builds (tsdown) to dist/ directory
pnpm run dev         # Build and run CLI in one command
pnpm run validate    # Full chain: format, lint, typecheck, test, build
pnpm run ci          # Same chain, check-only (no fixes); what CI runs
```

Build tooling is provided by **ts-builds** (3.x); package scripts delegate to the
`ts-builds` CLI. Output extension is forced to `.js` via `tsdown.config.ts` so the
`bin`/`main` paths and `./*.js` source imports keep resolving.

### Authentication and Setup

```bash
pnpm run auth        # Run interactive PKCE sign-in (opens browser, no server/port)
pnpm run setup       # Guided setup: credentials, sign-in, access mode, client config
pnpm run create-config # Generate mcp.json (no tokens embedded)
```

Published bins: `mstasks`/`microsoft-tasks-mcp-server` (server), `mstasks-setup`,
`mstasks-auth`, `mstasks-config`. The pre-rename bins (`mstodo`, `microsoft-todo-mcp-server`,
`mstodo-setup`, `mstodo-auth`, `mstodo-config`) stay in `package.json` pointing at the same files. Anything reachable as a global bin must resolve paths
against its own module location, never `process.cwd()`. `setup.ts` locates
`auth-server.js` as a sibling and spawns it with `process.execPath` (no shell; install
paths contain spaces).

`.env` is read from two places, package root first then `<configDir>/.env`; dotenv never
overrides an already-set variable, so the MCP client's `env` block beats both. `setup.ts`
writes to the repo root in a checkout and to the config dir for a global install, where
the package root is wiped on upgrade.

### Running the Server

```bash
pnpm run cli         # Run MCP server via CLI wrapper
pnpm start           # Same thing; both run dist/cli.js
```

`dist/cli.js` is the **only** runnable stdio entry; `bin`, `pnpm start` and `pnpm run cli`
all point at it. (The cloud connector's `dist/http-server.js` is a separate HTTP entry; see
below.) `dist/todo-index.js` is an import-only module that exports `startServer`;
running it directly does nothing on purpose. It cannot self-start: tsdown splits shared
code, so that file is a re-export shim around a hashed chunk whose `import.meta.url` never
equals `process.argv[1]`, and an `import.meta.url === process.argv[1]` guard there is dead
code that silently starts no server. Don't re-add one.

### Cloud Connector

```bash
pnpm run cloud-server     # HTTP server (dist/http-server.js), needs MSTASKS_BEARER_TOKEN
pnpm run seed-cloud-token # Re-encrypt the local token cache with MSTASKS_ENCRYPTION_KEY for Key Vault
```

Opt-in Azure Container Apps deployment of the same tool set over Streamable HTTP. Full
walkthrough in `docs/CLOUD_CONNECTOR.md`. Neither `http-server`, `seed-cloud-token` nor
`local-proxy` is a published bin.

## ts-builds & pnpm 12 Notes

Built with **ts-builds 4** (tsdown, vitest 5) on **pnpm 12**. Non-obvious, load-bearing constraints:

- **Node >= 22.18 required** (`engines`; the tsdown build floor). pnpm 11+ crashes on Node 20 (`ERR_UNKNOWN_BUILTIN_MODULE`). CI runs Node 22.18.0, 22.x, 24.x and 26.x; the publish workflow uses Node 24 (`.nvmrc`).
- **pnpm 12 needs `pnpm/action-setup@v6`** in CI. pnpm 12 also locks itself in a `packageManagerDependencies` block at the top of `pnpm-lock.yaml`. It may report "Agent skills awaiting approval" after an install; leave those unapproved.
- **Keep `globals` in `publicHoistPattern`** (`pnpm-workspace.yaml`). `eslint.config.js` imports `globals`, which `*eslint*` does not match. Without the explicit hoist line, resolution falls back to pnpm's incidental `.pnpm` virtual-store hoist, which passes locally but **fails CI** with `Cannot find package 'globals'`. It is load-bearing, not redundant; ts-builds only adds it for _new_ `init`s, it does not retro-fit this file.
- **First-party release-age excludes are globs, not pins.** `minimumReleaseAgeExclude` is `*functype*` + `ts-builds`. `pnpm add` auto-adds per-version pins for first-party packages within the 24h cooldown. Collapse them back to the glob (pins re-trip on every release).
- **`allowBuilds: esbuild: false`** is required under pnpm 11+ `strictDepBuilds` (esbuild's binary ships via `@esbuild/<platform>` optional deps; build script not needed).
- **tsdown emits `.js`, not `.mjs`.** `tsdown.config.ts` forces `outExtensions: () => ({ js: ".js" })` so the `bin`/`main` paths and `./*.js` imports resolve. Don't drop it.
- **`pnpm install` in a non-TTY shell** may abort with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`; prefix with `CI=true`. Note `CI=true` makes `--frozen-lockfile` the default, so add `--no-frozen-lockfile` when intentionally updating the lockfile.

## Architecture Overview

This is a Model Context Protocol (MCP) server that enables AI assistants to interact with Microsoft To Do and Planner private plans via the Microsoft Graph API. The codebase follows a modular architecture:

1. **MCP Server** (`src/todo-index.ts`): Core server implementing the MCP protocol with the To Do tools, the Planner tools, and the shared registration in `src/server-core.ts`; 33 tools in all
2. **CLI Wrapper** (`src/cli.ts`): Executable entry point
3. **Auth Flow** (`src/auth-server.ts`): One-shot interactive sign-in via MSAL Node `PublicClientApplication.acquireTokenInteractive()`: authorization code + PKCE, no client secret, no hand-rolled HTTP server (MSAL's own loopback server, bound to 127.0.0.1, handles the callback)
4. **MSAL Client** (`src/msal-client.ts`): Shared `PublicClientApplication` factory, scopes, and the encrypted MSAL cache plugin
5. **Token Manager** (`src/token-manager.ts`): Silent token acquisition (`acquireTokenSilent`) against the encrypted cache; no raw refresh token is ever held by app code
6. **Crypto Store** (`src/crypto-store.ts`): AES-256-GCM encryption of the token cache with a key derived from a machine identifier (`node-machine-id`), or from `MSTASKS_ENCRYPTION_KEY` when set (cloud mode). No native/compiled dependency
7. **Config Generator** (`src/create-mcp-config.ts`): Utility to create MCP configuration files (no tokens embedded)
8. **Access Modes** (`src/access-mode.ts`): Parses `MSTASKS_ACCESS_MODE` and classifies each tool as read/write/destructive
9. **Cross-List Helpers** (`src/agenda.ts`): Pure due-date bucketing, query matching, and the fan-out concurrency cap behind `search-tasks` and `get-agenda`
10. **Token Store** (`src/token-store.ts`): `TokenStore` behind the MSAL cache plugin: `LocalFileTokenStore` (default) or `KeyVaultTokenStore` (`MSTASKS_TOKEN_STORE=key-vault`, via `DefaultAzureCredential`)
11. **HTTP Server** (`src/http-server.ts`): Cloud connector entry: `StreamableHTTPServerTransport` on `node:http`, `/mcp` gated by a constant-time bearer check, unauthenticated `GET /health`
12. **Cloud Seeder** (`src/seed-cloud-token.ts`): Decrypts the local cache with whichever key wrote it (machine ID, then `MSTASKS_ENCRYPTION_KEY`, via `decryptWithAnyKey`) and re-encrypts it with `MSTASKS_ENCRYPTION_KEY`; no Azure SDK, upload is a manual `az keyvault secret set`
13. **Local Proxy** (`src/local-proxy.ts`): stdio ↔ HTTP relay for Claude Desktop (replaces `mcp-remote`); tracks `Mcp-Session-Id` and unwraps SSE-framed responses
14. **Server Core** (`src/server-core.ts`): the `McpServer`, access mode, task source, `registerTool`, the shared Graph client and `getAccessToken`; `todo-index.ts` and `planner-tools.ts` both register through it
15. **Task Source** (`src/task-source.ts`): parses `MSTASKS_TASK_SOURCE` (`both` | `planner` | `todo`) and decides whether a tool is registered
16. **Planner Client** (`src/planner-client.ts`): every call to the unified plans API, plus the v1.0 checklist edit
17. **Planner Tools** (`src/planner-tools.ts`): registers the twelve plan tools (importing it registers them)
18. **Planner Mapping** (`src/planner-mapping.ts`): pure helpers for text/HTML, priority, recurrence and task-to-agenda mapping
19. **Migration** (`src/migrate.ts`, `src/migrate-to-planner.ts`): `migrate.ts` is pure logic (list selection, task mapping, ledger, adoption, report) tested with plain values; `migrate-to-planner.ts` is the `pnpm run migrate` command (dry run unless `--apply`; refuses `--apply` in read mode; To Do is read with GET only; ledger and report live in the config directory, never the repo). It runs `main` only when `process.argv[1]` ends in `migrate-to-planner.js`, not behind an `import.meta.url` guard

### Key Architectural Patterns

- **Access-mode gating**: tools are registered through `registerTool(access, ...)` in
  `server-core.ts`, which drops any tool the configured mode disallows. Withheld tools never
  appear in `tools/list`. Gating at registration, not at call time, is deliberate.
  **Every new tool must be classified** `read` | `write` | `destructive`; "destructive"
  means it can delete user data, including indirectly (`archive-completed-tasks` deletes
  from the source list after copying). Unset mode = `full`, for backwards compatibility;
  an unparseable value is fatal at startup rather than defaulting.
- **Cross-list fan-out**: Graph scopes task queries to one list, so `search-tasks` and
  `get-agenda` query each list and merge. Concurrency is capped (`LIST_FETCH_CONCURRENCY`)
  because an unbounded `Promise.all` over ~12 lists reliably trips Graph's throttle, and a
  throttled list looks like an empty one. `makeGraphRequest` retries 429/503 honouring
  `Retry-After`.
- **Due dates are calendar days, not instants**: To Do stores a due date as midnight in the
  payload's own `timeZone`, so `dueDayKey()` reads the date off the wall clock instead of
  converting. Converting would shift the day for any negative UTC offset.
- **Token Management**: MSAL's token cache is persisted encrypted at rest, outside the project directory, in a per-user app-data location (`%APPDATA%\microsoft-tasks-mcp` / `~/.config/microsoft-tasks-mcp`); automatic silent refresh via `acquireTokenSilent`
- **Machine-bound encryption**: the cache decryption key is derived from a machine identifier, so the ciphertext is not portable to another machine (relevant since this directory may be cloud-synced), but it is not equivalent to OS-keychain-backed storage (DPAPI/Keychain/libsecret), which would require a native dependency
- **Cloud connector is single-session by design**: the SDK `Server` can only be connected to
  one transport, so `http-server.ts` tracks one active session and close-then-reconnects the
  shared `server` when a new client initializes (a second concurrent client evicts the
  first). This was chosen over refactoring `todo-index.ts` into a per-session server factory.
  Don't switch to the stateless transport; it can't be reused across requests.
- **`/health` must stay unauthenticated**: Container Apps' probes can't send the bearer token,
  and the default probe targets `/`; the app's probes are explicitly pointed at `/health`.
- **Claude Desktop must spawn `local-proxy.js` with `node`, not `npx`**: on Windows `npx` goes
  through `cmd.exe`, which mangles Program Files paths (the reason `mcp-remote` was dropped).
- **Multi-tenant Support**: Configurable for different Microsoft account types via TENANT_ID
- **Error Handling**: Special handling for personal Microsoft accounts (MailboxNotEnabledForRESTAPI)
- **Type Safety**: Strict TypeScript with Zod schemas for parameter validation

### Microsoft Graph API Integration

The server communicates with Microsoft Graph API v1.0:

- Base URL: `https://graph.microsoft.com/v1.0`
- Three-level hierarchy: Lists → Tasks → Checklist Items
- Supports OData query parameters for filtering and sorting

### Planner unified plans API

Private plans use the beta "unified plans" API, not `/v1.0/planner/plans`. Rules learned in
the spike (details in `docs/superpowers/specs/2026-12-15-planner-migration-design.md`):

- Base URL `https://graph.microsoft.com/beta`; plans at `/planner/plans_v2`, tasks at `/planner/tasks_v2`. A private plan's container is `{ containerType: "user", containerId: <user id> }`.
- Every write sends `OData-Version: 4.01`, and `PATCH`/`DELETE` also send `If-Match` (412 without it; a stale ETag gives 409, so read again and retry once).
- `PATCH` returns 204 and a create sent with 4.01 returns no ETag: read the item again.
- Notes are HTML only (`contentType: "html"`); `text` is rejected. Escape plain text and turn line breaks into `<br>`.
- Dates are `{ "date": "YYYY-MM-DD" }`; read the `date` back as the calendar day, never convert through UTC.
- Read checklists with `$expand=checklist` (the `/checklist` collection path 404s). Add an item with `"checklist@delta": [...]` (`checklist@odata.delta` silently does nothing).
- Edit or remove a checklist item through v1.0 task details: `PATCH /v1.0/planner/tasks/{id}/details` with the details object's own ETag and no 4.01 header. Item IDs are the same in both APIs.
- Planner's My tasks lists only tasks assigned to the signed-in user, so `createTask` assigns every new task to its owner (`assignToMe`: read `GET /v1.0/planner/tasks/{id}`, then `PATCH` it with the ETag in `If-Match`, no 4.01 header, retry once on 409 or 412). `pnpm run migrate -- --apply` also assigns adopted and already-copied tasks that are unassigned, so a rerun repairs older copies.
- List through `graph.requestAll` so a second page is never dropped.

### Environment Configuration

Every setting below was `MSTODO_*` before the rename and is still read under that name as a
fallback; `readSetting` in `src/settings.ts` is the only place that does it, so read settings
through it and never via `process.env.MSTASKS_X` directly. The per-user config folder is
`microsoft-tasks-mcp`; `moveLegacyConfigDir` (called from `src/load-env.ts`) renames an existing
`microsoft-todo-mcp` folder on start, and `getConfigDirPath` keeps using the old folder when only
it exists. The key-derivation salt in `src/crypto-store.ts` keeps the old name on purpose:
changing it would orphan existing token caches.

- `MSTASKS_TOKEN_FILE`: Custom path for the encrypted token cache (defaults to the per-user app-data location; see above)
- `MSTASKS_ACCESS_MODE`: `read` | `write` | `full`. Sets how much of the tool surface to expose (defaults to `full`; invalid values exit non-zero)
- `MSTASKS_TASK_SOURCE`: `both` | `planner` | `todo`. Which task system's tools to expose (defaults to `both`; invalid values exit non-zero). `planner` withholds the To Do tools; `todo` withholds the plan tools; search and agenda follow it
- `MSTASKS_TIMEZONE`: IANA zone used by `get-agenda` to decide which day is "today" (defaults to the server's local zone; the tool's `timeZone` param overrides it)
- `.env` file required for authentication with CLIENT_ID, TENANT_ID (no CLIENT_SECRET; public client)

Cloud connector only (see `docs/CLOUD_CONNECTOR.md`):

- `MSTASKS_BEARER_TOKEN`: shared secret `http-server.ts` requires on `/mcp` (fatal if unset)
- `MSTASKS_ENCRYPTION_KEY`: fixed key material replacing the machine ID. **Don't set it in a local `.env`**: the local cache would switch to that key and stop being machine-bound, with the key sitting next to the ciphertext. `seed-cloud-token` copes either way (it tries the machine ID, then this key)
- `MSTASKS_TOKEN_STORE=key-vault` + `MSTASKS_KEYVAULT_URL` + `MSTASKS_TOKEN_SECRET_NAME`: keep the cache in Key Vault (the managed identity needs read **and** write, since refreshes are written back)
- `MSTASKS_AUTH_TOKEN`: client side, read by `local-proxy.js`; same value as `MSTASKS_BEARER_TOKEN`
- `PORT`: HTTP listen port (Container Apps injects it; defaults to 8080)

## Important Notes

- Always run `pnpm run build` (or `pnpm run validate`) after modifying TypeScript files (ts-builds/tsdown bundling)
- `pnpm run auth` is a one-shot interactive sign-in (opens a browser, exits when done). It is not a long-running server and does not bind any port itself; MSAL's internal loopback callback server binds to `127.0.0.1` only and exits after receiving the redirect
- Tokens are refreshed automatically and silently via MSAL's cache; app code never sees a raw refresh token
- Personal Microsoft accounts have limited API access compared to work/school accounts
