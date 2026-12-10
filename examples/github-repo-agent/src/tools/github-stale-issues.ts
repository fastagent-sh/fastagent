import { defineTool, needs } from "@fastagent-sh/fastagent";
import { GITHUB_TOKEN_SECRET, assertRepoSlug, formatGitHubHttpError, githubHeaders } from "../github-api.ts";

export default needs(
  [GITHUB_TOKEN_SECRET],
  ({ GITHUB_TOKEN }) =>
    defineTool({
      name: "github_list_stale_issues",
      description:
        "List least-recently-updated open GitHub issues and pull requests older than staleDays for conservative triage.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner, e.g. fastagent-sh" },
          repo: { type: "string", description: "Repository name, e.g. fastagent" },
          staleDays: { type: "integer", minimum: 1, maximum: 365, description: "Minimum inactive days (default: 30)" },
          limit: { type: "integer", minimum: 1, maximum: 30, description: "Max items to return (default: 15)" },
        },
        required: ["owner", "repo"],
        additionalProperties: false,
      } as const,
      async execute({ owner, repo, staleDays = 30, limit = 15 }) {
        const slug = assertRepoSlug(owner, repo);
        const url = `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/issues?state=open&sort=updated&direction=asc&per_page=${Math.min(30, limit)}`;
        const res = await fetch(url, { headers: githubHeaders(GITHUB_TOKEN), signal: AbortSignal.timeout(15_000) });

        if (!res.ok) {
          return JSON.stringify({
            error: formatGitHubHttpError(res.status, `${slug.owner}/${slug.repo} issues`, Boolean(GITHUB_TOKEN)),
          });
        }

        const nowMs = Date.now();
        const raw = (await res.json()) as ReadonlyArray<{
          number?: number;
          title?: string;
          user?: { login?: string };
          labels?: ReadonlyArray<{ name?: string }>;
          comments?: number;
          updated_at?: string;
          pull_request?: unknown;
          html_url?: string;
        }>;

        const allItems = raw.map((item) => {
          const updatedMs = item.updated_at ? Date.parse(item.updated_at) : nowMs;
          const inactiveDays = Math.max(0, Math.floor((nowMs - updatedMs) / 86_400_000));
          return {
            kind: item.pull_request ? "pull_request" : "issue",
            number: item.number,
            title: item.title,
            author: item.user?.login ?? "unknown",
            labels: (item.labels ?? []).map((l) => l.name).filter(Boolean),
            comments: item.comments ?? 0,
            inactiveDays,
            updatedAt: item.updated_at,
            url: item.html_url,
          };
        });
        const candidates = allItems.filter((item) => item.inactiveDays >= staleDays);

        return JSON.stringify({
          repo: `${slug.owner}/${slug.repo}`,
          staleThresholdDays: staleDays,
          scannedOpenCount: allItems.length,
          staleCandidates: candidates,
          ...(candidates.length === 0 ? { oldestOpenItems: allItems.slice(0, 5) } : {}),
        });
      },
    }),
);
