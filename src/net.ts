import { networkInterfaces } from "node:os";

import { abortableSleep } from "./auth/device.js";

/**
 * Errors raised before a request leaves this computer (no connection was
 * made), so retrying can't repeat a change. A reset or timeout after
 * connecting is not here: the server may have acted on it.
 */
const DNS_FAILURES = new Set(["ENOTFOUND", "EAI_AGAIN"]);

const CONNECT_FAILURES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ETIMEDOUT",
  "ENETDOWN",
  "EHOSTDOWN",
]);

const STRICT_CONNECT_SYSCALL = new Set([
  "ETIMEDOUT",
  "ENETDOWN",
  "EHOSTDOWN",
]);

function failedToConnect(cause: unknown): boolean {
  // Dual-stack connection attempts can fail differently on IPv4 and IPv6.
  if (cause instanceof AggregateError)
    return cause.errors.length > 0 && cause.errors.every(failedToConnect);
  const error = cause as NodeJS.ErrnoException | null;
  if (!error?.code) return false;
  // Post-connect read/write socket errors must never be retried.
  if (DNS_FAILURES.has(error.code))
    return error.syscall === undefined || error.syscall === "getaddrinfo";
  if (!CONNECT_FAILURES.has(error.code)) return false;
  if (STRICT_CONNECT_SYSCALL.has(error.code))
    return error.syscall === "connect";
  return error.syscall === undefined || error.syscall === "connect";
}

export function isConnectFailure(error: unknown): boolean {
  return error instanceof TypeError && failedToConnect(error.cause);
}

/**
 * Whether any network beyond this computer is up. Loopback and link-local
 * addresses (a Mac keeps fe80:: ones with Wi-Fi off) reach nothing. If the
 * list can't be read, assume there is one, so retries still happen.
 */
export function hasNetworkInterface(
  interfaces?: ReturnType<typeof networkInterfaces>,
): boolean {
  try {
    return Object.values(interfaces ?? networkInterfaces()).some((entries) =>
      entries?.some(
        ({ address, internal }) =>
          !internal && !/^(169\.254\.|fe80:)/i.test(address),
      ),
    );
  } catch {
    return true;
  }
}

/** Waits before the second and third tries. */
export const CONNECT_RETRY_DELAYS_MS = [1_000, 3_000];

/**
 * The same waits when this computer itself refused the connection: nothing is
 * listening on that port, and no network is involved that might recover.
 */
export const LOOPBACK_REFUSED_DELAYS_MS = [50, 150];

/** As `URL.hostname` spells them: lower case, IPv6 in brackets. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopback(input: Parameters<typeof fetch>[0]): boolean {
  try {
    const url = input instanceof Request ? input.url : String(input);
    return LOOPBACK_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * `localhost` is tried on ::1 and 127.0.0.1; when both fail, the cause is an
 * AggregateError that carries only the first one's code, so check every one.
 */
function isRefused(error: unknown): boolean {
  const cause = (
    error as { cause?: { code?: unknown; errors?: unknown } } | null
  )?.cause;
  if (cause?.code !== "ECONNREFUSED") return false;
  return (
    !Array.isArray(cause.errors) ||
    cause.errors.every(
      (e: { code?: unknown } | null) => e?.code === "ECONNREFUSED",
    )
  );
}

/**
 * Some networks drop the first connection to a host now and then. Try up to
 * three times when no connection was made; anything else is returned as is.
 * With no network up at all, waiting won't help: fail at once.
 */
export function retryingFetch(
  fetcher: typeof fetch,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = abortableSleep,
  isOnline: () => boolean = hasNetworkInterface,
): typeof fetch {
  return async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetcher(input, init);
      } catch (error) {
        const loopback = isLoopback(input);
        const delays =
          isRefused(error) && loopback
            ? LOOPBACK_REFUSED_DELAYS_MS
            : CONNECT_RETRY_DELAYS_MS;
        const delay = delays[attempt];
        if (
          delay === undefined ||
          !isConnectFailure(error) ||
          init?.signal?.aborted ||
          (!loopback && !isOnline())
        )
          throw error;
        await sleep(delay, init?.signal ?? undefined);
      }
    }
  };
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** Quick answers show nothing; slower ones show the spinner. */
export const SPINNER_DELAY_MS = 300;

type Stream = { write(text: string): unknown };
export type Progress = <T>(
  work: () => Promise<T>,
  label?: string,
  done?: string,
) => Promise<T>;

/** No indicator: --json, scripts, tests. */
export const quiet: Progress = (work) => work();

let current: Progress = quiet;

/** How this run shows that it's waiting: a spinner for a person, nothing otherwise. */
export function setProgress(p: Progress) {
  current = p;
}

/** Run `work` behind this run's indicator. */
export const waiting: Progress = (work, label, done) =>
  current(work, label, done);

/**
 * Shows "Waiting for Crisper… 1234 ms" on stderr while `work` runs, so a slow
 * network doesn't look like a frozen terminal, then leaves one line behind
 * with the time it took ("✔ Crisper answered in 1234 ms"). Only for a person
 * at a terminal: the caller passes `quiet` with --json or when stderr isn't
 * a terminal.
 */
export function spinner(
  stream: Stream = process.stderr,
  defaultLabel = "Waiting for Crisper…",
  defaultDone = "Crisper answered",
): Progress {
  return async (work, label = defaultLabel, done = defaultDone) => {
    let frame = 0;
    let ticker: NodeJS.Timeout | undefined;
    const started = Date.now();
    // The running time, so a slow network is visible as a number, not a hunch.
    const draw = () =>
      stream.write(
        `\r${FRAMES[frame++ % FRAMES.length]} ${label} ${Date.now() - started} ms\u001b[K`,
      );
    const delay = setTimeout(() => {
      draw();
      ticker = setInterval(draw, 80);
      ticker.unref?.();
    }, SPINNER_DELAY_MS);
    delay.unref?.();
    const stop = (line: string) => {
      clearTimeout(delay);
      clearInterval(ticker);
      stream.write(`\r\u001b[2K${line} ${Date.now() - started} ms\n`);
    };
    try {
      const result = await work();
      stop(`✔ ${done} in`);
      return result;
    } catch (error) {
      stop("✗ Stopped after");
      throw error;
    }
  };
}

/** What a request was for, without anything secret: the MCP method and tool name only. */
function purpose(init?: RequestInit): string {
  if (typeof init?.body !== "string") return "";
  try {
    const rpc = JSON.parse(init.body) as {
      method?: unknown;
      params?: { name?: unknown };
    };
    const name = typeof rpc.params?.name === "string" ? rpc.params.name : "";
    return typeof rpc.method === "string"
      ? ` ${rpc.method}${name ? ` ${name}` : ""}`.replace(/[^\w ./-]/g, "")
      : "";
  } catch {
    return "";
  }
}

/**
 * `--timing`: one stderr line per request with its time in milliseconds,
 * until the answer started arriving (or the failure). Only the host and path
 * are shown; query strings and bodies may hold codes or tokens.
 */
export function timedFetch(
  fetcher: typeof fetch,
  stream: Stream & { isTTY?: boolean } = process.stderr,
  clock: () => number = () => performance.now(),
): typeof fetch {
  const line = (text: string) =>
    stream.write(`${stream.isTTY ? "\r\u001b[2K" : ""}[timing] ${text}\n`);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const what = `${init?.method ?? "GET"} ${url.host}${url.pathname}${purpose(init)}`;
    const started = clock();
    const ms = () => Math.round(clock() - started);
    try {
      const res = await fetcher(input, init);
      line(`${what} → ${res.status} in ${ms()} ms`);
      return res;
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } } | null)?.cause
        ?.code;
      line(
        `${what} → failed after ${ms()} ms${typeof code === "string" ? ` (${code})` : ""}`,
      );
      throw error;
    }
  };
}
