// Prepack, run in a package's directory: copies repository LICENSE into every package, and optionally README (`--readme`)
// and English user docs (`--docs`) into `@fastagent-sh/fastagent` so coding agents can read docs locally from
// `node_modules/@fastagent-sh/fastagent/docs/`. All generated copies are git-ignored.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

copyFileSync("../../LICENSE", "LICENSE");
if (process.argv.includes("--readme")) copyFileSync("../../README.md", "README.md");
if (process.argv.includes("--docs")) {
  rmSync("docs", { recursive: true, force: true });
  mkdirSync("docs", { recursive: true });
  for (const entry of readdirSync("../../docs", { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      copyFileSync(join("../../docs", entry.name), join("docs", entry.name));
    }
  }
}
