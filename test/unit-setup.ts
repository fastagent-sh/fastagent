import { setDefaultSandboxProviderForTest } from "../packages/fastagent/src/harness.ts";
import { createSandboxDouble } from "./doubles/sandbox-double.ts";
import { forbidProcesses } from "./guards/forbidden.ts";

forbidProcesses();
setDefaultSandboxProviderForTest(createSandboxDouble());
