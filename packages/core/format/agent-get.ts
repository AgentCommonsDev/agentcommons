import type {
  AgentGetMessage,
  AgentGetOutput,
  AgentGetSession,
} from "../schemas/get.js";
import type {
  MessageAuthor,
  MessageKind,
  MessageRole,
} from "../schemas/common.js";
import { activeDays, minute } from "./agent-search.js";
import type { Formatted } from "./index.js";

export function agentGetSession(session: {
  session_id: string;
  title: string | null;
  user_email: string;
  branch: string | null;
  started_at: string;
  last_activity_at: string;
  message_count: number;
  child_count: number;
}): AgentGetSession {
  return {
    session_id: session.session_id,
    title: session.title ?? "Untitled session",
    user_email: session.user_email,
    active: activeDays(session.started_at, session.last_activity_at),
    message_count: session.message_count,
    child_count: session.child_count,
    ...(session.branch ? { branch: session.branch } : {}),
  };
}
/** One message without the fields that are empty, usual, or already in the call. */
export function agentGetMessage(
  message: {
    seq: number;
    role: MessageRole;
    kind: MessageKind;
    /** Stored or guessed; null when the message is not USER text. */
    author: MessageAuthor | null;
    timestamp: string | null;
    tool_name: string | null;
    tool_use_id: string | null;
    content: string;
    /** Characters of the whole message, when the reader should know them. */
    length: number | null;
  },
  options: { roleNamed: boolean },
): AgentGetMessage {
  const { author, kind } = message;
  return {
    seq: message.seq,
    ...(message.timestamp ? { at: minute(message.timestamp) } : {}),
    ...(options.roleNamed ? {} : { role: message.role }),
    ...(author && author !== "PERSON" ? { author } : {}),
    ...(kind === "TEXT" ? {} : { kind }),
    ...(message.tool_name ? { tool_name: message.tool_name } : {}),
    ...(message.tool_use_id ? { tool_use_id: message.tool_use_id } : {}),
    content: message.content,
    ...(message.length === null ? {} : { length: message.length }),
  };
}
/** What a page's note is about; each fact adds at most one sentence. */
interface AgentGetFacts {
  firstPage: boolean;
  /** Messages listed. */
  listed: number;
  /** The read goes on after this page. */
  more: boolean;
  /** USER text messages role PERSON left out. */
  hidden: number;
  /** Authors were guessed from the text, because the session has no stored ones. */
  guessed: boolean;
  /** A message was cut so that the ones after it fit. */
  cut: boolean;
  /** Named messages the session does not have. */
  missing: readonly number[];
  /** Set when a PERSON read with `last` stopped after this many user messages. */
  searched: number | null;
}
/** How many missing messages a note names. */
const MISSING_NAMED = 10;
export function agentGetNote(facts: AgentGetFacts): string | null {
  const missing = facts.missing.slice(0, MISSING_NAMED).join(", ");
  const sentences = [
    ...(facts.missing.length
      ? [
          `This session has no message ${missing}${facts.missing.length > MISSING_NAMED ? ` and ${String(facts.missing.length - MISSING_NAMED)} more you named` : ""}.`,
        ]
      : facts.listed === 0
        ? [
            facts.more
              ? "No message matches so far; next goes on."
              : "No message matches.",
          ]
        : []),
    ...(facts.searched === null
      ? []
      : [
          `Only the newest ${String(facts.searched)} user messages were checked.`,
        ]),
    ...(facts.hidden
      ? [
          'hidden lists user messages no person typed; role "USER" shows them too.',
        ]
      : []),
    ...(facts.guessed
      ? ["Who wrote a user message is a best guess in this session."]
      : []),
    ...(facts.cut
      ? ["A message with length is cut here; seqs returns it whole."]
      : []),
    ...(facts.firstPage && facts.listed ? ["Times are UTC."] : []),
  ];
  return sentences.length ? sentences.join(" ") : null;
}
/** The text is the same JSON as `structuredContent`, so every client's model reads one shape. */
export function formatAgentGet(
  output: AgentGetOutput,
): Formatted<AgentGetOutput> {
  return { text: JSON.stringify(output), structuredContent: output };
}
