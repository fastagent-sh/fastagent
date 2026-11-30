#!/usr/bin/env node
/** `npm create fastagent@latest [dir]`: thin entrypoint delegating to `@fastagent-sh/fastagent`'s `init` command. */
import { runCli } from "@fastagent-sh/fastagent/internal";
import { createFastagentArgv } from "./argv.ts";

await runCli(createFastagentArgv(process.argv));
