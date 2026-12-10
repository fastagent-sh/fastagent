import { defineTool, needs } from "@fastagent-sh/fastagent";
import { assertRepoSlug, githubHeaders } from "../github-api.ts";

export default needs(
  [{ name: "GITHUB_TOKEN", description: "GitHub token with issues:write / pull-requests:write scope", optional: true }],
  ({ GITHUB_TOKEN }) =>
    defineTool({
      name: "github_post_comment",
      description: "Post a comment on a GitHub issue or pull request after maintainer approval.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner, e.g. fastagent-sh" },
          repo: { type: "string", description: "Repository name, e.g. fastagent" },
          number: { type: "integer", minimum: 1, description: "Issue or pull request number" },
          body: { type: "string", minLength: 1, description: "Markdown comment body to publish" },
        },
        required: ["owner", "repo", "number", "body"],
        additionalProperties: false,
      } as const,
      requiresApproval: ({ owner, repo, number }) => ({
        summary: `Post comment on ${owner}/${repo}#${number}`,
        includeArgs: true,
        policy: {
          ruleId: "github-post-comment",
          ruleVersion: "v1",
          requiredRole: "repo-maintainer",
        },
      }),
      async execute({ owner, repo, number, body }) {
        const slug = assertRepoSlug(owner, repo);
        if (!GITHUB_TOKEN) {
          throw new Error("GITHUB_TOKEN is required to post comments to GitHub");
        }
        const url = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/issues/${number}/comments`;
        const res = await fetch(url, {
          method: "POST",
          headers: { ...githubHeaders(GITHUB_TOKEN), "content-type": "application/json" },
          body: JSON.stringify({ body }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          throw new Error(`GitHub comment POST failed with HTTP ${res.status} on ${slug.owner}/${slug.repo}#${number}`);
        }
        const created = (await res.json()) as { id?: number; html_url?: string };
        return JSON.stringify({ ok: true, commentId: created.id, url: created.html_url });
      },
    }),
);
