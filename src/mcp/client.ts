import { type Session } from "../auth/session.js";
import { CliError, EXIT } from "../errors.js";
import { waiting } from "../net.js";
import { safeText } from "../output.js";
import { isRecord } from "../record.js";
import { VERSION } from "../version.js";
import {
  HttpStatusError,
  NetworkError,
  RpcError,
  type RequestOptions,
  post,
} from "./http.js";

/**
 * The CLI is one more MCP client. Every command is a tool call to
 * `<origin>/api/mcp` with the customer's own token; the server decides what
 * that token may see. A 401 gets one refresh and one retry, then exit 3.
 */
export type ToolResult = { data: unknown; requestId: string | null };

/** Where the server puts a tool error's stable code (lib/mcp/server.ts). */
export const ERROR_CODE_META = "io.crisper/errorCode";
/** Seconds to wait, on rate_limited tool errors (servers from MCP 1.4.0). */
export const RETRY_AFTER_META = "io.crisper/retryAfterSeconds";

function paused(retryAfterSeconds = 60) {
  return new CliError(
    "CAPABILITY_UNAVAILABLE",
    "Crisper's terminal access is paused right now.",
    {
      exit: EXIT.unavailable,
      retryable: true,
      retryAfterSeconds,
      next: "Use the dashboard for now and try again later.",
    },
  );
}
function transient(retryAfterSeconds: number) {
  return new CliError("SERVER_ERROR", "Crisper couldn't answer just now.", {
    exit: EXIT.failure,
    retryable: true,
    retryAfterSeconds,
    next: `Try again in ${retryAfterSeconds} seconds.`,
  });
}
function rateLimited(retryAfterSeconds: number) {
  return new CliError("RATE_LIMITED", "Too many requests right now.", {
    exit: EXIT.rateLimited,
    retryable: true,
    retryAfterSeconds,
    next: `Wait ${retryAfterSeconds} seconds and try again.`,
  });
}
function notVisible() {
  return new CliError(
    "ACCESS_DENIED",
    "Not found, or this login can't see it.",
    {
      exit: EXIT.denied,
      next: "Check `crisper orgs list`, `crisper sites list` and the --org or --site value.",
    },
  );
}
function generic() {
  return new CliError(
    "SERVER_ERROR",
    "Crisper could not complete that request.",
    {
      exit: EXIT.failure,
      next: "Check the values you passed. If it keeps failing, email support@crisper.io.",
    },
  );
}

/**
 * Map a tool error to a CLI error. The stable code in `_meta` decides; the
 * text is only shown for Crisper's own messages (the server sends a generic
 * text for anything else, code `internal`). Older servers send no code: then
 * the few exact texts they used are matched, and everything else is generic.
 */
/** The server appends one of these to a write error; they name MCP tools, so the CLI drops them and says its own next step. */
const WRITE_SUFFIX =
  / The change may have completed\. (Check get_connection and list_sites before retrying a create request|Call list_members before retrying)\.$/;

export function toolError(
  text: string,
  code: string | null,
  write: boolean,
  retryAfterSeconds: number | null = null,
): CliError {
  // Only made for the codes that show it: other texts can be huge.
  const message = () => safeText(text.trim().replace(WRITE_SUFFIX, ""));
  switch (code ?? legacyCode(text.trim())) {
    case "auth_required":
      return new CliError(
        "AUTH_EXPIRED",
        "Your sign-in is no longer accepted.",
        {
          exit: EXIT.auth,
          next: "Run `crisper login`.",
        },
      );
    // Disconnect on /mcp/authorize blocks this app before any tool runs, so
    // nothing changed. Signing in again does not undo it (the server keeps
    // this text off the auth prefix so clients don't loop through OAuth).
    case "agent_disconnected":
      return new CliError(
        "ACCESS_DENIED",
        message() ||
          "This app was disconnected from Crisper. To use it again, open /mcp/authorize on crisper.io and choose Allow again.",
        {
          exit: EXIT.denied,
          next: "Choose Allow again there, then run the command again. `crisper login` does not reconnect it.",
        },
      );
    case "not_enabled":
      return paused();
    case "unavailable":
      return transient(5);
    case "rate_limited":
      return rateLimited(retryAfterSeconds ?? 60);
    case "site_unavailable":
      return notVisible();
    case "org_required":
      return new CliError("INVALID_ARGUMENT", "Choose an organization first.", {
        exit: EXIT.usage,
        next: "Run `crisper orgs use` to choose one, or pass --org.",
      });
    case "in_progress":
      return new CliError("SERVER_ERROR", message(), {
        exit: EXIT.failure,
        retryable: true,
        retryAfterSeconds: 60,
        next: "Wait a minute, then check before retrying.",
      });
    // These two server texts name MCP tools; the CLI says it in its own words.
    case "tracking_not_ready":
      return new CliError(
        "CUSTOMER_ACTION_REQUIRED",
        "Tracking isn't set up for this website yet: Crisper creates the tracking domain once billing is active.",
        {
          exit: EXIT.customerAction,
          next: "Run `crisper sites status` to see the next step.",
        },
      );
    case "no_subscription":
      return new CliError(
        "CUSTOMER_ACTION_REQUIRED",
        "This website has no active subscription.",
        {
          exit: EXIT.customerAction,
          next: "Run `crisper billing status` to check.",
        },
      );
    case "domain_taken":
    case "integration_taken":
      return new CliError("CONFLICT", message(), {
        exit: EXIT.denied,
        next: "Email support@crisper.io if this should belong to you.",
      });
    case "integration_conflict":
      return new CliError("CONFLICT", message(), {
        exit: EXIT.denied,
        next: "Review saved integrations and choose a compatible identifier or attachment.",
      });
    case "admin_required":
      return new CliError("ACCESS_DENIED", message(), {
        exit: EXIT.denied,
        next: "Ask an organization admin to make this change.",
      });
    case "confirmation_invalid":
      return new CliError("INVALID_ARGUMENT", message(), {
        exit: EXIT.usage,
        next: "Run the command again to get a fresh confirmation.",
      });
    case "invalid_argument":
      return new CliError("INVALID_ARGUMENT", message(), {
        exit: EXIT.usage,
        next: "Check the values you passed and try again.",
      });
    case "failed":
      return write
        ? unconfirmed(message())
        : new CliError("SERVER_ERROR", message(), { exit: EXIT.failure });
    default:
      return write ? unconfirmed(null) : generic();
  }
}

/** A write that failed may still have happened; never invite a blind retry. */
const CHECK_BEFORE_RETRY =
  "Check with `crisper sites status` or `crisper billing status` before trying again.";

function unconfirmed(message: string | null) {
  return new CliError(
    "WRITE_UNCONFIRMED",
    message ?? "Crisper couldn't confirm whether that change was made.",
    { exit: EXIT.unconfirmed, next: CHECK_BEFORE_RETRY },
  );
}

function abortError() {
  const error = new Error("Interrupted");
  error.name = "AbortError";
  return error;
}

/** Exact texts from servers older than the error-code release (before 0.3.04). */
const LEGACY: Record<string, string> = {
  "Authentication required.": "auth_required",
  "Authentication required or this client is not enabled.": "auth_required",
  "MCP is not enabled.": "not_enabled",
  "Crisper MCP is unavailable.": "not_enabled",
  "MCP origin is not configured.": "not_enabled",
  "Sign-in check is unavailable. Retry shortly.": "unavailable",
  "Rate limit reached. Retry in one minute.": "rate_limited",
  "Site or organization unavailable.": "site_unavailable",
  "Site unavailable.": "site_unavailable",
  "Organization access could not be verified.": "unavailable",
  "Pass websiteId from list_sites.": "invalid_argument",
};
function legacyCode(text: string): string | null {
  return LEGACY[text] ?? null;
}

const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

type Connection = {
  endpoint: string;
  headers: Record<string, string>;
  nextId: number;
};

// Only session metadata survives a POST. Once opened, each subsequent call on
// a reused connection supplies its own fetcher, abort signal and deadline.
type Opening = {
  controller: AbortController;
  promise: Promise<Connection>;
  waiters: number;
  retired?: boolean;
};
const connections = new Map<string, Opening | Connection>();

// A worker may still be reconnecting with the previous token. Let it finish
// and handle its own 401 without cancelling the rest of the batch.
export function retireConnection(origin: string, token: string) {
  const key = `${origin} ${token}`;
  const entry = connections.get(key);
  if (entry && "controller" in entry) entry.retired = true;
  else connections.delete(key);
}

export async function closeConnections() {
  for (const entry of connections.values())
    if ("controller" in entry) entry.controller.abort();
  connections.clear();
}

async function openConnection(
  origin: string,
  token: string,
  options: RequestOptions,
): Promise<Connection> {
  const endpoint = `${origin}/api/mcp`;
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
  const init = await post(
    endpoint,
    headers,
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "crisperio-cli", version: VERSION },
      },
    },
    options,
  );
  const session = init.headers.get("mcp-session-id");
  const version = init.result.protocolVersion;
  if (
    version !== undefined &&
    (typeof version !== "string" || !SUPPORTED_PROTOCOL_VERSIONS.has(version))
  )
    throw new Error("Unsupported MCP protocol version");
  const negotiated = {
    ...headers,
    ...(session ? { "mcp-session-id": session } : {}),
    "mcp-protocol-version":
      typeof version === "string" ? version : PROTOCOL_VERSION,
  };
  await post(
    endpoint,
    negotiated,
    { method: "notifications/initialized" },
    options,
  );
  return { endpoint, headers: negotiated, nextId: 2 };
}

async function getConnection(
  key: string,
  origin: string,
  token: string,
  options: RequestOptions,
): Promise<Connection> {
  const { signal } = options;
  signal?.throwIfAborted();
  let opening = connections.get(key);
  if (!opening) {
    const controller = new AbortController();
    opening = {
      controller,
      promise: openConnection(origin, token, {
        ...options,
        signal: controller.signal,
      }),
      waiters: 0,
    };
    connections.set(key, opening);
  }
  if ("endpoint" in opening) return opening;

  // Each caller owns its wait. Only the last departing waiter can cancel
  // an unfinished handshake, even if the first caller started it.
  opening.waiters++;
  let interrupt: (() => void) | undefined;
  try {
    const aborted =
      signal &&
      new Promise<never>((_, reject) => {
        interrupt = () => reject(abortError());
        signal.addEventListener("abort", interrupt, { once: true });
        if (signal.aborted) interrupt();
      });
    const connection = await (aborted
      ? Promise.race([opening.promise, aborted])
      : opening.promise);
    opening.controller.signal.throwIfAborted();
    if (connections.get(key) === opening) {
      if (opening.retired) connections.delete(key);
      else connections.set(key, connection);
    }
    return connection;
  } finally {
    if (interrupt) signal?.removeEventListener("abort", interrupt);
    opening.waiters--;
    if (!opening.waiters && connections.get(key) === opening) {
      connections.delete(key);
      opening.controller.abort();
    }
  }
}

async function once(
  origin: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  options: RequestOptions,
  write: boolean,
): Promise<ToolResult> {
  const key = `${origin} ${token}`;
  const connection = await getConnection(key, origin, token, options);
  options.signal?.throwIfAborted();
  let result: Record<string, unknown>;
  try {
    ({ result } = await post(
      connection.endpoint,
      connection.headers,
      {
        id: connection.nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      },
      options,
    ));
    if (
      (result.isError !== undefined && typeof result.isError !== "boolean") ||
      (result.structuredContent !== undefined &&
        (!isRecord(result.structuredContent) ||
          Array.isArray(result.structuredContent))) ||
      (result.structuredContent === undefined && !Array.isArray(result.content))
    )
      throw new Error("Invalid MCP tool response");
  } catch (error) {
    // A late failure must not evict a newer session opened by another call.
    if (connections.get(key) === connection) connections.delete(key);
    throw error;
  }
  if (!result.isError && result.structuredContent !== undefined)
    return { data: result.structuredContent, requestId: null };

  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter(
      (c): c is { type: "text"; text: string } =>
        isRecord(c) && c.type === "text" && typeof c.text === "string",
    )
    .map((c) => c.text)
    .join("\n");
  if (result.isError) {
    const meta = isRecord(result._meta) ? result._meta : undefined;
    const code = meta?.[ERROR_CODE_META];
    const wait = meta?.[RETRY_AFTER_META];
    throw toolError(
      text,
      typeof code === "string" ? code : null,
      write,
      typeof wait === "number" && Number.isInteger(wait) && wait > 0
        ? Math.min(wait, 3600)
        : null,
    );
  }
  try {
    return { data: JSON.parse(text), requestId: null };
  } catch {
    return { data: { text }, requestId: null };
  }
}

function isUnauthorized(error: unknown) {
  return error instanceof HttpStatusError && error.status === 401;
}

/**
 * Call one MCP tool. `write` marks tools that change something, so a failure
 * whose outcome is unknown exits 8 (check before retrying) instead of 1.
 */
export function callTool(
  ...args: Parameters<typeof callToolNow>
): ReturnType<typeof callToolNow> {
  return waiting(() => callToolNow(...args));
}

/** A batch can wrap all its requests in a single progress indicator. */
export async function callToolNow(
  session: Session,
  origin: string,
  name: string,
  args: Record<string, unknown> = {},
  fetcher: typeof fetch = fetch,
  {
    write = false,
    ...request
  }: {
    write?: boolean;
    signal?: AbortSignal | undefined;
    timeoutMs?: number;
  } = {},
): Promise<ToolResult> {
  const options = { ...request, fetcher };
  const { signal } = options;
  let token: string | undefined;
  try {
    token = await session.accessToken({ signal });
    return await once(origin, token, name, args, options, write);
  } catch (error) {
    if (!token || signal?.aborted || !isUnauthorized(error))
      throw mapTransport(signal?.aborted ? abortError() : error, write);
  }
  try {
    return await once(
      origin,
      await session.accessToken({ forceRefresh: true, rejectedToken: token, signal }),
      name,
      args,
      options,
      write,
    );
  } catch (error) {
    if (isUnauthorized(error))
      throw new CliError(
        "AUTH_EXPIRED",
        "Your sign-in is no longer accepted.",
        {
          exit: EXIT.auth,
          next: "Run `crisper login`.",
        },
      );
    throw mapTransport(signal?.aborted ? abortError() : error, write);
  }
}

export function mapTransport(error: unknown, write = false): unknown {
  if (error instanceof CliError) return error;
  if (error instanceof Error && error.name === "AbortError")
    return new CliError("INTERRUPTED", "Interrupted.", {
      exit: EXIT.interrupted,
      // A change sent before Ctrl-C may still have been made.
      ...(write ? { next: CHECK_BEFORE_RETRY } : {}),
    });
  if (error instanceof HttpStatusError) {
    if (error.status === 429) return rateLimited(error.retryAfter ?? 60);
    // The route sends Retry-After 5 for a brief sign-in check outage and 60 for the kill switch.
    if (error.status === 503) {
      const wait = error.retryAfter ?? 60;
      return wait <= 10 ? transient(wait) : paused(wait);
    }
    if (error.status === 403)
      return new CliError("ACCESS_DENIED", "This login can't use that.", {
        exit: EXIT.denied,
      });
  }
  // A write that got no clear answer (dropped connection, timeout, 500,
  // garbled response) may have happened: never invite a blind retry. Statuses
  // above (429, 503, 403) are refused before the tool runs.
  if (write) return unconfirmed(null);
  if (error instanceof RpcError) {
    if (error.code === -32602)
      return new CliError(
        "INVALID_ARGUMENT",
        "Crisper rejected the tool arguments.",
        { exit: EXIT.usage },
      );
    return generic();
  }
  if (
    error instanceof NetworkError ||
    (error instanceof TypeError && /fetch/i.test(error.message))
  )
    return new CliError("NETWORK_ERROR", "Could not reach Crisper.", {
      exit: EXIT.failure,
      retryable: true,
      next: "Check your connection and try again.",
    });
  return error;
}
