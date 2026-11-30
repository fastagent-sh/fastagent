import { setDefaultSandboxProviderForTest } from "../packages/fastagent/src/harnesses/sandbox-local.ts";
import { createSandboxDouble } from "./doubles/sandbox-double.ts";
import { forbidProcesses } from "./guards/forbidden.ts";

forbidProcesses();
setDefaultSandboxProviderForTest(createSandboxDouble());
