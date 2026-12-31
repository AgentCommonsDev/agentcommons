import { searchTokens } from "@agentcommons/traces";

/** Characters (code points) of a message a result shows. */
const EXCERPT_CHARACTERS = 300;
/** Characters shown before the passage's first word, when the passage leaves room. */
const EXCERPT_LEAD = 100;
/** The excerpt's place inside the full content in UTF-8 bytes, the unit `get` cursors use. */
interface ContentRange {
  start: number;
  end: number;
  total: number;
}
export interface Excerpt {
  content: string;
  truncated: boolean;
  content_range: ContentRange | null;
}
/** How many distinct words the index makes of a query. */
export const queryTerms = (query: string): Set<string> =>
  new Set([...searchTokens(query)].map((token) => token.term));

interface Word {
  term: string;
  start: number;
  end: number;
}
/** Where a query's words occur in a text, in code points. */
function wordsIn(text: string, terms: ReadonlySet<string>): Word[] {
  const words: Word[] = [];
  let unit = 0;
  let point = 0;
  const pointAt = (index: number) => {
    point += Array.from(text.slice(unit, index)).length;
    unit = index;
    return point;
  };
  for (const { term, start, end } of searchTokens(text))
    if (terms.has(term))
      words.push({ term, start: pointAt(start), end: pointAt(end) });
  return words;
}
/**
 * The passage of at most `EXCERPT_CHARACTERS` that holds the most distinct query words,
 * the earliest of equals and no longer than they need; undefined when the text holds none.
 */
function bestPassage(
  words: readonly Word[],
): { start: number; end: number } | undefined {
  const held = new Map<string, number>();
  let best = { index: 0, distinct: 0 };
  let next = 0;
  for (const [index, first] of words.entries()) {
    for (let word = words[next]; word; word = words[next]) {
      if (next > index && word.end > first.start + EXCERPT_CHARACTERS) break;
      held.set(word.term, (held.get(word.term) ?? 0) + 1);
      next += 1;
    }
    if (held.size > best.distinct) best = { index, distinct: held.size };
    const count = held.get(first.term) ?? 0;
    if (count > 1) held.set(first.term, count - 1);
    else held.delete(first.term);
  }
  const passage = words.slice(best.index);
  const [first] = passage;
  const seen = new Set<string>();
  const last = passage.find(
    (word) => seen.add(word.term).size === best.distinct,
  );
  return first && last ? { start: first.start, end: last.end } : undefined;
}
/** The part of a message a result shows: all of a short one, else its best passage. */
export function excerpt(text: string, terms: ReadonlySet<string>): Excerpt {
  const points = Array.from(text);
  if (points.length <= EXCERPT_CHARACTERS)
    return { content: text, truncated: false, content_range: null };
  const passage = bestPassage(wordsIn(text, terms)) ?? { start: 0, end: 0 };
  const lead = Math.min(
    EXCERPT_LEAD,
    Math.max(0, EXCERPT_CHARACTERS - (passage.end - passage.start)),
  );
  const start = Math.max(
    0,
    Math.min(points.length - EXCERPT_CHARACTERS, passage.start - lead),
  );
  const content = points.slice(start, start + EXCERPT_CHARACTERS).join("");
  const startBytes = Buffer.byteLength(points.slice(0, start).join(""));
  return {
    content,
    truncated: true,
    content_range: {
      start: startBytes,
      end: startBytes + Buffer.byteLength(content),
      total: Buffer.byteLength(text),
    },
  };
}
