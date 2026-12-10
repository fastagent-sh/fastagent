import { defineTool, needs } from "@fastagent-sh/fastagent";
import { assertRepoSlug, githubHeaders } from "../github-api.ts";

export default needs(
  [{ name: "GITHUB_TOKEN", description: "GitHub token with pull-requests:write scope", optional: true }],
  ({ GITHUB_TOKEN }) =>
    defineTool({
      name: "github_submit_pr_review",
      description:
        "Submit a structured GitHub pull request review with line-level inline comments after maintainer approval.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner, e.g. fastagent-sh" },
          repo: { type: "string", description: "Repository name, e.g. fastagent" },
          pullNumber: { type: "integer", minimum: 1, description: "Pull request number" },
          event: {
            type: "string",
            enum: ["COMMENT", "REQUEST_CHANGES", "APPROVE"],
            description: "GitHub review event (default: COMMENT)",
          },
          body: { type: "string", minLength: 1, description: "Top-level review summary in Markdown" },
          comments: {
            type: "array",
            description: "Optional line-level inline review comments on changed files",
            items: {
              type: "object",
              properties: {
                path: { type: "string", minLength: 1, description: "Repo-relative file path from the PR diff" },
                line: { type: "integer", minimum: 1, description: "1-based line number in the PR diff" },
                side: { type: "string", enum: ["LEFT", "RIGHT"], description: "Diff side (default: RIGHT)" },
                body: { type: "string", minLength: 1, description: "Inline review comment body" },
              },
              required: ["path", "line", "body"],
              additionalProperties: false,
            },
          },
        },
        required: ["owner", "repo", "pullNumber", "body"],
        additionalProperties: false,
      } as const,
      requiresApproval: ({ owner, repo, pullNumber, event = "COMMENT", comments = [] }) => ({
        summary: `Submit ${event} review on ${owner}/${repo}#${pullNumber} (${comments.length} inline comment${comments.length === 1 ? "" : "s"})`,
        includeArgs: true,
        policy: {
          ruleId: "github-submit-pr-review",
          ruleVersion: "v1",
          requiredRole: "repo-maintainer",
        },
      }),
      async execute({ owner, repo, pullNumber, event = "COMMENT", body, comments = [] }) {
        const slug = assertRepoSlug(owner, repo);
        if (!GITHUB_TOKEN) {
          throw new Error("GITHUB_TOKEN is required to submit pull request reviews");
        }
        const url = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/pulls/${pullNumber}/reviews`;
        const res = await fetch(url, {
          method: "POST",
          headers: { ...githubHeaders(GITHUB_TOKEN), "content-type": "application/json" },
          body: JSON.stringify({
            event,
            body,
            comments: comments.map((c) => ({
              path: c.path,
              line: c.line,
              side: c.side ?? "RIGHT",
              body: c.body,
            })),
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          throw new Error(
            `GitHub PR review POST failed with HTTP ${res.status} on ${slug.owner}/${slug.repo}#${pullNumber}`,
          );
        }
        const created = (await res.json()) as { id?: number; html_url?: string; state?: string };
        return JSON.stringify({
          ok: true,
          reviewId: created.id,
          state: created.state,
          inlineComments: comments.length,
          url: created.html_url,
        });
      },
    }),
);
