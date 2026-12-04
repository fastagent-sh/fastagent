# Canonical Test Doubles & Harnesses

Reuse these shared seams instead of writing per-file mocks (enforced by `test/guards/suite-hygiene.test.ts` and `test/guards/forbidden.ts`):

| Seam | Replaces | Parity / verification |
| --- | --- | --- |
| `doubles/cli-run.ts` (`runInProcess`, `fauxAgent`, `agentWorkspace`) | Spawning `packages/fastagent/src/cli.ts` for command logic | `integration/double-parity/cli-run-parity.integration.test.ts` |
| `doubles/git-double.ts` (`gitAnswersIn`) | `packages/fastagent/src/git.ts` | `integration/double-parity/git-double.integration.test.ts` |
| `doubles/tsc-double.ts` | `packages/fastagent/src/definition/tsc.ts` | `integration/double-parity/tsc-double.integration.test.ts` |
| `doubles/postgres-double.ts` (`servedPostgres`) | A PostgreSQL server (PGlite on a loopback port) | `integration/double-parity/postgres-double.integration.test.ts`, against `FASTAGENT_TEST_POSTGRES_URL` |
| `doubles/storage-no-wait.ts` | `packages/fastagent/src/harnesses/pi-durable/storage.ts` lock wait | Fails immediately on held SQLite lock |
| `doubles/codex-model.ts` | Model providers | pi-ai's `fauxProvider` |
| `doubles/scripted-agent.ts` | In-memory scripted `Agent` double | Conforms to `packages/client/src/agent-api.ts` |
| `harnesses/agent-api-conformance.ts`, `durable-subject.ts`, `http-subject.ts` | `Agent` API contract over `pi-durable`, `dsh`, and HTTP | `unit/agent-api/{durable-agent,http-api}.test.ts`, `unit/harness-dsh/dsh-conformance.test.ts` |
| `harnesses/sandbox-provider-conformance.ts` | `SandboxProvider` security & lifecycle contract across local, remote, and commercial cloud adapters | `unit/security/cloud-sandbox-adapters.test.ts` |
