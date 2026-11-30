#!/usr/bin/env node
/** `npm create fastagent@latest [dir]`: thin entrypoint delegating to `@fastagent-sh/fastagent`'s `init` command. */
import process from "node:process";
import { runCli } from "@fastagent-sh/fastagent/run-cli";
import { createFastagentArgv } from "./argv.ts";

await runCli(createFastagentArgv(process.argv));
