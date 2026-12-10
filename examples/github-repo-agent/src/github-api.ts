const SAFE_SLUG = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_REF = /^[A-Za-z0-9._/@-]{1,200}$/;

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

export const GITHUB_TOKEN_SECRET = {
  name: "GITHUB_TOKEN",
  description: "GitHub token for private repos, Actions job logs, and approval-gated writes",
  optional: true,
} as const;

export function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `[...truncated ${text.length - maxChars} chars]\n${text.slice(-maxChars)}`;
}
