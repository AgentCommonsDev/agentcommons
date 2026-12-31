/**
 * How a pull request is written wherever one is stored or matched: `org/repo#number`. The
 * normalizers write it and the hook reads it, so the form lives in a leaf module the
 * zero-dependency hook bundle can include.
 */

/** `org/repo` of a canonical `host/org/repo`. */
export const repositorySlug = (repoName: string): string =>
  repoName.slice(repoName.indexOf("/") + 1);
export const formatPullRequest = (slug: string, number: string): string =>
  `${slug}#${number}`;
export function parsePullRequest(
  value: string,
): { slug: string; number: number } | null {
  const match = /^(.+)#([1-9]\d{0,9})$/.exec(value);
  return match?.[1] ? { slug: match[1], number: Number(match[2]) } : null;
}
