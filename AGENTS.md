# Unifeye

Read-only web viewer for UniFi Protect cameras (Next.js shell, React 19, Drizzle + SQLite, MediaMTX). Unifeye must never write to the recorder: no camera settings, recordings, events, Protect users, or enabling RTSP streams.

## Commands

```bash
pnpm dev:idp                                             # Local test OIDC provider on :9911 (needed to sign in)
pnpm db:generate                                         # Generate Drizzle SQL migration after schema changes
pnpm changelog add <added|changed|fixed|removed> <name> "<text>"  # Add release note entry
pnpm unifeye <migrate|backup|verify|restore>             # Ops CLI
.claude/skills/qa-sweep/scripts/stack.sh run <slot 1-9>  # Throwaway full stack (IdP, MediaMTX, app)
```

Standard scripts (`pnpm dev`, `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`) are in `package.json`. Local setup uses `.env.development.local` (copied from `.env.development.example`); first sign-in as "Avery Chen" seeds demo data.

## Gotchas

- **Next.js is only a shell:** client routing lives in `src/ui/app.tsx`, and every API endpoint is registered via `route(...)` in `src/server/api.ts` (do not create new `route.ts` files). UI calls go through `api()` in `src/ui/api.ts`.
- **Server bundling quirks:** match errors by shape (`status` + `code`), not `instanceof`, and keep process singletons (`services()`, `db()`) on `globalThis`.
- **Authorization invariants:**
  - `Policy` (`src/server/authz/policy.ts`) is the only camera visibility check (deny by default, allow-only grants, tags/views never grant). Any mutation to users, groups, grants, tags, views, or cameras must call `policy.invalidate()`.
  - Forbidden cameras return the exact same 404 body as missing ones on every route (media, events, exports); counts and "has more" flags cover authorized cameras only.
  - All mutations go through `Admin` (`src/server/admin.ts`).
  - Long-lived access (streams, WHEP, HLS, exports, event feeds) holds a grant checked by `Access` (`src/server/authz/access.ts`) and subscribes to its invalidation signal.
  - Actor identity comes only from the server session and exact `(issuer, subject)` pair (never email or client headers). "See as staff" preview refuses every write/admin route and fails closed on invalid tokens.
- **Media boundary:** browsers never talk to MediaMTX for authorization. MediaMTX calls back on internal `HOOK_PORT` (3001); keep MediaMTX naming (`_src`, hook fields) inside `src/server/media/mediamtx.ts` and out of `gateway.ts`. Gateway kicks unknown readers and fails closed on restart.
- **Database and config:** never use schema push; generate and commit Drizzle SQL migrations in `drizzle/`. Declare and read env vars only through `config()` in `src/server/config.ts`.
- **User-facing copy:** write plain, short text for non-technical users. Say "recorder", never "UNVR", "RTSP", "WHEP", "HLS", "OIDC", "ticket", or "grant".
- **Changelog:** never edit `CHANGELOG.md` directly. Add user-visible changes as `.changelog/` entries via `pnpm changelog add` (skip refactors/tests/docs; edit the existing entry if revising). `scripts/release.sh` compiles them on release.
- **Tests and shared machine:** use `makeFixture()` (`src/server/testing/fixture.ts`) and its `setConfigForTests` / `setServicesForTests` hooks instead of mocking modules. `scripts/test-workers.ts` auto-sizes Vitest workers (`TEST_TURBO=0` disables); do not set worker counts yourself, run one suite per worktree, and stop `pnpm dev`, `pnpm dev:idp`, or `stack.sh` when done.
- **Public repo / real footage:** adaptive placement evals (`scripts/adaptive-eval/`) use private `../unifeye-test-footage`. Never commit footage, stills, camera names/ids, capture times, or clock readings, or post them in issues/PRs. Re-run `placement.mts`, `order.mts`, and `clock.mts` after placement changes and update `docs/verification.md`.

## Read when relevant

| Topic | Doc |
|---|---|
| Permission model, sign-in, views, media enforcement | [`docs/architecture.md`](docs/architecture.md) |
| Verification log (keep updated when testing or checking hardware) | [`docs/verification.md`](docs/verification.md) |
| Changelog entry format | [`.changelog/README.md`](.changelog/README.md) |
| Adaptive placement evaluation | [`scripts/adaptive-eval/README.md`](scripts/adaptive-eval/README.md) |
| Full-stack browser QA and releases | [`.claude/skills/qa-sweep/SKILL.md`](.claude/skills/qa-sweep/SKILL.md), [`.claude/skills/release/SKILL.md`](.claude/skills/release/SKILL.md) |
| Local MediaMTX / FFmpeg setup, deployment, IdPs | [`README.md`](README.md), [`docs/deployment.md`](docs/deployment.md), [`docs/identity-providers.md`](docs/identity-providers.md) |

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
