---
title: Developer experience
status: proposed
---

# Build, ship, and operate a durable agent

> **Proposed walkthrough.** The [agent creation API](instance-opening.md), source imports, requirement syntax, and the [X Growth Agent scenario](reference-agent.md) describe a target experience. For supported commands and APIs, see the [Quickstart](../docs/quickstart.md) and [Agent API](../docs/agent-api.md).

## First five minutes

Create a standalone application with no global CLI:

```bash
npm create fastagent@latest research-agent
cd research-agent
npm test
npm run dev
```

The lightweight generator writes six files, installs dependencies and uses **the installed project's runtime** to provision a fresh local development agent. Report its ID, workspace, system shell authority and next steps. Do not submit work, start a server, call a live model, require execution credentials or open a remote sandbox during setup.

| Generated file | Purpose |
| --- | --- |
| `instructions.md` | Production behavior |
| `fastagent.config.ts` | Explicit defaults shown below |
| `package.json` | Private ESM project, runtime, development compiler and scripts |
| `tsconfig.json` | Project type checking and build |
| `.gitignore` | Exclude instance state, workspace, secrets, dependencies and output |
| `test/agent.test.ts` | Deterministic offline lifecycle test |

```ts
import type { AgentConfig } from "@fastagent-sh/fastagent";

export default {
  builtinTools: ["read", "write", "edit", "bash"],
  environment: { workspace: "durable" },
} satisfies AgentConfig;
```

Ship the [retention requirement](requirements.md#authoring-surface) with the program. The tools alone do not require durable files. Bash uses the deployment's system shell. Authors can remove either choice independently. No implicit extra sandbox. Do not generate unused resource directories, a default credentials example, a Git repository or a commit. The package manager generates the lockfile; commit it with the source, never the development state.

Map `create`, `dev`, `build` and `start` scripts to the corresponding local `fastagent` commands. Provide `typecheck` via `tsc --noEmit` and `test` via `node --test "test/*.test.ts"`. After cloning:

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run create
npm run dev
```

The first four commands require neither a development instance nor live credentials for models or business services. [Test the source](#test-the-source-and-the-release) before building. Run creation only when establishing a new instance.

- **New instance:** `fastagent create` establishes a new durable lifecycle. With `--no-install` the generator writes only source files. If installation fails, preserve edits, report the failed step and continue via the package manager and explicit creation. If creation may have committed, [reconcile first](instance-opening.md#interrupted-creation).
- **Existing instance:** `dev`, `start`, `invoke` and `--last` never infer first use. A missing binding can also mean lost storage. Explain how to restore existing work or explicitly create a genuinely new agent.
- **Live model:** reuse an [authorized unambiguous selection](requirements.md#consumer-declarations). Otherwise return `need_user_action` immediately with a concrete next step such as listing models, selecting `--model` or authorizing the chosen provider. Do not wait for terminal input. Distinguish a malformed flag (exit 2) from a runtime refusal (exit 1).
- **Development:** watch the selected program's source, local imports and resources, including instructions, tools, skills, prompts and MCP declarations. Exclude instance data, workspace writes, installed dependencies and generated output. Apply edits as [one coherent program](program-loading.md#activation-and-replacement), normally by [replacing the worker](operability.md#replace-a-worker-without-canceling-work). Keep the same agent and work. Report broken edits and allow a corrected save to retry. Explain when an external input needs a manual restart. Embedded hosts can use their own watcher.
- **Production:** build once for the target. `fastagent start` uses the existing artifact and binding, without an implicit build or development compiler.

### See work survive a restart

Once you opt into a live model, use a second terminal in the project directory. Target the running development agent. Use the returned `id` in place of `m42` below. Check that the work completed and the file exists in the reported workspace.

```bash
npm exec -- fastagent invoke --json "Write a short project checklist to checklist.md"
message_id='m42'
npm exec -- fastagent message get "$message_id"
```

Stop the development server and run `npm run dev` again. Check the same agent ID, then read the original message and start a fresh session without a selector:

```bash
npm exec -- fastagent message get "$message_id"
npm exec -- fastagent invoke --json "Read checklist.md and append a testing section."
```

Verify the new session ID and the updated file, including the original checklist. Neither setup nor the offline test runs this live walkthrough.

## Test the source and the release

The generated `test/agent.test.ts` loads the current project, not a previous `dist/`. Bind a controlled native model through the normal SDK or integration, for example Pi AI's `fauxProvider()` in a test-local registry. Declare direct test dependencies in the project. No global provider registration, private imports, production configuration edits or fallback to a live model.

Use the real harness with a fresh temporary database and any required workspace. Create an instance, invoke it and check both the actual model input and the deterministic answer. Close it, load the same instance and read the original message by ID. Verify its answer and that the model call count did not increase. Release handles and remove test resources even on failure. Never use the developer's instance or write to live business services.

Keep `npm test` an ordinary project script. The starter uses `node:test`; existing applications can keep their runner. Use the public fixtures of the selected harness or model library. This path needs no `@fastagent-sh/fastagent/testing` entry, separate runtime or FastAgent test runner.

| Question | Evidence |
| --- | --- |
| Does the business rule work? | Exercise application code directly with controlled external clients. |
| Did the agent follow the intended path? | Use the actual program and harness. Check model inputs, offered tools, arguments, results and independent effects. A fixed reply alone can hide broken instructions. |
| Did the work survive? | Replace the process without cleanup at a confirmed boundary. Verify original receipts, files, pending decisions and subsequent actions against actual storage. A scripted agent can test a caller, not durability. |
| Is the result useful? | Run evaluations separately with an explicit dataset and criteria. Opt into live models, budgets and authorized external resources separately from offline tests. |

FastAgent CI owns runtime and integration [conformance](harness-contract.md#conformance-cases). Applications test their own behavior and critical paths. Before release, install the actual packed package in an independent consumer or run the final image without the checkout. Verify the [delivered program](portability.md#portability-checks), including resources and execution dependencies. The deployment owner verifies bindings, handoff and [recovery](storage.md#backup-move-and-restore) on the intended target.

## Run in production

Choose a [native process or container](portability.md#local-and-self-hosted-production). For a standalone Node.js release, build in a clean checkout with `npm ci` and `npm run build`. Deliver the build, its assets and production dependencies. Select the production resources separately from the development instance.

- **First deployment of a new agent:** provision once with `npm run create` or the application's trusted provisioner. The default setup saves the [production binding](instance-opening.md#production-identity-checks) without manual ID copying. Skip creation for an existing agent.
- **Start or restart:** use `npm start` with that established binding. A service manager can run this command on boot. Never put creation in a restart policy or run it as a fallback after a failed load.
- **Upgrade:** prepare the new release before stopping the old worker. Follow the [replacement sequence](operability.md#replace-a-worker-without-canceling-work) and reuse the binding. If activation fails, preserve the data and report the failed prerequisite. Check [rollback compatibility](runtime-mutability.md#software-rollback) before reverting the software.

### Prepare a deployment

The `deploy` commands prepare files and check delivery requirements. Use the platform's own tools to deploy. `fastagent deploy init <target>` generates editable files:

| Target | Output |
| --- | --- |
| `docker` | Dockerfile and build context rules |
| `compose` | Container files plus a Compose file for one-time creation and normal service |
| `agentcore` | [AWS entry point](portability.md#amazon-bedrock-agentcore) and target packaging files |

Show the platform commands, where to bind identity, storage and credentials, and which teardown operations can destroy data. Generation requires no cloud access, program import or provisioning. Preserve existing files, including edits to previously generated files. Report conflicts and the changes needed before use.

For example, on a single server with the built program available:

```sh
npm exec -- fastagent deploy init compose
npm exec -- fastagent deploy check --json
docker compose config -q
docker compose build
# Follow the generated instructions to prepare storage and configure runtime inputs.
docker compose run --rm create   # Once, only for a new agent.
docker compose up -d --wait
```

Run `create` only by explicit request, never as a dependency of `up`. The one-off service and worker use the same image with [different grants](requirements.md#deployment-and-delivery). The service loads the saved binding on every start, including automatic replacement and scaling. Check [readiness](operability.md#check-service-health), not just a detached launch. Existing applications can use their own build, provisioning and rollout tools without generating files or installing a FastAgent deployment service.

## Define the X Growth Agent

One application can contain `agents/growth/instructions.md`, native tools in `agents/growth/tools/*.tool.ts`, the complete `skills/research/` tree and reusable prompts. Share code with a support agent through ESM exports. Keep the publication ledger and external scheduler in the application.

### Declare capabilities, not infrastructure

Select file tools and Bash in the program. Require retained files and bind Python and FFmpeg where the commands run. A platform can provide a container, retained volume or explicitly isolated execution environment. Bind the publisher's authorized client to the publisher alone. Use a local fixture with no live credentials for the [reference scenario](reference-agent.md#one-cycle-across-three-workers).

## Embed from source or deploy a package

Install `@fastagent-sh/fastagent` in the existing application. No CLI is required. Optional `npx fastagent init agents/support` scaffolds only program files, starting with `instructions.md`. Do not provision state, overwrite files or take over the application's scripts, module type, TypeScript settings or Git repository. Reuse the enclosing ESM scope; if necessary, isolate a TypeScript entry in a local ESM scope without changing a CommonJS host.

```ts
import { createAgent, loadAgent } from "@fastagent-sh/fastagent";
import growthAgent from "@acme/agents/growth";

const fresh = await createAgent(growthAgent, { name: "campaign" });
try {
  await projects.saveAgentId(projectId, fresh.id);
} finally {
  await fresh.close();
}

const id = await projects.getAgentId(projectId);
if (!id) throw new Error("Missing agent binding");
const local = await loadAgent(growthAgent, { id });
```

Persist the creation outcome or reconcile it before retrying a failed onboarding. For native Pi programs import the same lifecycle operations from `@fastagent-sh/fastagent/pi`. Reuse existing servers, authentication, database pools, model registries and per-account clients. Close local handles in a `finally` block when ownership ends; leave borrowed resources usable. Remote consumers need only `@fastagent-sh/client` and `connectAgent(url, options)`.

Deploy the application with its artifacts, not the development instance. Establish the production binding separately. Embedded and remote callers use the [same operations](agent-api.md#shared-typescript-interface).

## Publish and measure across workers

Use the [three-worker scenario](reference-agent.md#one-cycle-across-three-workers) with a test clock and local publisher. The host records request keys before sending, keeps returned IDs outside the worker, and routes each delivery to the same account instance.

### 1. Start research in session A

```ts
const request = {
  idempotencyKey: "project-a:research:42",
  content: "Investigate the question about shared files. Test the answer, edit a demo clip, and publish the post.",
};
const reply = await agent.invoke(request, { waitMs: 0 });
const messageId = reply.id;
```

This request omits both `sessionId` and `sessionKey` to start a fresh history. Save `messageId` on acceptance. If the reply is lost, [check the original request](session-model.md#retries-and-identity-reuse) by its key alone. A miss does not rule out a delayed request. Resend only within the retry window, with the same request and only if research should still start.

For this demo, stop worker 1 after the draft and media are confirmed durable but before the publish request. Discard only the worker's temporary disk.

### 2. Continue on worker 2

Reopen the same instance with its persistent resources. Reconnect to the service or use the new embedded handle. Use the saved message ID, not the latest conversation. This is the [same execution](execution-model.md#where-one-execution-ends-and-another-begins). Do not send the research prompt again.

```ts
const current = await agent.messages.get(messageId);
const session = await agent.sessions.get(current.sessionId);
console.log(current.status, session.activeMessageIds, session.usage);
```

Check that the publisher can read the saved files. Follow the original message to its outcome. The demo application checks the publisher's log to confirm publication. [FastAgent preserves the tool result](architecture.md#external-actions); it does not verify the post.

### 3. Begin new work in session B

The application registers a measurement job after confirming publication. Stop worker 2. Six hours later, the external scheduler delivers the job to the host. On worker 3, the host submits a **new** request to the same instance:

```ts
const review = await agent.invoke({
  idempotencyKey: "project-a:measure-post-42-6h",
  content: "Compare post-42 with post-41 at six hours. Reuse scripts/analyze.py and record the next experiment.",
});
```

Check `review.status` and follow `review.id` if work is still pending. Use the same key for redelivery of this job within the retry window. Check that B has a different session ID, no transcript from A, and access to the saved script. On a fresh worker, let the agent handle a missing module through the shell. Compare the computed rates with the fixture. The publisher must still have just one receipt. Completing A did not end the agent's useful life.

## Respond to an optional approval request

When the message reports `requires_action`, show each question to its authorized reviewer. After the reviewer chooses to approve a specific approval:

```ts
await agent.interrupts.resolve(approval.id, { action: "approve" });
```

The harness receives the decision. Inspect the [remaining interrupts](durability.md#observable-outcomes) and follow the original message to its outcome. A decision is not a publication receipt.

## Intervene from the host

- **Reconnect:** pass the last entry ID your consumer successfully applied to `agent.sessions.events(sessionId, { after })`. Inspect the current snapshot; live token fragments are not a durable log.
- **Redirect:** while research is running, use `agent.messages.steer(messageId, { content: "Include the benchmark results." })`. Track the [steering message](execution-model.md#admission-and-steering) by its own ID. If the target has finished, submit a follow-up explicitly instead.
- **Stop:** `agent.sessions.cancel(sessionId)` targets active, waiting, and queued work in one session. Cancel future scheduler deliveries separately in the application. Neither operation reverses an existing post.

## Acceptance cases

1. Generate from scratch and from a clone. Check the six source files and lockfile, one automatic instance only on successful fresh setup, and independent IDs after explicit creation. Compare a clean clone with total local state loss. No load path creates state.
2. Fail installation, edit instructions and retry installation. Verify no overwritten edits or partial agent publication. Test no-install mode and an existing ESM and CommonJS monorepo with conflicting scripts.
3. In generator CI, type-check and run the offline test with no build, development store, network or live grants after installation. Verify the lifecycle case actually passed. Repeat with the test missing, empty or skipped and with only an unrelated passing test. None qualifies the starter, even with exit 0. Break an assertion and verify failure and cleanup.
4. Change an imported module and instructions during work. Observe the code and instructions used together on each request. Break an edit, repair it and verify the original instance and history. No mixed versions, reload from generated files, hidden model fallback or re-execution on observation.
5. Generate each target with an import trap and no cloud credentials. Edit the files and repeat. Verify no import, provisioning, deployment or lost edits. Start Compose without setup on an empty volume: no instance appears. Provision explicitly, restart without creation and verify the independent binding.
6. Compare human and JSON [deployment checks](portability.md#checking-a-deployment) with only an artifact, an unavailable selected harness and an unverified volume. Verify the scope, known failures and unchecked requirements. Validate a broken Compose file separately with Compose. No successful static check implies readiness.
7. Build, then change a required source instruction while keeping the fixture reply fixed. The source test must detect the change despite the stale build. Restore, rebuild and run with production dependencies only. Change the installed resource separately and verify the release check catches it. Refuse missing artifacts without compiling.
8. Run the [restart walkthrough](#see-work-survive-a-restart) with a controlled model. Check the original receipt without another model request. Verify a fresh history with no prior transcript, an actual read of the retained file and the appended section. Deploy the same built program with only temporary storage for files: refuse the unmet retention requirement before promising durable work. A bare API-only program needs no workspace.
