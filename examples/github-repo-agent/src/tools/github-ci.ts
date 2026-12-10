import { defineTool, needs } from "@fastagent-sh/fastagent";
import {
  GITHUB_TOKEN_SECRET,
  assertGitRef,
  assertRepoSlug,
  formatGitHubHttpError,
  githubHeaders,
  truncateTail,
} from "../github-api.ts";

const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const MAX_LOG_CHARS = 8_000;

export default needs(
  [GITHUB_TOKEN_SECRET],
  ({ GITHUB_TOKEN }) =>
    defineTool({
      name: "github_get_ci_failures",
      description:
        "Inspect failing GitHub Check Runs for a branch or commit SHA, including failing Actions job log tails when GITHUB_TOKEN is available.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner, e.g. fastagent-sh" },
          repo: { type: "string", description: "Repository name, e.g. fastagent" },
          ref: { type: "string", description: "Branch name, tag, or commit SHA (e.g. main)" },
        },
        required: ["owner", "repo", "ref"],
        additionalProperties: false,
      } as const,
      async execute({ owner, repo, ref }) {
        const slug = assertRepoSlug(owner, repo);
        const safeRef = assertGitRef(ref);
        const repoBase = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}`;
        const signal = AbortSignal.timeout(15_000);
        const headers = githubHeaders(GITHUB_TOKEN);

        const checksRes = await fetch(
          `${repoBase}/commits/${encodeURIComponent(safeRef)}/check-runs?per_page=50`,
          { headers, signal },
        );
        if (!checksRes.ok) {
          return JSON.stringify({
            error: formatGitHubHttpError(
              checksRes.status,
              `${slug.owner}/${slug.repo}@${safeRef} check-runs`,
              Boolean(GITHUB_TOKEN),
            ),
          });
        }

        const payload = (await checksRes.json()) as {
          total_count?: number;
          check_runs?: ReadonlyArray<{
            id?: number;
            name?: string;
            status?: string;
            conclusion?: string | null;
            html_url?: string;
            output?: { title?: string | null; summary?: string | null };
          }>;
        };

        const runs = payload.check_runs ?? [];
        const failing = runs.filter((r) => r.conclusion && FAILING_CONCLUSIONS.has(r.conclusion));
        const inProgress = runs.filter((r) => r.status !== "completed").map((r) => r.name);

        const failuresWithLogs = await Promise.all(
          failing.slice(0, 5).map(async (run) => {
            let logTail: string | undefined;
            let logError: string | undefined;
            if (!GITHUB_TOKEN) {
              logError = "GITHUB_TOKEN not set; cannot download raw Actions job logs";
            } else if (typeof run.id === "number") {
              try {
                const logRes = await fetch(`${repoBase}/actions/jobs/${run.id}/logs`, {
                  headers,
                  redirect: "follow",
                  signal,
                });
                if (logRes.ok) {
                  logTail = truncateTail(await logRes.text(), MAX_LOG_CHARS);
                } else {
                  logError =
                    logRes.status === 403
                      ? "GitHub job logs returned HTTP 403 (verify GITHUB_TOKEN has actions: read permission)"
                      : `GitHub job logs returned HTTP ${logRes.status}`;
                }
              } catch (error) {
                logError = `Failed to download job logs: ${error instanceof Error ? error.message : String(error)}`;
              }
            }
            return {
              id: run.id,
              name: run.name,
              conclusion: run.conclusion,
              url: run.html_url,
              summary: (run.output?.summary ?? run.output?.title ?? "").slice(0, 1_000),
              ...(logTail ? { logTail } : {}),
              ...(logError ? { logError } : {}),
            };
          }),
        );

        return JSON.stringify({
          repo: `${slug.owner}/${slug.repo}`,
          ref: safeRef,
          totalChecks: payload.total_count ?? runs.length,
          failingCount: failing.length,
          inProgress,
          failures: failuresWithLogs,
        });
      },
    }),
);
