import { defineTool, needs } from "@fastagent-sh/fastagent";
import {
  GITHUB_TOKEN_SECRET,
  assertRepoSlug,
  extractDiffFiles,
  formatGitHubHttpError,
  githubHeaders,
} from "../github-api.ts";

const MAX_DIFF_CHARS = 50_000;
const MAX_COMMENTS = 50;

export default needs(
  [GITHUB_TOKEN_SECRET],
  ({ GITHUB_TOKEN }) =>
    defineTool({
      name: "github_get_thread",
      description:
        "Fetch a GitHub issue or pull request's metadata, latest comments in chronological order, and (for pull requests) unified diff.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner, e.g. fastagent-sh" },
          repo: { type: "string", description: "Repository name, e.g. fastagent" },
          number: { type: "integer", minimum: 1, description: "Issue or pull request number" },
        },
        required: ["owner", "repo", "number"],
        additionalProperties: false,
      } as const,
      async execute({ owner, repo, number }) {
        const slug = assertRepoSlug(owner, repo);
        const repoBase = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}`;
        const signal = AbortSignal.timeout(15_000);
        const headers = githubHeaders(GITHUB_TOKEN);

        const issueRes = await fetch(`${repoBase}/issues/${number}`, { headers, signal });
        if (!issueRes.ok) {
          return JSON.stringify({
            error: formatGitHubHttpError(issueRes.status, `${slug.owner}/${slug.repo}#${number}`, Boolean(GITHUB_TOKEN)),
          });
        }

        const issue = (await issueRes.json()) as {
          number?: number;
          title?: string;
          state?: string;
          body?: string | null;
          user?: { login?: string };
          author_association?: string;
          labels?: ReadonlyArray<{ name?: string }>;
          pull_request?: { url?: string };
          updated_at?: string;
          comments?: number;
        };

        const isPullRequest = Boolean(issue.pull_request);
        const totalComments = issue.comments ?? 0;
        // `/issues/{number}/comments` always returns ascending order (no `direction` param); fetch the last 1–2 pages
        // and slice the tail so page-boundary threads (e.g. 51 comments) still return a full latest-comments window.
        const lastPage = Math.max(1, Math.ceil(totalComments / MAX_COMMENTS));
        const pageUrl = (page: number) => `${repoBase}/issues/${number}/comments?per_page=${MAX_COMMENTS}&page=${page}`;
        const needPrevPage = totalComments > MAX_COMMENTS && totalComments % MAX_COMMENTS !== 0;

        const [prevCommentsRes, commentsRes, prRes, diffRes] = await Promise.all([
          needPrevPage ? fetch(pageUrl(lastPage - 1), { headers, signal }) : Promise.resolve(undefined),
          totalComments > 0 ? fetch(pageUrl(lastPage), { headers, signal }) : Promise.resolve(undefined),
          isPullRequest ? fetch(`${repoBase}/pulls/${number}`, { headers, signal }) : Promise.resolve(undefined),
          isPullRequest
            ? fetch(`${repoBase}/pulls/${number}`, {
                headers: githubHeaders(GITHUB_TOKEN, "application/vnd.github.v3.diff"),
                signal,
              })
            : Promise.resolve(undefined),
        ]);

        type RawComment = {
          id?: number;
          user?: { login?: string };
          author_association?: string;
          body?: string | null;
          created_at?: string;
        };
        let comments: Array<Record<string, unknown>> = [];
        let commentsError: string | undefined;
        if (commentsRes !== undefined) {
          if (commentsRes.ok) {
            const prevRaw = prevCommentsRes?.ok ? ((await prevCommentsRes.json()) as ReadonlyArray<RawComment>) : [];
            const lastRaw = (await commentsRes.json()) as ReadonlyArray<RawComment>;
            comments = [...prevRaw, ...lastRaw].slice(-MAX_COMMENTS).map((c) => ({
              id: c.id,
              author: c.user?.login ?? "unknown",
              association: c.author_association,
              createdAt: c.created_at,
              body: (c.body ?? "").slice(0, 2_000),
            }));
          } else {
            commentsError = `GitHub comments request returned HTTP ${commentsRes.status}`;
          }
        }

        let prSummary: Record<string, unknown> | undefined;
        if (isPullRequest) {
          const pr =
            prRes?.ok
              ? ((await prRes.json()) as {
                  base?: { ref?: string };
                  head?: { ref?: string; sha?: string };
                  changed_files?: number;
                  additions?: number;
                  deletions?: number;
                  mergeable_state?: string;
                })
              : undefined;
          const rawDiff = diffRes?.ok ? await diffRes.text() : undefined;
          const allDiffFiles = rawDiff !== undefined ? extractDiffFiles(rawDiff) : [];
          const diffTruncated = rawDiff !== undefined && rawDiff.length > MAX_DIFF_CHARS;
          const keptDiff = diffTruncated ? rawDiff.slice(0, MAX_DIFF_CHARS) : rawDiff;
          const keptFiles = keptDiff !== undefined ? new Set(extractDiffFiles(keptDiff)) : new Set<string>();
          const omittedDiffFiles = diffTruncated ? allDiffFiles.filter((f) => !keptFiles.has(f)) : [];
          prSummary = {
            base: pr?.base?.ref,
            head: pr?.head?.ref,
            headSha: pr?.head?.sha,
            changedFiles: pr?.changed_files,
            changedFilePaths: allDiffFiles,
            additions: pr?.additions,
            deletions: pr?.deletions,
            mergeableState: pr?.mergeable_state,
            diffTruncated,
            ...(omittedDiffFiles.length > 0 ? { omittedDiffFiles } : {}),
            diff:
              keptDiff === undefined
                ? `[diff unavailable: HTTP ${diffRes?.status ?? "unknown"}]`
                : diffTruncated
                  ? `${keptDiff}\n\n[diff truncated; omitted files listed in omittedDiffFiles]`
                  : keptDiff,
          };
        }

        return JSON.stringify({
          kind: isPullRequest ? "pull_request" : "issue",
          number: issue.number,
          title: issue.title,
          state: issue.state,
          author: issue.user?.login ?? "unknown",
          authorAssociation: issue.author_association,
          labels: (issue.labels ?? []).map((l) => l.name).filter(Boolean),
          updatedAt: issue.updated_at,
          body: (issue.body ?? "").slice(0, 4_000),
          totalComments,
          commentsPage: lastPage,
          comments,
          ...(commentsError ? { commentsError } : {}),
          ...(prSummary ? { pullRequest: prSummary } : {}),
        });
      },
    }),
);
