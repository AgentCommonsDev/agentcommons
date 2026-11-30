import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createInterface } from "node:readline";
import * as z from "zod";
import type { HookConfig } from "./config.js";
import { errorBodySchema } from "./identity.js";

/**
 * The stdio↔HTTP MCP bridge (`hook.js mcp`, ADR 0089). Codex 0.154 offers no literal-token or
 * `--header` option for a streamable-HTTP MCP server, only an environment-variable reference
 * that a GUI/IDE launch (a Codex started with no shell that sourced the exports) cannot
 * satisfy. Codex does support a per-server `env` table for a *stdio* server, so the installer
 * registers `agentcommons` for Codex as `node hook.js mcp` with the literal key in that table.
 * This mode is that bridge.
 *
 * It is a transparent pipe. It reads the client's JSON-RPC messages from stdin (newline
 * delimited, the MCP stdio framing — a message carries no embedded newline), forwards each to
 * the server's streamable-HTTP `/mcp` endpoint with `Authorization: Bearer <key>`, and writes
 * the server's responses (a single JSON body, or an SSE stream of one or more messages) back to
 * stdout. The client drives the MCP protocol; the bridge never interprets it beyond routing a
 * response to the request that owes one.
 *
 * It uses Node built-ins and zod, which hook.js already bundles, so it never enlarges hook.js past
 * its budget.
 */

/** `node:http`/`node:https` `request`, narrowed to the three-argument form the bridge uses. */
type Requester = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

/** `JSON.parse` that answers `undefined` for text that is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A message's id when it is a request (a response is owed); a notification or batch has none. */
function requestId(message: string): string | number | null {
  const parsed = z
    .looseObject({ id: z.union([z.string(), z.number()]) })
    .safeParse(parseJson(message));
  return parsed.success ? parsed.data.id : null;
}

/** A JSON-RPC response: the request it answers and, for an error, why. */
const jsonRpcResponseSchema = z.looseObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]),
  error: z.looseObject({ message: z.string() }).optional(),
});

/**
 * What a non-2xx answer to request `id` means for the stdio client, which has no status
 * channel. Like the SDK's own HTTP client, the bridge treats it as an error for the pending
 * request, unless the body is a JSON-RPC response to that very request, which the client
 * routes itself. A transport error the SDK answers with `id: null`, a REST envelope (401,
 * 429, 503) and a proxy's page would otherwise leave the request unanswered. Returns null to
 * relay the body, or the refusal in one line: its status and the server's reason.
 */
function refusal(
  status: number,
  body: string,
  id: string | number | null,
): string | null {
  const parsed = parseJson(body);
  const response = jsonRpcResponseSchema.safeParse(parsed);
  if (response.success && id !== null && response.data.id === id) return null;
  const envelope = errorBodySchema.safeParse(parsed);
  const reason = response.success
    ? response.data.error?.message
    : envelope.success
      ? [envelope.data.code, envelope.data.message].filter(Boolean).join(": ")
      : undefined;
  const detail = reason?.replace(/\s+/g, " ").trim().slice(0, 300);
  return `the server answered ${String(status)}${detail ? ` (${detail})` : ""}`;
}

/** Writes one JSON-RPC message to stdout as a single newline-delimited line (MCP stdio framing). */
function writeMessage(raw: string): void {
  let line: string;
  try {
    line = JSON.stringify(JSON.parse(raw) as unknown);
  } catch {
    // Not parseable as one object: still guarantee the framing by stripping any newline.
    line = raw.replace(/\r?\n/g, " ");
  }
  process.stdout.write(`${line}\n`);
}

/** The server's `Mcp-Session-Id`, echoed on later requests; null for a stateless server. */
interface Session {
  id: string | null;
}

function collectBody(response: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      text += chunk;
    });
    response.on("end", () => {
      resolve(text);
    });
    response.on("error", reject);
  });
}

/** Relays a `text/event-stream` body: each SSE event's `data` lines become one stdout message. */
function relayEventStream(response: IncomingMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let data: string[] = [];
    const flush = (): void => {
      if (data.length) {
        writeMessage(data.join("\n"));
        data = [];
      }
    };
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          flush(); // A blank line ends one SSE event.
          continue;
        }
        if (line.startsWith(":")) continue; // A comment line.
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") data.push(value);
      }
    });
    response.on("end", () => {
      flush();
      resolve();
    });
    response.on("error", reject);
  });
}

/** Forwards one client message to `/mcp` and relays whatever the server returns to stdout. */
function forward(
  endpoint: URL,
  key: string,
  session: Session,
  message: string,
  send: Requester,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
      "content-length": String(Buffer.byteLength(message)),
    };
    if (session.id) headers["mcp-session-id"] = session.id;
    const request = send(endpoint, { method: "POST", headers }, (response) => {
      const issued = response.headers["mcp-session-id"];
      if (typeof issued === "string" && issued) session.id = issued;
      const status = response.statusCode ?? 0;
      const contentType = response.headers["content-type"] ?? "";
      if (status === 202 || status === 204) {
        // Accepted with no body: a notification or response the client owes no reply for.
        response.resume();
        response.on("end", () => {
          resolve();
        });
        response.on("error", reject);
        return;
      }
      const refused = status < 200 || status >= 300;
      if (!refused && contentType.includes("text/event-stream")) {
        relayEventStream(response).then(resolve, reject);
        return;
      }
      collectBody(response).then((text) => {
        const body = text.trim();
        // A refused forward rejects, whatever its content type, so the caller answers the
        // request it was carrying.
        const reason = refused
          ? refusal(status, body, requestId(message))
          : null;
        if (reason !== null) {
          reject(new Error(reason));
          return;
        }
        if (body) writeMessage(body);
        resolve();
      }, reject);
    });
    request.on("error", reject);
    request.setTimeout(120_000, () => {
      request.destroy(new Error("the request timed out"));
    });
    request.end(message);
  });
}

interface McpBridgeOptions {
  /** Injected in tests; the bridge picks `node:http`/`node:https` by protocol otherwise. */
  send?: Requester;
  input?: NodeJS.ReadableStream;
}

/**
 * Runs the bridge until stdin closes. Messages are forwarded in the order the client sent them,
 * and each response is written before the next message is forwarded, so responses stay ordered
 * even for a server that streams. A forward that fails answers a request with a JSON-RPC error
 * so the client is never left waiting; a failed notification is dropped.
 */
export async function runMcpBridge(
  config: HookConfig,
  options: McpBridgeOptions = {},
): Promise<void> {
  const endpoint = new URL("/mcp", config.server);
  const send: Requester =
    options.send ??
    ((url, requestOptions, callback) =>
      (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        requestOptions,
        callback,
      ));
  const session: Session = { id: null };
  let chain: Promise<void> = Promise.resolve();
  const relay = createInterface({
    input: options.input ?? process.stdin,
    crlfDelay: Infinity,
  });
  relay.on("line", (raw) => {
    const message = raw.trim();
    if (!message) return;
    chain = chain.then(async () => {
      try {
        await forward(endpoint, config.key, session, message, send);
      } catch (error) {
        const id = requestId(message);
        if (id !== null)
          writeMessage(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32000,
                message: `AgentCommons MCP bridge: ${error instanceof Error ? error.message : "request failed"}`,
              },
            }),
          );
      }
    });
  });
  await new Promise<void>((resolve) => relay.once("close", resolve));
  await chain;
}
