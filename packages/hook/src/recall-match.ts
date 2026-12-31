import { isAbsolute, relative, resolve, sep } from "node:path";
import { repositorySlug, type IndexedSession } from "./recall-index.js";

/** Sessions one hint names, and sessions one pull request, branch or file can offer. */
const HINT_SESSIONS = 3;
/** A prompt is read this far, to the last whole word: a cut number would name another one. */
const MAX_PROMPT_CHARS = 4096;

/** The checkout a prompt was typed in, as far as a match needs it. */
export interface PromptCheckout {
  repoName: string;
  root: string;
  /** The branch checked out now; null when detached. */
  branch: string | null;
  defaultBranches: readonly string[];
}
export interface Match {
  session: IndexedSession;
  /** What the prompt and the session share: `pull request 12`, `branch fix/x`, `src/a.ts`. */
  shared: string;
}

/**
 * A tool's file argument as the repository sees it: resolved against `cwd` (a tool gives an
 * absolute path, as Claude Code does, or one relative to `cwd`, as Gemini CLI does), made
 * relative to the repository root with POSIX slashes; null when it resolves outside the
 * repository. The server applies the same transform when it stores a session's files, so a
 * plain string equality matches.
 */
export function repositoryRelative(
  target: string,
  cwd: string,
  root: string,
): string | null {
  const absolute = isAbsolute(target) ? target : resolve(cwd, target);
  const path = relative(root, absolute);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
    return null;
  return path.split(sep).join("/");
}

function readablePart(prompt: string): string {
  if (prompt.length <= MAX_PROMPT_CHARS) return prompt;
  return prompt.slice(0, MAX_PROMPT_CHARS + 1).replace(/\S+$/, "");
}
const escaped = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Pull requests of this repository a prompt names: `#12`, `org/repo#12`, `PR 12`, its URL. */
function namedPullRequests(text: string, repoName: string): Set<number> {
  const slug = escaped(repositorySlug(repoName));
  const forms = [
    // Behind anything else that runs into the `#`, the number is another repository's, a
    // URL fragment or an HTML entity.
    `(?:(?<![\\w./&#-])|(?<![\\w./-])${slug})#(\\d+)\\b`,
    `\\b(?:PRs?|pull requests?)\\s+#?(\\d+)\\b`,
    `(?<![\\w.-])${escaped(repoName)}/pull/(\\d+)\\b`,
  ];
  return new Set(
    forms.flatMap((form) =>
      [...text.matchAll(new RegExp(form, "gi"))].map((match) =>
        Number(match[1]),
      ),
    ),
  );
}
/**
 * The names a prompt spells out, each whole: every run between spaces and quotes without
 * the punctuation around it, and the runs inside brackets, as paths may hold brackets and
 * Markdown puts paths in them. A mention's `@`, a line number and `origin/` are dropped, and
 * an absolute path inside the checkout also counts as its repository-relative form.
 */
function namedWords(text: string, root: string): Set<string> {
  const words = new Set<string>();
  const runs = [
    ...text.split(/[\s"'`“”‘’]+/),
    ...text.split(/[\s"'`“”‘’()<>[\]{},;|]+/),
  ];
  for (const run of runs) {
    const word = run
      .replace(/^[([{<,;:@]+/, "")
      .replace(/[)\]}>,;:.!?…]+$/, "")
      .replace(/(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/, "")
      .replace(/^(?:\.\/|origin\/)/, "");
    if (!word) continue;
    words.add(word);
    if (isAbsolute(word)) {
      const path = repositoryRelative(word, root, root);
      if (path) words.add(path);
    }
  }
  return words;
}
/** A one-word branch (`staging`) or file (`Makefile`) reads as an ordinary word in a prompt. */
const isPlainWord = (name: string): boolean => /^[a-z]+$/i.test(name);

/** Newest first; ISO timestamps of one server sort as text. */
const newestFirst = (sessions: readonly IndexedSession[]): IndexedSession[] =>
  [...sessions].sort((a, b) => b.startedAt.localeCompare(a.startedAt));

/**
 * The sessions that worked on exactly what a prompt names, or on the checkout's own branch
 * when it is not the default one: newest first, at most three, without those already
 * `named` in this session. Each pull request, branch and file offers its own three newest
 * sessions, so later prompts on one branch do not work back through its whole history.
 */
export function matchPrompt(
  prompt: string,
  sessions: readonly IndexedSession[],
  checkout: PromptCheckout,
  named: readonly string[] = [],
): Match[] {
  const text = readablePart(prompt);
  const pullRequests = namedPullRequests(text, checkout.repoName);
  const words = namedWords(text, checkout.root);
  const isWanted = (name: string) => words.has(name) && !isPlainWord(name);
  const sharedWith = (session: IndexedSession): string[] => [
    ...session.pullRequests
      .filter((number) => pullRequests.has(number))
      .map((number) => `pull request ${String(number)}`),
    ...session.branches
      .filter(
        (branch) =>
          !checkout.defaultBranches.includes(branch) &&
          (branch === checkout.branch || isWanted(branch)),
      )
      .map((branch) => `branch ${branch}`),
    ...session.files.filter(isWanted),
  ];
  const offered = new Map<string, number>();
  const matches: Match[] = [];
  for (const session of newestFirst(sessions)) {
    const shared = sharedWith(session).filter((name) => {
      const count = (offered.get(name) ?? 0) + 1;
      offered.set(name, count);
      return count <= HINT_SESSIONS;
    })[0];
    if (shared !== undefined && !named.includes(session.id))
      matches.push({ session, shared });
  }
  return matches.slice(0, HINT_SESSIONS);
}
/** The newest session that worked on this repository-relative file. */
export const newestOnFile = (
  file: string,
  sessions: readonly IndexedSession[],
): IndexedSession | null =>
  newestFirst(sessions).find((session) => session.files.includes(file)) ?? null;
