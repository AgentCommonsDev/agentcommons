import { isAbsolute, relative, resolve, sep } from "node:path";
import { repositorySlug } from "../../core/metadata/pull-request.js";
import { escapeRegExp } from "./blocks.js";
import type { IndexedSession } from "./recall-index.js";
import { isPlainWord } from "./repository.js";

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
/** One or more pull requests in prose: `PR 12`, `#12`, `PRs #12, #13 and #14`. */
const REFERENCES =
  "(?:(?:PRs?|pull requests?)[ \\t]+)?#?\\d+(?:(?:,|,? and)[ \\t]+#?\\d+)*";
const REPOSITORY = "(?<![\\w./-])([\\w.:/-]*\\/[\\w.-]*[\\w-])";
/** A repository's name right before a reference, `acme/api PR 12`, or after it, `#12 in acme/api`. */
const PLACED_REFERENCES = [
  new RegExp(`${REPOSITORY}(?:'s|[:)\`"'])*[ \\t]+${REFERENCES}\\b`, "gi"),
  new RegExp(
    `(?<![\\w./&#-])${REFERENCES}[ \\t]+(?:of|in|from)[ \\t]+[\`"'(]?${REPOSITORY}`,
    "gi",
  ),
];
/** The text without the references it places in another repository. */
function withoutOtherRepositories(text: string, slug: string): string {
  // Also a URL inside this repository, such as one of its pull requests.
  const own = new RegExp(`(?:^|/)${escapeRegExp(slug)}(?:/|$)`, "i");
  return PLACED_REFERENCES.reduce(
    (rest, placed) =>
      rest.replace(placed, (reference, repository: string) =>
        own.test(repository) ? reference : " ",
      ),
    text,
  );
}
/**
 * Pull requests of this repository a prompt names: `#12`, `org/repo#12`, `PR 12`, its URL.
 * `#1` to `#9` alone read as a rank or a step (`the #1 priority`), so those need one of the
 * longer forms.
 */
function namedPullRequests(prompt: string, repoName: string): Set<number> {
  const name = repositorySlug(repoName);
  const text = withoutOtherRepositories(prompt, name);
  const slug = escapeRegExp(name);
  const forms = [
    // Behind anything else that runs into the `#`, the number is another repository's, a
    // URL fragment or an HTML entity.
    "(?<![\\w./&#-])#(\\d{2,})\\b",
    `(?<![\\w./-])${slug}#(\\d+)\\b`,
    `\\b(?:PRs?|pull requests?)\\s+#?(\\d+)\\b`,
    `(?<![\\w.-])${escapeRegExp(repoName)}/pull/(\\d+)\\b`,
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

/**
 * The sessions, given newest first, that worked on exactly what a prompt names, or on the checkout's own branch
 * when it is not the default one: at most three, without those already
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
  for (const session of sessions) {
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
/** The newest of `sessions`, given newest first, that worked on this repository-relative file. */
export const newestOnFile = (
  file: string,
  sessions: readonly IndexedSession[],
): IndexedSession | null =>
  sessions.find((session) => session.files.includes(file)) ?? null;
