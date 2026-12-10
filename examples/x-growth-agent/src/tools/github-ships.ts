import { defineTool } from "@fastagent-sh/fastagent";

const REPO_SLUG_PATTERN = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

export default defineTool({
  name: "github_recent_ships",
  description:
    "Fetch recently merged pull requests and latest releases from a public GitHub repository (e.g. fastagent-sh/fastagent) to ground Build-in-Public X posts in real shipped work.",
  parameters: {
    type: "object",
    properties: {
      repo: {
        type: "string",
        description: 'Public GitHub "owner/repo" slug (defaults to "fastagent-sh/fastagent")',
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 15,
        description: "Maximum merged PRs to return (1-15, default 6)",
      },
    },
    additionalProperties: false,
  } as const,
  async execute({ repo = "fastagent-sh/fastagent", limit = 6 }) {
    const slug = repo.trim();
    if (!REPO_SLUG_PATTERN.test(slug) || slug.includes("..")) {
      throw new Error(`Invalid GitHub repo slug: ${JSON.stringify(repo)} (expected "owner/repo")`);
    }
    const headers = {
      accept: "application/vnd.github+json",
      "user-agent": "fastagent-x-growth-agent",
      "x-github-api-version": "2022-11-28",
    };
    const signal = AbortSignal.timeout(15_000);
    const [prsRes, relRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${slug}/pulls?state=closed&sort=updated&direction=desc&per_page=${Math.min(30, limit * 3)}`, {
        headers,
        signal,
      }),
      fetch(`https://api.github.com/repos/${slug}/releases?per_page=3`, { headers, signal }),
    ]);

    if (!prsRes.ok) {
      throw new Error(`GitHub PRs lookup failed for ${slug} with HTTP ${prsRes.status}`);
    }
    const prsRaw = (await prsRes.json()) as readonly {
      number: number;
      title: string;
      body?: string | null;
      html_url: string;
      merged_at: string | null;
      user?: { login?: string };
    }[];
    const cleanExcerpt = (text: string | null | undefined): string =>
      (text ?? "").replace(/\s+/g, " ").trim().slice(0, 260);
    const mergedPrs = prsRaw
      .filter((pr) => pr.merged_at !== null)
      .slice(0, limit)
      .map((pr) => ({
        number: pr.number,
        title: pr.title,
        summary: cleanExcerpt(pr.body),
        url: pr.html_url,
        mergedAt: pr.merged_at,
        author: pr.user?.login,
      }));

    const releases = relRes.ok
      ? (
          (await relRes.json()) as readonly {
            tag_name: string;
            name: string;
            body?: string | null;
            html_url: string;
            published_at: string;
          }[]
        ).map((rel) => ({
          tag: rel.tag_name,
          name: rel.name,
          summary: cleanExcerpt(rel.body),
          url: rel.html_url,
          publishedAt: rel.published_at,
        }))
      : [];

    return JSON.stringify({ repo: slug, mergedPrs, releases });
  },
});
