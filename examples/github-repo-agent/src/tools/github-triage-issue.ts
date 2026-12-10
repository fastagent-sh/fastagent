import { defineTool, needs } from "@fastagent-sh/fastagent";
import { assertRepoSlug, githubHeaders } from "../github-api.ts";

export default needs(
  [{ name: "GITHUB_TOKEN", description: "GitHub token with issues:write scope", optional: true }],
  ({ GITHUB_TOKEN }) =>
    defineTool({
      name: "github_triage_issue",
      description: "Apply labels and/or close a stale or duplicate GitHub issue after maintainer approval.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner, e.g. fastagent-sh" },
          repo: { type: "string", description: "Repository name, e.g. fastagent" },
          number: { type: "integer", minimum: 1, description: "Issue number" },
          addLabels: {
            type: "array",
            items: { type: "string", minLength: 1 },
            description: "Optional labels to add (e.g. ['triage', 'stale'])",
          },
          closeAs: {
            type: "string",
            enum: ["completed", "not_planned"],
            description: "Optional state_reason to close the issue",
          },
          reason: { type: "string", minLength: 1, description: "Short maintainer-facing rationale for this triage action" },
        },
        required: ["owner", "repo", "number", "reason"],
        additionalProperties: false,
      } as const,
      requiresApproval: ({ owner, repo, number, addLabels, closeAs }) => {
        const actions = [
          ...(addLabels && addLabels.length > 0 ? [`label [${addLabels.join(", ")}]`] : []),
          ...(closeAs ? [`close (${closeAs})`] : []),
        ];
        return {
          summary: `Triage ${owner}/${repo}#${number}: ${actions.join(" + ") || "update"}`,
          includeArgs: true,
          policy: {
            ruleId: "github-triage-issue",
            ruleVersion: "v1",
            requiredRole: "repo-maintainer",
          },
        };
      },
      async execute({ owner, repo, number, addLabels, closeAs, reason }) {
        const slug = assertRepoSlug(owner, repo);
        if (!GITHUB_TOKEN) {
          throw new Error("GITHUB_TOKEN is required to mutate GitHub issues");
        }
        const hasLabels = Array.isArray(addLabels) && addLabels.length > 0;
        if (!hasLabels && !closeAs) {
          throw new Error("Specify at least one of addLabels or closeAs");
        }
        const repoBase = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}`;
        const headers = { ...githubHeaders(GITHUB_TOKEN), "content-type": "application/json" };
        const signal = AbortSignal.timeout(15_000);

        if (hasLabels) {
          const labelRes = await fetch(`${repoBase}/issues/${number}/labels`, {
            method: "POST",
            headers,
            body: JSON.stringify({ labels: addLabels }),
            signal,
          });
          if (!labelRes.ok) {
            throw new Error(`GitHub addLabels failed with HTTP ${labelRes.status} on ${slug.owner}/${slug.repo}#${number}`);
          }
        }
        if (closeAs) {
          const closeRes = await fetch(`${repoBase}/issues/${number}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ state: "closed", state_reason: closeAs }),
            signal,
          });
          if (!closeRes.ok) {
            const partial = hasLabels ? ` (note: labels [${addLabels.join(", ")}] were already applied)` : "";
            throw new Error(
              `GitHub close issue failed with HTTP ${closeRes.status} on ${slug.owner}/${slug.repo}#${number}${partial}`,
            );
          }
        }
        return JSON.stringify({
          ok: true,
          target: `${slug.owner}/${slug.repo}#${number}`,
          addedLabels: addLabels ?? [],
          closedAs: closeAs ?? null,
          reason,
        });
      },
    }),
);
