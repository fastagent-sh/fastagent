---
title: Developer experience
status: proposed
---

# Build, ship, and operate a durable agent

> **Proposed walkthrough.** Source imports, requirement syntax, and the [X Growth Agent scenario](reference-agent.md) describe a target experience. For supported commands and APIs, see the [Quickstart](../docs/quickstart.md) and [Agent API](../docs/agent-api.md).

Start with a file that survives a process exit. Then build an agent that uses the results of one task to make a decision hours later, in another session and on a different worker.

## First five minutes

Install the CLI with npm or Bun. The target is the same `fastagent` command on Node.js and on Bun without Node.js.

```bash
fastagent init my-agent
cd my-agent
fastagent invoke "Create a release checklist and save it to release.md."
fastagent invoke --last "Add a rollback plan to the same file."
```

- Configure a tool-capable model once. Project setup can offer to remember the model identifier, never the credential. An explicit `--model` overrides `FASTAGENT_MODEL`, which overrides the project default.
- Unattended commands MUST return instead of waiting for input. Missing setup tells the caller what to configure next. Data commands support `--json`; diagnostics go to stderr.
- `--last` selects the most recent session in this instance. It MUST NOT silently start a different session if the original cannot be opened.
- The result identifies `release.md` and how to open it. Verify the rollback plan without knowing the runtime's directory layout.

This example requires no social account or scheduler. It demonstrates continuity on one host, not recovery after losing a worker's disk.

## Define the X Growth Agent

The [reference application](reference-agent.md) researches developer questions, tests answers, produces posts and media, and measures how readers respond. Start in demo mode with synthetic data and a local publisher. Use a disposable workspace copy on each worker and retain durable state and committed files outside the workers.

```text
app/
├── src/
│   ├── app.ts                    # Authenticate callers and select an instance
│   └── follow-ups.ts             # Register and deliver measurement jobs
├── agents/x-growth-agent/
│   ├── index.ts                  # Assembled source definition
│   ├── SYSTEM.md                 # Account goals and editorial constraints
│   ├── skills/                   # Research, editing, and analysis methods
│   ├── fastagent.config.ts       # Model and execution requirements
│   └── src/tools/                # Read sources, publish, and inspect receipts
└── package.json
```

The author defines how to select topics, when to publish, and what to remember. A host can use its existing scheduler and database. None of these decisions require a FastAgent goal, schedule, or memory API.

### Declare capabilities, not infrastructure

The agent writes and reuses Python scripts and edits clips with FFmpeg. An illustrative configuration fragment:

```ts
const requirements = {
  workspace: "durable",
  commands: { python3: ">=3.12", ffmpeg: ">=7" },
};
```

The deployment supplies storage and a compatible execution environment. A command installed only on the host cannot satisfy a sandbox requirement. Failures identify the missing command, version requirement, execution location, and remedy.

Bind demo tools to local fixtures. For live operation, bind authorized providers and supply credentials only to the tools that need them. Keep publishing credentials and unrestricted outbound access away from generated code. Switching to autonomous operation requires explicit host policy; a prompt cannot grant authority.

## Embed from source or deploy a package

In the proposed source path, import the assembled definition directly into a TypeScript backend. Resolve resources relative to the agent directory. No manual build, npm workspace, or publication is required for local development.

```ts
import { openAgent } from "@fastagent-sh/fastagent";
import growthAgent from "./agents/x-growth-agent/index.ts";

const agent = await openAgent(growthAgent, { root: "./data/project-a" });
```

This local example uses one trusted account, a deterministic model, and demo tools. Open once at startup, reuse the handle, and call `await agent.close()` on shutdown. For worker replacement, mount persistent storage or supply equivalent durable bindings. A local path on an unrelated machine does not identify the original instance.

Run `fastagent build` in the agent directory to version, test, and distribute an npm package. Import that package instead of the source entry point, or run `fastagent start` with service authentication and the intended storage. A backend connecting to that service uses:

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("http://127.0.0.1:8787", {
  apiKey: process.env.FASTAGENT_API_KEY!,
});
```

Only the connection changes in the caller below. The service owns the worker lifecycle. Its API key authenticates the client, not the social account. Test both paths against equivalent fixtures; changing transports does not transfer state.

## Publish and measure across workers

Use the [three-worker scenario](reference-agent.md#one-cycle-across-three-workers) with a test clock and a policy requiring review. The host records request keys before sending, keeps returned IDs outside the worker, and routes each delivery to the same account instance.

### 1. Start research in session A

```ts
const request = {
  conversation: "research-42",
  idempotencyKey: "project-a:research:42",
  content: "Investigate the question about shared files. Test the answer, edit a demo clip, and prepare the post for publication.",
};
const reply = await agent.invoke(request, { wait: 120 });
const key = { sessionId: reply.sessionId, messageId: reply.id };
```

`wait` limits the client wait. If the response is lost, retry the same request with its original key. If work continues, call `agent.messages.get(key)` or follow session events. Inspect a failed message's error. Do not treat a request for input as an approval.

At `awaiting_approval`, inspect the exact post, destination, and media. Save the matching interrupt ID. Verify the publisher has no receipt. Discard worker 1 and its temporary disk.

### 2. Review on worker 2

Reopen the same instance with its persistent resources. Reconnect to the service or use the new embedded handle. Look up the saved IDs, not the latest conversation.

```ts
const pending = await agent.messages.get(key);
const session = await agent.sessions.get(key.sessionId);
console.log(pending.status, session.activeTools?.map((tool) => tool.name), session.usage);
```

Check the pending decision, committed file digests, and software in the replacement environment. Only after an authorized reviewer confirms the displayed target, submit the saved `interruptId`:

```ts
const result = await agent.messages.resolve({
  sessionId: key.sessionId,
  interruptId,
  resolution: { action: "approve" },
  idempotencyKey: "project-a:approve:42",
});
```

Follow the message to its outcome. Confirm the destination receipt, not just a successful decision. A stale approval must not publish changed content. An uncertain external write requires [reconciliation](architecture.md#external-actions-and-approvals).

### 3. Begin new work in session B

The application registers a measurement job after confirming publication. Stop worker 2. Six hours later, the external scheduler delivers the job to the host. On worker 3, the host submits a **new** request to the same instance:

```ts
const review = await agent.invoke({
  conversation: "analysis-42",
  idempotencyKey: "project-a:measure-post-42-6h",
  content: "Compare post-42 with post-41 at six hours. Reuse scripts/analyze.py and record the next experiment.",
});
```

Use the same key for redelivery of this job. Check that B has a different session ID, no transcript from A, and access to the saved script. Compare the computed rates with the fixture. The publisher must still have just one receipt. Completing A did not end the agent's useful life.

## Intervene from the host

- **Reconnect:** pass the last committed entry ID to `agent.sessions.events(sessionId, { after })`. Inspect the current snapshot; live token fragments are not a durable log.
- **Redirect:** use `whenBusy: "steer"` to provide instructions at the next supported step. Ordinary messages queue by default.
- **Stop:** `agent.sessions.cancel(sessionId)` targets active and queued work in one session. Cancel future scheduler deliveries separately in the application. Neither operation reverses an existing post.
