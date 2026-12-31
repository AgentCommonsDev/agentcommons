import { describe, expect, it } from "vitest";
import { agentGetMessage, agentGetNote, agentGetSession } from "./agent-get.js";
import { formatCompactJson } from "./index.js";

const session = {
  session_id: "0192a3f0-7c1e-7d1a-9b0e-3f2a1c9d4e55",
  title: null,
  user_email: "alex@example.com",
  branch: null,
  started_at: "2026-08-01T10:00:00.000Z",
  last_activity_at: "2026-08-01T12:00:00.000Z",
  message_count: 3,
  child_count: 0,
};
const message = {
  seq: 4,
  role: "USER",
  kind: "TEXT",
  author: "PERSON",
  timestamp: "2026-08-01T10:04:59.900Z",
  tool_name: null,
  tool_use_id: null,
  content: "Retry it.",
  length: null,
} as const;

describe("what the get tool shows", () => {
  // @req R-GET-15
  it("leaves out empty fields and what the call already said", () => {
    expect(agentGetSession(session)).toEqual({
      session_id: session.session_id,
      title: "Untitled session",
      user_email: "alex@example.com",
      active: "2026-08-01",
      message_count: 3,
      child_count: 0,
    });
    expect(
      agentGetSession({
        ...session,
        title: "Fix retries",
        branch: "main",
        last_activity_at: "2026-08-03T00:00:00.000Z",
      }),
    ).toMatchObject({
      title: "Fix retries",
      active: "2026-08-01 to 2026-08-03",
      branch: "main",
    });
    expect(agentGetMessage(message, { roleNamed: true })).toEqual({
      seq: 4,
      at: "2026-08-01 10:04",
      content: "Retry it.",
    });
    expect(
      agentGetMessage({ ...message, author: "HARNESS" }, { roleNamed: false }),
    ).toEqual({
      seq: 4,
      at: "2026-08-01 10:04",
      role: "USER",
      author: "HARNESS",
      content: "Retry it.",
    });
    expect(
      agentGetMessage(
        {
          ...message,
          role: "ASSISTANT",
          kind: "TOOL_USE",
          author: null,
          timestamp: null,
          tool_name: "Bash",
          tool_use_id: "call-1",
          length: 900,
        },
        { roleNamed: false },
      ),
    ).toEqual({
      seq: 4,
      role: "ASSISTANT",
      kind: "TOOL_USE",
      tool_name: "Bash",
      tool_use_id: "call-1",
      content: "Retry it.",
      length: 900,
    });
  });
  // @req R-GET-15
  it("says in the note only what the page needs", () => {
    const facts = {
      firstPage: false,
      listed: 2,
      more: false,
      hidden: 0,
      guessed: false,
      cut: false,
      missing: [],
      searched: null,
    };
    expect(agentGetNote(facts)).toBeNull();
    expect(agentGetNote({ ...facts, firstPage: true })).toBe("Times are UTC.");
    expect(agentGetNote({ ...facts, firstPage: true, listed: 0 })).toBe(
      "No message matches.",
    );
    expect(agentGetNote({ ...facts, listed: 0, more: true })).toBe(
      "No message matches so far; next goes on.",
    );
    expect(
      agentGetNote({
        ...facts,
        missing: Array.from({ length: 12 }, (_unused, index) => index),
      }),
    ).toBe(
      "This session has no message 0, 1, 2, 3, 4, 5, 6, 7, 8, 9 and 2 more you named.",
    );
    expect(
      agentGetNote({ ...facts, hidden: 1, guessed: true, cut: true }),
    ).toBe(
      'hidden lists user messages no person typed; role "USER" shows them too. Who wrote a user message is a best guess in this session. A message with length is cut here; seqs returns it whole.',
    );
    expect(agentGetNote({ ...facts, searched: 10 })).toBe(
      "Only the newest 10 user messages were checked.",
    );
  });
  // @req R-GET-15
  it("returns the same JSON as text and as structured content", () => {
    const output = {
      link: "https://app.example.com/app/sessions/x#{seq}",
      messages: [{ seq: 1, content: "a" }],
    };
    const formatted = formatCompactJson(output);
    expect(JSON.parse(formatted.text)).toEqual(output);
    expect(formatted.structuredContent).toEqual(output);
  });
});
