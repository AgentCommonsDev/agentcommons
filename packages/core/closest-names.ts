/** Below this score two names have too little in common to suggest one for the other. */
const CLOSE_ENOUGH = 0.6;
const LAST_WORD_WEIGHT = 0.25;
/** Equally close names listed together; more than this many is not a suggestion. */
const MOST_SUGGESTED = 3;

/** The words of a snake_case or camelCase name, in lower case. */
const words = (name: string) =>
  name
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split("_")
    .filter(Boolean);

/** Levenshtein distance over characters. */
function editDistance(a: string, b: string): number {
  let previous = Array.from(
    { length: b.length + 1 },
    (_unused, index) => index,
  );
  for (let row = 0; row < a.length; row++) {
    const current = [row + 1];
    for (let column = 0; column < b.length; column++)
      current.push(
        Math.min(
          (current[column] ?? 0) + 1,
          (previous[column + 1] ?? 0) + 1,
          (previous[column] ?? 0) + (a[row] === b[column] ? 0 : 1),
        ),
      );
    previous = current;
  }
  return previous.at(-1) ?? 0;
}
/**
 * How much two names share, 0 to 1: by whole words, or by spelling when that is closer.
 * `rank` orders names that are close enough: the last word says what a column holds, so
 * `session_title` is nearer to `title` than to `session_id`.
 */
function compare(a: string, b: string): { likeness: number; rank: number } {
  const [left, right] = [words(a), words(b)];
  const shared = left.filter((word) => right.includes(word)).length;
  const [x, y] = [left.join(""), right.join("")];
  const likeness = Math.max(
    (2 * shared) / Math.max(1, left.length + right.length),
    1 - editDistance(x, y) / Math.max(1, x.length, y.length),
  );
  const sameLast = left.at(-1) === right.at(-1);
  return { likeness, rank: likeness + (sameLast ? LAST_WORD_WEIGHT : 0) };
}
/**
 * The names closest to a guess, or none when nothing is close. `candidates` pairs the text
 * to suggest with the name it is compared by.
 */
export function closestNames(
  guess: string,
  candidates: Iterable<readonly [suggestion: string, name: string]>,
): string[] {
  const close = [...candidates]
    .map(([suggestion, name]) => ({ suggestion, ...compare(guess, name) }))
    .filter(({ likeness }) => likeness >= CLOSE_ENOUGH);
  const best = Math.max(...close.map(({ rank }) => rank));
  const closest = close.filter(({ rank }) => rank === best);
  return closest.length > MOST_SUGGESTED
    ? []
    : closest.map(({ suggestion }) => suggestion);
}
