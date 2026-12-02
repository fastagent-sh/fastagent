# fastagent — Agent Guide

FastAgent turns a folder-defined agent (`SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, `src/tools/`) into a durable production service—embedded in Node/Bun (`openAgent`) or over HTTP—behind one contract, the Agent API. Chat platforms connect externally through that API; channels never live in the runtime.

## Source of truth & packages

- `packages/*/src/` is the only source of truth. File headers state ownership and non-obvious rationale. Key entrypoints: `packages/fastagent/src/index.ts`, `packages/client/src/agent-api.ts`, `packages/client/src/http/contract.ts`, `packages/fastagent/src/cli/program.ts`.
- **Four lockstep packages with isolated dependency trees** (inter-package imports use package names via the `@fastagent-sh/source` condition; zero-dep adapters ship as subpath exports, not wrapper packages; enforced by `test/guards/package-boundary.test.ts`):
  - `@fastagent-sh/client`: Cloud-agnostic Agent API, zero-Node HTTP/SSE client (`connectAgent`, `./auth`), stateless projections (`./ui-stream`, `./ag-ui`, `./a2a`), and lazy `./agentcore` SigV4 client. Imports no runtime or static cloud SDK.
  - `@fastagent-sh/fastagent`: Cloud runtime, PostgreSQL single-writer lease kit, `HarnessProvider` & `SandboxProvider` SDKs, local OS sandbox, CLI, and isolated adapter subpaths (`./agentcore`, `./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` with optional vendor `peerDependencies`).
  - `create-fastagent`: Thin `npm create fastagent@latest` scaffolder delegating to `@fastagent-sh/fastagent/run-cli`.
  - `@fastagent-sh/harness-dsh`: Optional second server-grade harness isolating `@deepseek-ai/dsh`, lazily loaded by `@fastagent-sh/fastagent`.
- **Docs (`docs/` + `docs/zh-CN/` mirror):** Strictly user- and developer-facing (`docs/README.md` indexes every guide). Never commit plans, design history, or progress logs—put rationale and measurements in PR descriptions. Code wins over docs: update guides in the same PR as user-visible changes, and rewrite or restructure from the target goal whenever patches outgrow the layout. CLI flags come from `--help` (`program.ts`).
- **Agent API contract:** `packages/client/src/agent-api.ts` + `packages/client/src/http/contract.ts`, documented in `docs/agent-api.md` and enforced across both harnesses by `test/harnesses/agent-api-conformance.ts` and `test/unit/agent-api/http-api.test.ts`. Changing it is an explicit decision.

## Product matrix boundaries

Keep each concern in its owning repository:

- **`fastagent` (this repo):** Open-source cloud runtime kernel, immutable `fastagent build` artifacts, server-grade harnesses (`pi-durable`, `dsh`), unified `SandboxProvider`, SQLite/PostgreSQL fenced state, and `@fastagent-sh/client`. Never add local desktop/IDE runtime modes, editor `ACP` stdio wrappers, third-party SaaS OAuth vaults, or managed cloud billing.
- **`duang`:** External capability catalog, 4-meta-tool discovery (`discover`, `inspect`, `call`, `get_call`), and encrypted credential vault over remote HTTP `/mcp` and `SKILL.md`.
- **`fastagent-cloud`:** Managed serverless hosting, scale-to-zero compute/sandbox pools, `Team -> Workspace` sharing, and billing over the Agent API.
- **`kage`:** Cross-platform thin client speaking `@fastagent-sh/client` (and AG-UI); owns zero agent runtime or second session store.

## Architecture invariants

- **Two harnesses, one contract, shared `SandboxProvider`:** `pi-durable` (default) and `@fastagent-sh/harness-dsh` share the unified serving layer, HITL interrupts, and `SandboxProvider` (local OS or cloud microVMs). Contract boundary stays at `@fastagent-sh/client` + `agent-api-conformance.ts` (no internal `LoopPort`). `@earendil-works/pi-*` imports stay strictly inside `packages/fastagent/src/harnesses/`. Every agent definition (`AGENTS.md`, `SYSTEM.md`, `skills/`, `.mcp.json`, `src/tools/`) is 100% portable across both harnesses.
- **Zero harness leakage in contracts & entrypoints:** `agent-api.ts` imports only `effect/Schema`; `mcp-api.ts` imports nothing. Each package's `src/index.ts` names every export explicitly and keeps assembly internals (`openServing`, `serveAgent`, `openDurableAgent`) private.
- **Single-writer durable ownership:** One process owns an instance's storage (SQLite `EXCLUSIVE` or PostgreSQL fenced lease) and state root at a time. Everything reported to a caller is durable before acknowledgment.
- **Artifact vs. environment:** Prompts, `AGENTS.md`, `src/`, and `skills/` come solely from the bundle (never `~/.pi/agent`). The host lends only commands and explicit env/secrets.
- **Session vs. conversation IDs:** Session IDs belong to the Agent (`sessionIdOf`); conversation IDs belong to the Caller.
- **Non-blocking CLI for humans & coding agents:** Never wait on a terminal. Missing choices exit `2` naming the flag; human-only steps return immediately (`need_user_action` + check command). Secrets never enter agent conversations. Results go to `stdout`, everything else to `stderr`; data commands support `--json`.

## Engineering rules

- **Fail visibly:** Unanswerable messages end `failed` with `error`; refused calls reject with `AgentError`; streams refuse on first read and report later failures via `stream_error`, never a rejection.
- **Pure functional core, Effect v4 boundaries:** Keep domain transforms, config validation, secret grouping, and deploy artifact generation as synchronous pure functions over `readonly` inputs using ES2025 non-mutating APIs (`Map.groupBy`, `toSorted`, `Set`, `Iterator`). Isolate I/O, lifecycles (`Scope`, `Deferred`, `Ref`, `Effect.acquireRelease`), spans (`Effect.fn`), time (`Clock`), secrets (`Redacted<string>`), and env decoding (`packages/fastagent/src/process-env.ts` `Config`) in Effect v4. Public entrypoints (`@fastagent-sh/client`, `openAgent`, `LocalAgent.serve`) return standard `Promise`/`AsyncIterable` and accept plain `string` while enforcing `Schema.brand` domain IDs and `Redacted<string>` internally. Read `node_modules/effect/AGENTS.md` / `src/` before using an API; never edit or deep-import it. `npm run typecheck` enforces `floatingEffect: "error"` via `@effect/tsgo`.
- **Finalizers never fail:** Since Effect 4.0.6, a finalizer defect turns typed failures into defects and hides the body's error. Log finalizer failures or handle cleanup explicitly in the body.
- **Single source of truth & centralized repair:** The run plane and observation plane derive state from the same function. Put shared invariants in one function that repairs rather than trusts (`writeFileAtomic`).

## Tests

Test user-visible contracts and high-risk invariants—never internal call order, private helpers, or non-actionable wording. Pick the smallest tier; see [`test/README.md`](test/README.md) for the double inventory and suite index, and `test/guards/suite-hygiene.test.ts` for enforced hygiene rules.

| Tier | Command | Allowed resources |
| --- | --- | --- |
| Guards (L0) | `npm run test:guards` | Static export/dependency boundaries, double parity, command coverage, hygiene |
| Unit (L1) | `npm test` | Pure invariants & contracts via canonical doubles, temp dirs, SQLite, loopback, fake timers (no child processes) |
| Integration (L2) | `npm run test:integration` | Double parity, cross-process locks/signals/pipes, real `build`/`tsc`/`git`/MCP subprocesses, `npm pack` |
| Mutation / Bench | `npm run test:mutations`, `npm run bench -- --budget` | Invariant falsification (security/fencing/HITL) and cold-start/memory budgets |
| Artifact smoke (L3) | CI only (`test/smoke/e2e/packed.ts`) | Installed npm tarballs without `src/` aliases |

| Change area | Required tests | Mandatory seam |
| --- | --- | --- |
| Agent API / HTTP (`agent-api.ts`, `src/http/`) | `test/harnesses/agent-api-conformance.ts`, `test/unit/agent-api/http-api.test.ts` | `durableSubject` / `dshSubject` / `httpSubject` |
| CLI (`packages/fastagent/src/cli/`) | `test/unit/cli/` (main path, exit `2`/`1`, `--json`) | `runInProcess` (`test/doubles/cli-run.ts`) |
| Deploy (`packages/fastagent/src/deploy/`) | `test/unit/deploy/` (preflight gates, artifacts) | Zero secrets in artifacts |
| Security boundary | `test/unit/security/` (valid pass + concrete refusal) | Break the guard first to verify the test fails |
| Test double (`test/doubles/*`) | `test/integration/double-parity/*.integration.test.ts` | Parity against the real tool |
| Bugfix | Minimal regression test reproducing the bug | L1 preferred; L2 only for real process/lock behavior |

Conventions: append `<8` tests to existing domain files (`pool: "forks"` cold-import cost); use canonical doubles (`runInProcess`, `git-double`, `tsc-double`, `storage-no-wait`, `scripted-agent`); prefer `@effect/vitest` (`it.effect` + `TestClock`, `it.prop`) for timers, lifecycles, and Schema round-trips; share fixtures in `test/fixtures/<name>-fixtures.ts`.

## Priorities

When priorities conflict, the earlier one wins (name the trade-off when breaking one):
1. **Author velocity:** fast `dev`/`start`, actionable failures, complete `init`.
2. **Goal-backwards design:** rewrite code or docs cleanly whenever patches outgrow the structure.
3. **Clarity:** plain names and APIs; show complexity only where the user meets it.
4. **Re-evaluate assumptions:** do not stack complex abstractions on evolving models, clouds, or harnesses.
5. **Option value:** crisp boundaries across `@fastagent-sh/client`, `pi-durable`, `dsh`, and `SandboxProvider`.

## Workflow & language

Full workflow lives in `CONTRIBUTING.md`:
- Iterate with `npm run test:guards && npx vitest run test/unit/<domain>/`; before pushing run `npm run lint && npm run typecheck && npm test` (plus `npm run test:integration` / `test:mutations` / `bench -- --budget` when relevant).
- Never commit to `main`. Use branch prefixes (`feature/`, `fix/`, `refactor/`, `docs/`, `chore/`, `ci/`, `test/`) and `gh pr create --base main --assignee @me`.
- Report pushed PRs with local gate results and stop (do not poll CI). Merge only on maintainer instruction (`gh pr merge <N> --squash --auto`), report merged vs. auto-merge, and delete local branches only after `gh pr view <N> --json state -q .state` prints `MERGED`.
- Pass `--type` and `--label` on `gh issue create` (`Bug`/`bug`, `Feature`/`enhancement`, `Task`/`chore`). Publish releases only via GitHub Release CI (`publish.yml`), never `npm publish`.
- Keep all repository text in English and keep `README.zh-CN.md` + `docs/zh-CN/` in sync with English user-facing docs.
