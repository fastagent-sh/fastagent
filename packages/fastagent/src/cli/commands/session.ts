/**
 * `fastagent session list` & `fastagent session export <sessionId>`: inspect sessions and export sanitized,
 * credential-free `SessionSnapshot` fixtures from a remote deployment, a running local serve, or local storage
 * without resuming unfinished turns, requiring `needs()` secrets, or creating database files on untouched directories.
 */
import { writeFileAtomic } from "../../atomic-write.ts";
import { resolveOverridePath } from "../../paths.ts";
import { readProcessEnv } from "../../process-env.ts";
import { failStartup, failUsage, formatAgentRefusal } from "../fail.ts";
import { collectSecretValuesForRedaction, exportSessionSnapshot, summarizeUsage } from "../session-snapshot.ts";
import { type CliTargetAgentOptions, withCliTargetAgent } from "../target-agent.ts";

export interface SessionCommandOptions extends CliTargetAgentOptions {
  json?: boolean;
  limit?: string;
  output?: string;
}

function parsePositiveLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    failUsage(`--limit must be an integer between 1 and 100, got "${raw}"`);
  }
  return parsed;
}

export async function runSessionList(dirArg: string, opts: SessionCommandOptions): Promise<void> {
  const limit = parsePositiveLimit(opts.limit);
  await withCliTargetAgent(
    dirArg,
    opts,
    {
      readOnly: true,
      onEmptyLocalStorage: () => {
        if (opts.json) console.log(JSON.stringify({ data: [] }));
        else console.error("[fastagent] no sessions");
      },
    },
    async ({ agent }) => {
      const page = await agent.sessions
        .list(limit === undefined ? {} : { limit })
        .catch((err: unknown) => failStartup(formatAgentRefusal(err)));
      if (opts.json) {
        console.log(JSON.stringify(page));
        return;
      }
      if (page.data.length === 0) {
        console.error("[fastagent] no sessions");
        return;
      }
      for (const s of page.data) {
        const totals = summarizeUsage(s.usage);
        const cost =
          totals.costUsd === undefined
            ? "cost:n/a"
            : `$${totals.costUsd.toFixed(4)}${totals.partialCost ? " (partial)" : ""}`;
        const title = s.title ? `  "${s.title}"` : "";
        console.log(
          `${s.id}  ${s.status.padEnd(17)}  in:${totals.inputTokens} out:${totals.outputTokens}  ${cost}${title}`,
        );
      }
    },
  );
}

export async function runSessionExport(
  sessionId: string | undefined,
  dirArg: string,
  opts: SessionCommandOptions,
): Promise<void> {
  const trimmedId = sessionId?.trim();
  if (!trimmedId) {
    failUsage("session export requires a <sessionId>");
  }
  const outPath = opts.output === undefined ? undefined : resolveOverridePath(opts.output);
  if (opts.output !== undefined && (!outPath || opts.output.trim() === "")) {
    failUsage("--output requires a non-empty file path");
  }

  await withCliTargetAgent(
    dirArg,
    opts,
    {
      readOnly: true,
      loadDefinitionForOwner: true,
      onEmptyLocalStorage: () => failStartup(new Error(`not_found: Session ${trimmedId} not found`)),
    },
    async ({ agent, definition }) => {
      const declaredSecretNames = definition?.inputs.secrets.map((s) => s.name);
      const secretValues = collectSecretValuesForRedaction(readProcessEnv(), declaredSecretNames);
      const snapshot = await exportSessionSnapshot(agent, trimmedId, { secretValues }).catch((err: unknown) =>
        failStartup(formatAgentRefusal(err)),
      );
      const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
      if (outPath !== undefined) {
        writeFileAtomic(outPath, serialized);
        console.error(`[fastagent] exported session ${trimmedId} (${snapshot.entries.length} entries) to ${outPath}`);
        return;
      }
      process.stdout.write(serialized);
    },
  );
}
