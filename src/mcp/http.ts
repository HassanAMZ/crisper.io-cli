import { isRecord } from "../record.js";

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter: number | null,
  ) {
    super(`MCP HTTP ${status}`);
  }
}

function retryAfter(header: string | null): number | null {
  if (!header) return null;
  // Date.parse also accepts numbers and fractional seconds as calendar dates.
  const seconds = /^\d+$/.test(header)
    ? Number(header)
    : /^[a-z]{3,9}[, ]/i.test(header)
      ? Math.ceil((Date.parse(header) - Date.now()) / 1000)
      : NaN;
  return seconds > 0 ? Math.min(seconds, 3600) : null;
}

export class NetworkError extends Error {}
export class RpcError extends Error {
  constructor(readonly code: number) {
    // A server's message and data can contain stack traces or credentials.
    super(`MCP request failed (${code})`);
  }
}

type Result = Record<string, unknown>;

function matchingResult(body: unknown, id: number): Result | undefined {
  for (const message of Array.isArray(body) ? body : [body]) {
    if (!isRecord(message) || message.id !== id || "method" in message)
      continue;
    if (message.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC version");
    if (isRecord(message.error) && typeof message.error.code === "number")
      throw new RpcError(message.error.code);
    if (
      "error" in message ||
      !isRecord(message.result) ||
      Array.isArray(message.result)
    )
      throw new Error("Invalid JSON-RPC result");
    return message.result;
  }
}

function parseEvent(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

async function readEvents(
  response: Response,
  id: number,
  signal: AbortSignal,
): Promise<Result> {
  const reader = response.body?.getReader();
  if (!reader) throw new NetworkError();
  let closed = false;
  const markClosed = () => {
    closed = true;
  };
  void reader.closed.then(markClosed, markClosed);
  const cancel = () => {
    if (!closed) void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  const endings = /\r\n|[\r\n]/g;
  const fragments: string[] = [];
  let skipLF = false;
  let data: string[] = [];
  let event = "";
  const handleLine = (line: string): Result | undefined => {
    if (!line) {
      if (data.length && (!event || event === "message")) {
        const payload = data.join("\n");
        if (payload.trim()) {
          const parsed = parseEvent(payload);
          if (parsed !== undefined) {
            const result = matchingResult(parsed, id);
            if (result) return result;
          }
        }
      }
      data = [];
      event = "";
    } else if (line === "data" || line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    }
    return undefined;
  };
  try {
    while (true) {
      const { value, done } = await reader.read().catch(() => {
        throw new NetworkError();
      });
      if (done) throw new NetworkError();
      const chunk = decoder.decode(value, { stream: true });
      if (!chunk) continue;
      // A CR ends the line immediately, even at EOF or on an open stream.
      // Only a following LF belongs to that same line ending.
      let start = skipLF && chunk[0] === "\n" ? 1 : 0;
      skipLF = chunk.endsWith("\r");
      endings.lastIndex = start;
      for (let match; (match = endings.exec(chunk));) {
        fragments.push(chunk.slice(start, match.index));
        const result = handleLine(fragments.join(""));
        if (result) {
          // Drain one already queued chunk (e.g. the LF after a split CR).
          // Give reader.closed one microtask to report EOF, never wait for I/O.
          if (!closed) {
            void reader.read().catch(() => {});
            await Promise.resolve();
          }
          return result;
        }
        fragments.length = 0;
        start = endings.lastIndex;
      }
      // Never rescan or concatenate the prefix of a long, fragmented data line.
      if (start < chunk.length) fragments.push(chunk.slice(start));
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

export type RequestOptions = {
  fetcher: typeof fetch;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
};

type Message = { method: string; id?: number; params?: Result };

async function send(
  endpoint: string,
  headers: Record<string, string>,
  message: Message,
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  const response = await fetcher(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    signal,
  });
  const { id } = message;
  if (!response.ok || id === undefined || signal.aborted) {
    await response.body?.cancel().catch(() => {});
    if (!response.ok)
      throw new HttpStatusError(
        response.status,
        retryAfter(response.headers.get("retry-after")),
      );
    return { result: {} as Result, headers: response.headers };
  }
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  let result: Result | undefined;
  if (type === "text/event-stream")
    result = await readEvents(response, id, signal);
  else if (type === "application/json") {
    const body: unknown = await response.json().catch((error) => {
      if (error instanceof SyntaxError)
        throw new Error("Invalid JSON response");
      throw new NetworkError();
    });
    result = matchingResult(body, id);
  } else {
    await response.body?.cancel().catch(() => {});
    throw new Error("Unexpected MCP content type");
  }
  if (!result) throw new Error("Missing JSON-RPC response");
  return { result, headers: response.headers };
}

/** Bound the entire POST, including the response body and the initialized notification. */
export async function post(
  endpoint: string,
  headers: Record<string, string>,
  message: Message,
  { fetcher, signal, timeoutMs }: RequestOptions,
) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  signal?.addEventListener("abort", interrupt, { once: true });
  const timer = setTimeout(
    () => controller.abort(new NetworkError()),
    timeoutMs ?? (message.method === "tools/call" ? 60_000 : 45_000),
  );
  try {
    // An injected fetcher or stream might not honor the signal itself.
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.onabort = () => reject(controller.signal.reason);
    });
    const sending = send(endpoint, headers, message, fetcher, controller.signal);
    sending.catch(() => {});
    return await Promise.race([sending, aborted]);
  } finally {
    clearTimeout(timer);
    controller.signal.onabort = null;
    signal?.removeEventListener("abort", interrupt);
  }
}
