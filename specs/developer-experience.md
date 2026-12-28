---
title: Developer experience
status: proposed
---

# Build, ship, and operate a durable agent

> **Proposed walkthrough.** The [agent creation API](instance-opening.md), source imports, requirement syntax, and the [X Growth Agent scenario](reference-agent.md) describe a target experience. For supported commands and APIs, see the [Quickstart](../docs/quickstart.md) and [Agent API](../docs/agent-api.md).

For an existing application, [embed a native program](#embed-from-source-or-deploy-a-package) or [start with a single TypeScript definition](authoring.md#start-in-an-application). For the CLI walkthrough, start with a file that survives a process exit. Then build an agent that uses the results of one task to make a decision hours later, in another session and on a different worker.

## First five minutes

Install the CLI with npm or Bun. The target is the same `fastagent` command on Node.js and on Bun without Node.js.

```bash
fastagent init my-agent
cd my-agent
fastagent invoke "Create a release checklist and save it to release.md."
fastagent invoke --last "Add a rollback plan to the same file."
```

- `fastagent init` writes the file tool selection into the project so the checklist works without a shell. [Omitting the selection](authoring.md#select-tools) enables no built-in file or shell tools.
- Configure a tool-capable model once. Project setup can offer to remember the model identifier, never the credential. An explicit `--model` overrides `FASTAGENT_MODEL`, which overrides the project default.
- Unattended commands MUST return instead of waiting for input. Missing setup tells the caller what to configure next. Data commands support `--json`; diagnostics go to stderr.
- The CLI can [provision the project-local instance once](instance-opening.md#defaults-and-limits) and retain its ID separately from the work directory. `--last` reopens the latest session. If its instance or session is missing, report the problem instead of starting over.
- The result identifies `release.md` and how to open it. Verify the rollback plan without knowing the runtime's directory layout.

This example requires no social account or scheduler. It demonstrates continuity on one host, not recovery after losing a worker's disk.

## Define the X Growth Agent

The [reference application](reference-agent.md) researches developer questions, tests answers, produces posts and media, and measures how readers respond. Start in demo mode with synthetic data and a local publisher. For the handoff exercise, keep state and saved files available independently of each worker. Reattaching a persistent volume and restoring a temporary sandbox are two ways to do this.

```text
app/
├── src/
│   ├── app.ts                    # Authenticate callers and select an instance
│   └── follow-ups.ts             # Register and deliver measurement jobs
├── agents/x-growth-agent/
│   ├── SYSTEM.md                 # Account goals and editorial constraints
│   ├── skills/                   # Research, editing, and analysis methods
│   ├── fastagent.config.ts       # Model and execution requirements
│   └── src/tools/                # Read sources, publish, and inspect receipts
└── package.json
```

The author defines how to select topics, when to publish, and what to remember. A host can use its existing scheduler and database. None of these decisions require a FastAgent goal, schedule, or memory API.

### Declare capabilities, not infrastructure

The agent needs its scripts and media across workers, plus Python and FFmpeg wherever the shell runs. Select the tools and declare the [baseline environment](requirements.md#authoring-surface) in `fastagent.config.ts`:

```ts
import type { AgentConfig } from "@fastagent-sh/fastagent";

export default {
  tools: ["read", "write", "edit", "bash"],
  environment: {
    workspace: "durable",
    executables: ["python3", "ffmpeg"],
  },
} satisfies AgentConfig;
```

The deployment supplies [storage](workspace.md#deployment-choices) and an isolated shell. The demo provides Python and FFmpeg there. The agent can [install additional dependencies](environment.md#agent-managed-dependencies) through authorized tools without changing its definition.

The demo uses a local publisher without credentials. In a live package, the [publisher declares its own inputs](requirements.md#consumer-declarations). Inspect the built package with `fastagent info` before deploying it. A key listed for the publisher does not belong in `environment.env` unless every shell command may use it.

## Embed from source or deploy a package

**Already using a harness?** Import the [native program](program-loading.md#what-the-author-supplies) in the application. Keep its extensions, tools and execution API. Let the host bind the intended instance, retained state, workspace and current grants before starting it. Use the native interface inside that activation. For example, a store backend can expose an inventory lookup without exposing prompts, sessions or worker controls. No FastAgent server is required.

**Need a shared caller?** The following walkthrough uses the [Agent API](agent-api.md) in an embedded application and a self-hosted service. Use `defineAgent()` or [load the directory](authoring.md#choose-the-source-explicitly) relative to `src/app.ts`. Local development requires no manual build, npm workspace or registry publication.

**Editing and redeploying.** Load a new definition to change instructions, skills and tools together. An embedded host can reactivate one instance without restarting the application. The [updated program](runtime-mutability.md#which-program-runs) can continue the same instance's work. Keep new tools compatible with pending operations and test upgrades with outstanding approvals. Supply new static credentials at activation without rebuilding the package.

**First use with local storage.** Create a new agent for project A. The returned handle is ready for work. FastAgent assigns its ID. This [candidate SDK example](instance-opening.md#candidate-sdk-syntax) uses a dedicated local directory. Assume the host has an independent `projects` record for `projectId`, an isolated shell with Python and FFmpeg, and a retained work directory. `root` alone does not install software, create isolation or protect against disk loss.

```ts
import { resolve } from "node:path";
import { createAgent, loadDefinition } from "@fastagent-sh/fastagent";

const growthAgent = await loadDefinition(new URL("../agents/x-growth-agent/", import.meta.url));

const root = resolve("./data/project-a");
const agent = await createAgent(growthAgent, { root });
await projects.saveAgentId(projectId, agent.id);
```

Creation starts the instance by default. Reuse the handle in the [caller below](#publish-and-measure-across-workers). Call `await agent.close()` at shutdown or if saving the ID fails. To operate a second account, create another agent from `growthAgent` with its own root.

**Later local startups.** Load the expected ID from `projects` and [start the same instance](instance-opening.md#start-or-restart) with `{ root, expectedId }`. Startup can resume accepted work. If the ID was never saved, [reconcile creation](instance-opening.md#interrupted-creation). Never adopt whatever happens to be at the path.

**Live configuration.** Supply the publisher's key from the host at each activation. For example, given an existing live instance, its trusted ID and a key for the intended account:

```ts
import { startAgent } from "@fastagent-sh/fastagent";

const live = await startAgent(liveDefinition, {
  root: liveRoot,
  expectedId,
  env: { DUANG_API_KEY: apiKey },
});
```

Use the same `env` option on `createAgent()` for first use. The host supplies `DUANG_API_KEY`; the [publisher factory](requirements.md#consumer-declarations) receives it as `apiKey`. Renaming the factory option does not change deployment configuration.

**Package and serve.** Use `fastagent build` in the agent directory or an existing build that meets the [package contract](program-loading.md#source-and-package). An embedded host can import the package instead of loading source. For a self-hosted service, deploy the build with service authentication:

1. **First deployment only:** an authorized [provisioning job](instance-opening.md#initialize-without-activating) calls `createAgent(definition, { root, activate: false })` on the intended storage. Save the returned ID in the deployment record outside that storage. If the job loses the receipt, [reconcile creation](instance-opening.md#interrupted-creation) before proceeding.
2. **First start and every restart:** supply the selected build, the same storage, the trusted identity from that record and current execution inputs. Run `fastagent start`. [Verify the identity](instance-opening.md#production-identity-checks) before recovery. A missing record, empty mount or wrong instance stops startup. Never rerun provisioning to repair a failed start.

For later releases, deploy a compatible build and repeat only step 2. A backend connecting to that service uses:

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("http://127.0.0.1:8787", {
  apiKey: process.env.FASTAGENT_API_KEY!,
});
```

Only the connection changes in the caller below. Both handles implement the [proposed interaction API](agent-api.md#shared-typescript-interface). The host owns the worker lifecycle independently of the listener. Its API key authenticates the client, not the social account. Test both paths against equivalent fixtures. Use the [portability checks](portability.md#portability-checks) before moving the instance or changing its harness.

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

This request omits both `sessionId` and `conversation` to start a fresh history. Save `messageId` on acceptance. If the reply is lost, [check the original request](session-model.md#retries-and-identity-reuse) by its key alone. A miss does not rule out a delayed request. Resend only within the retry window, with the same request and only if research should still start.

For this demo, stop worker 1 after the draft and media are confirmed durable but before the publish request. Discard only the worker's temporary disk.

### 2. Continue on worker 2

Reopen the same instance with its persistent resources. Reconnect to the service or use the new embedded handle. Use the saved message ID, not the latest conversation. This is the [same execution](execution-model.md#where-one-execution-ends-and-another-begins). Do not send the research prompt again.

```ts
const current = await agent.messages.get(messageId);
const session = await agent.sessions.get(current.sessionId);
console.log(current.status, session.activeTools?.map((tool) => tool.name), session.usage);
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

If the harness requests approval, the message reports `awaiting_approval`. Show the request to an authorized reviewer. After the reviewer chooses to approve, pass the selected approval's owning message ID and interrupt ID to the [approval interface](architecture.md#optional-approval-interface). Here `approval` is the reviewed request, which may belong to a steering message:

```ts
const result = await agent.messages.resolve(approval.messageId, {
  interruptId: approval.id,
  action: "approve",
  idempotencyKey: "project-a:approve:42",
});
```

The harness receives the decision. Inspect the [remaining interrupts](durability.md#observable-outcomes) and follow the original message to its outcome. A decision is not a publication receipt.

## Intervene from the host

- **Reconnect:** pass the last entry ID your consumer successfully applied to `agent.sessions.events(sessionId, { after })`. Inspect the current snapshot; live token fragments are not a durable log.
- **Redirect:** while research is running, use `agent.messages.steer(messageId, { content: "Include the benchmark results." })`. Track the [steering message](execution-model.md#admission-and-steering) by its own ID. If the target has finished, submit a follow-up explicitly instead.
- **Stop:** `agent.sessions.cancel(sessionId)` targets active, waiting, and queued work in one session. Cancel future scheduler deliveries separately in the application. Neither operation reverses an existing post.
