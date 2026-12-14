---
title: Developer experience
status: proposed
---

# Build, ship, and operate a durable agent

> **Proposed walkthrough.** Source imports, requirement syntax, and checkpoint behavior below are design examples. For commands and APIs available today, use the [Quickstart](../docs/quickstart.md) and [Agent API](../docs/agent-api.md).

Build a release assistant that writes a checklist, renders it as HTML, and asks before publishing. Replace the worker while it waits. A reviewer should be able to inspect the same files and continue the original request without asking the agent to start over.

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
- Each invocation runs in a new process. `--last` selects the most recent session in this instance. It MUST NOT silently start a different session if the original cannot be opened.
- The result identifies `release.md` and how to open it. The user can verify that the rollback plan was added to the original checklist without knowing the runtime's directory layout.

This exercise demonstrates continuity between processes on one host. The handoff below also tests recovery without the first worker's disk.

## Define the agent in an existing application

The same agent directory can live inside a TypeScript backend. Put it under `agents/release-assistant/` and add a publishing tool. Keep mutable data outside the source tree.

```text
app/
├── src/app.ts
├── agents/release-assistant/
│   ├── index.ts                # Source entry point
│   ├── SYSTEM.md               # Instructions for preparing a release
│   ├── fastagent.config.ts     # Model and requirements
│   └── src/tools/publish.ts    # Approval policy and test publisher adapter
└── package.json
```

The proposed source entry point exports the assembled definition, including resources resolved relative to the agent directory. Importing the configuration object alone is insufficient. Local development MUST NOT require a manual build, npm workspace, or registry publication.

### Declare capabilities, not infrastructure

The release assistant needs a durable workspace, a Markdown renderer, and a credential for the test publisher. This is an illustrative configuration fragment, not an exported type:

```ts
const requirements = {
  workspace: "durable",
  commands: { pandoc: ">=3" },
  secrets: ["RELEASE_TOKEN"],
};
```

The deployment chooses the filesystem, image, and credential source. The runtime verifies `pandoc` where rendering runs. A copy on the host cannot satisfy a sandbox requirement. A failure must name the command, required version, observed version or absence, execution location, and remedy. It must not print credential values.

### Open from source or connect to a service

An application opens the instance once at startup. In this **proposed source import**, `root` identifies local storage for one trusted project. The host passes only the credentials needed by this definition.

```ts
import { openAgent } from "@fastagent-sh/fastagent";
import releaseAssistant from "./agents/release-assistant/index.ts";

const agent = await openAgent(releaseAssistant, {
  root: "./data/project-a",
  secrets: { RELEASE_TOKEN: process.env.RELEASE_TOKEN! },
});
```

Use a deterministic local model with no provider key for this exercise. A real provider may require additional credentials. Map authenticated requests to the correct instance in the backend. Reuse the handle across requests and `await agent.close()` on host shutdown.

For delivery, run `fastagent build` in the agent directory. Test and version the resulting npm package. Either import that package in place of the source entry point or run `fastagent start` with deployment storage, model configuration, and service authentication. A backend using the service replaces the opening code with:

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("http://127.0.0.1:8787", {
  apiKey: process.env.FASTAGENT_API_KEY!,
});
```

The service owns the worker lifecycle. Its API key authenticates callers; it is not the publisher token. Changing the client does not move instance data. Test each path with its own fixture, or explicitly reconnect to the same instance after releasing the previous writer.

## Publish a release with a worker handoff

Use a local test publisher outside the worker and workspace. It accepts a stable operation key, destination, and bytes, and records their digest and a receipt. Give only the publishing tool access to it. Configure a deterministic model to request the prescribed operations. No real release is published.

### 1. Prepare and review

Use the same caller with either handle. Persist the request key before sending. Keep the returned session and message IDs outside the worker.

```ts
const request = {
  conversation: "release-42",
  idempotencyKey: "prepare-release-42",
  content: "Write release.md, render release.html with pandoc, and publish it to staging.",
};
const reply = await agent.invoke(request, { wait: 120 });
const key = { sessionId: reply.sessionId, messageId: reply.id };
```

`wait` bounds the client wait. If the message is queued or running, observe it with `agent.messages.get(key)` or follow session events. If the response was lost before the IDs arrived, repeat the identical request with its original key. Do not create a new task.

At `awaiting_approval`, record the interrupt ID, destination, and digest of the rendered HTML. Review the actual bytes. Both files must be recoverable, and the publisher log must be empty. A failed message reports its error; an input request requires input, not an approval.

### 2. Replace the worker

Stop the worker and discard its local disk. Start a compatible worker with the same instance identity, durable state, workspace store, and required capabilities. Use a fresh process for the embedded path or reconnect to the replacement service. Look up the saved IDs, not the most recent conversation.

```ts
const pending = await agent.messages.get(key);
const session = await agent.sessions.get(key.sessionId);
console.log(pending.status, session.activeTools?.map((tool) => tool.name), session.usage);
```

Verify that the same decision is pending and both files match the committed versions. Verify the renderer in the replacement execution environment. The worker must not rerender or publish merely because a client reconnected.

### 3. Resolve the original decision

Only after an authorized reviewer explicitly approves the displayed target, submit the saved `interruptId` through the authenticated host. The runtime rechecks authority, tool arguments, and the artifact before executing. Never automatically approve the first item returned by a list.

```ts
const result = await agent.messages.resolve({
  sessionId: key.sessionId,
  interruptId,
  resolution: { action: "approve" },
  idempotencyKey: "approve-release-42",
});
```

Resolution can return before execution finishes. Follow the original message to its outcome. Compare the publisher's receipt to the reviewed digest and destination. Repeating this decision with the same key must not produce another publication.

### 4. Reuse the work

Start a new session on the same instance with `conversation: "support-42"`. Ask it to read `release.md` and summarize the rollback steps. Check the session entries: it can use the file but has no inherited transcript or approval from `release-42`. A separate customer instance must not see either file.

## Operate without guessing

| Situation | Action | Expected observation |
| --- | --- | --- |
| Client disconnects | Reconnect to session events after the last committed entry ID. | Recover committed entries and current activity, not every live token. |
| Instructions change | Send a message with `whenBusy: "steer"` during a run. | The instruction applies at the next supported step. Ordinary messages queue by default. |
| Work must stop | Call `agent.sessions.cancel(sessionId)` on the intended session. | Inspect affected active and queued messages. Existing external effects remain. |
| Reviewed content changes | Try to approve the old decision. | The old decision cannot publish the changed file. Review a new target. |
| An external response is lost | Look up the operation key in the publisher log. | Reconcile the receipt or report an unknown outcome. Do not generate a fresh key to force a retry. |

See the [domain model](domain-model.md) for the scope of each identifier and the [architecture](architecture.md#failure-boundaries) for recovery obligations.
