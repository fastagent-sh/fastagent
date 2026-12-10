const SAFE_SLUG = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_REF = /^[A-Za-z0-9._/@-]{1,200}$/;

export const GITHUB_TOKEN_SECRET = {
  name: "GITHUB_TOKEN",
  description: "GitHub token for private repos, Actions job logs, and approval-gated writes",
  optional: true,
} as const;

export function assertRepoSlug(owner: string, repo: string): { readonly owner: string; readonly repo: string } {
  if (!SAFE_SLUG.test(owner) || owner === "." || owner === "..") {
    throw new Error(`Invalid GitHub owner: ${JSON.stringify(owner)}`);
  }
  if (!SAFE_SLUG.test(repo) || repo === "." || repo === "..") {
    throw new Error(`Invalid GitHub repo: ${JSON.stringify(repo)}`);
  }
  return { owner, repo };
}

export function assertGitRef(ref: string): string {
  if (!SAFE_REF.test(ref) || ref.includes("..")) {
    throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`);
  }
  return ref;
}

export function githubHeaders(
  token: string | undefined,
  accept = "application/vnd.github+json",
): Record<string, string> {
  return {
    accept,
    "user-agent": "fastagent-github-repo-agent",
    "x-github-api-version": "2022-11-28",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

export function formatGitHubHttpError(status: number, target: string, hasToken: boolean): string {
  if (!hasToken && (status === 401 || status === 403 || status === 404)) {
    return `GitHub API returned HTTP ${status} for ${target} (GITHUB_TOKEN is not set — if this is a private repository or you hit GitHub's 60 req/hr anonymous rate limit, set GITHUB_TOKEN, e.g. \`export GITHUB_TOKEN="$(gh auth token)"\`)`;
  }
  return `GitHub API returned HTTP ${status} for ${target}`;
}

export function extractDiffFiles(rawDiff: string): string[] {
  const files: string[] = [];
  for (const match of rawDiff.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)) {
    const path = match[1]?.trim();
    if (path) files.push(path);
  }
  return files;
}

export function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `[...truncated ${text.length - maxChars} chars]\n${text.slice(-maxChars)}`;
}
