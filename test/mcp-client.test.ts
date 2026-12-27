import { getEventListeners } from "node:events";
import type { UnderlyingSource } from "node:stream/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Session } from "../src/auth/session.js";
import { callTool, closeConnections } from "../src/mcp/client.js";
import { VERSION } from "../src/version.js";

const origin = "https://example.org";
const session = { accessToken: async () => "token" } as Session;
const success = (id: number) => ({
  jsonrpc: "2.0",
  id,
  result: { structuredContent: { ok: true }, content: [] },
});

type Request = { method: string; id: number; params?: unknown };

function server(
  reply: (
    rpc: Request,
    init: RequestInit,
  ) => Response | Promise<Response> | undefined,
): typeof fetch {
  return async (url, init) => {
    expect(String(url)).toBe(`${origin}/api/mcp`);
    expect(init?.method).toBe("POST");
    const rpc = JSON.parse(String(init?.body)) as Request;
    const response = reply(rpc, init!);
    if (response) return response;
    if (rpc.method === "initialize")
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
    if (rpc.method === "notifications/initialized")
      return new Response(null, { status: 202 });
    return Response.json(success(rpc.id));
  };
}

function call(
  fetcher: typeof fetch,
  options: Parameters<typeof callTool>[5] = {},
) {
  return callTool(
    session,
    origin,
    "list_sites",
    { orgId: "example" },
    fetcher,
    options,
  );
}

const events = (source: UnderlyingSource<Uint8Array>) =>
  new Response(new ReadableStream(source), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });

afterEach(async () => {
  vi.restoreAllMocks();
  await closeConnections();
});

describe("Streamable HTTP", () => {
  it("negotiates headers, ignores other batch messages and reuses the session with a fresh fetcher and signal", async () => {
    const controller = new AbortController();
    const ids: number[] = [];
    const fetcher = server((rpc, init) => {
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Bearer token");
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("accept")).toBe("application/json, text/event-stream");
      if (rpc.method === "initialize") {
        expect(rpc).toEqual({
          jsonrpc: "2.0",
          id: expect.any(Number),
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "crisperio-cli", version: VERSION },
          },
        });
        expect(headers.has("mcp-session-id")).toBe(false);
        ids.push(rpc.id);
        return Response.json(
          {
            jsonrpc: "2.0",
            id: rpc.id,
            result: { protocolVersion: "2025-06-18" },
          },
          { headers: { "mcp-session-id": "session" } },
        );
      }
      expect(headers.get("mcp-session-id")).toBe("session");
      expect(headers.get("mcp-protocol-version")).toBe("2025-06-18");
      if (rpc.method === "notifications/initialized") {
        expect(rpc).toEqual({ jsonrpc: "2.0", method: rpc.method });
        return;
      }
      expect(rpc.params).toEqual({
        name: "list_sites",
        arguments: { orgId: "example" },
      });
      ids.push(rpc.id);
      return Response.json([
        { jsonrpc: "2.0", method: "notifications/message" },
        { jsonrpc: "2.0", id: 9000, result: {} },
        success(rpc.id),
      ]);
    });
    expect((await call(fetcher, { signal: controller.signal })).data).toEqual({
      ok: true,
    });
    controller.abort();
    const next = server(({ method, id }, init) => {
      expect(method).toBe("tools/call");
      expect(new Headers(init.headers).get("mcp-session-id")).toBe("session");
      ids.push(id);
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            { type: "text", text: "one" },
            { type: "text", text: "two" },
          ],
        },
      });
    });
    expect(await call(next, { signal: new AbortController().signal })).toEqual({
      data: { text: "one\ntwo" },
      requestId: null,
    });
    expect(new Set(ids).size).toBe(3);
  });

  it("reads split UTF-8, comments, notifications and multiline SSE, then cancels the open stream", async () => {
    const cancel = vi.fn();
    const fetcher = server(({ method, id }, init) => {
      if (method !== "tools/call") return;
      expect(new Headers(init.headers).get("mcp-protocol-version")).toBe(
        "2025-06-18",
      );
      const bytes = new TextEncoder().encode(
        ': hello\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\n' +
          "data: not-json\r\r" +
          'data: {"jsonrpc":"2.0","id":999,"result":{}}\r\n\r\n' +
          `event: message\r\ndata: {"jsonrpc":"2.0","id":${id},\r\ndata: "result":{"content":[{"type":"text","text":"café"}]}}\r\n\r\n`,
      );
      return events({
        start(c) {
          for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
        },
        cancel,
      });
    });
    expect((await call(fetcher)).data).toEqual({ text: "café" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["eof", "error"])(
    "fails immediately on mid-event %s",
    async (drop) => {
      const fetcher = server(({ method }) => {
        if (method === "tools/call")
          return events({
            start(c) {
              c.enqueue(new TextEncoder().encode('data: {"jsonrpc":'));
              setTimeout(
                () =>
                  drop === "error" ? c.error(new Error("closed")) : c.close(),
                10,
              );
            },
          });
      });
      const started = performance.now();
      await expect(call(fetcher)).rejects.toMatchObject({
        code: "NETWORK_ERROR",
        retryable: true,
      });
      expect(performance.now() - started).toBeLessThan(100);
    },
  );

  it.each(["initialize", "notifications/initialized", "tools/call"])(
    "bounds a stalled %s and cleans up",
    async (step) => {
      const controller = new AbortController();
      let requestSignal: AbortSignal | null | undefined;
      const fetcher = server(({ method }, init) => {
        if (method === step) {
          requestSignal = init.signal;
          return new Promise<Response>(() => {});
        }
      });
      await expect(
        call(fetcher, { signal: controller.signal, timeoutMs: 10 }),
      ).rejects.toMatchObject({ code: "NETWORK_ERROR", retryable: true });
      expect(requestSignal?.aborted).toBe(true);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    },
  );

  it("bounds a stalled response body and never invites a blind write retry", async () => {
    const cancel = vi.fn();
    const fetcher = server(({ method }) =>
      method === "tools/call" ? events({ cancel }) : undefined,
    );
    await expect(
      call(fetcher, { write: true, timeoutMs: 10 }),
    ).rejects.toMatchObject({ code: "WRITE_UNCONFIRMED", retryable: false });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects unsupported protocol versions during initialize", async () => {
    const fetcher = server(({ method, id }) =>
      method === "initialize"
        ? Response.json({
            jsonrpc: "2.0",
            id,
            result: { protocolVersion: "1999-01-01" },
          })
        : undefined,
    );
    await expect(call(fetcher)).rejects.toThrow("Unsupported MCP protocol");
  });

  it("maps an in-flight user abort to INTERRUPTED", async () => {
    const controller = new AbortController();
    const fetcher = server(({ method }) => {
      if (method === "tools/call") {
        queueMicrotask(() => controller.abort());
        return new Promise<Response>(() => {});
      }
    });
    await expect(
      call(fetcher, { signal: controller.signal, write: true }),
    ).rejects.toMatchObject({
      code: "INTERRUPTED",
      exit: 130,
      next: expect.stringContaining("crisper sites status"),
    });
  });

  it("leaves no caller listeners or cancellation requests after 200 calls", async () => {
    const controller = new AbortController();
    const posts: string[] = [];
    const fetcher = server(({ method }) => {
      posts.push(method);
      return undefined;
    });
    for (let i = 0; i < 200; i++)
      await call(fetcher, { signal: controller.signal });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));
    expect(posts).toHaveLength(202);
    expect(posts).not.toContain("notifications/cancelled");
  });

  it("keeps concurrent Retry-After values separate and cancels rejected bodies", async () => {
    const now = Date.UTC(2026, 0, 1) + 900;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const cancel = vi.fn();
    const waits = [
      "7",
      new Date(now + 100).toUTCString(),
      "9999",
      new Date(now + 45_000).toUTCString(),
      "bad",
    ];
    const results = await Promise.allSettled(
      waits.map((wait) =>
        call(
          server(({ method }) => {
            if (method === "tools/call")
              return new Response(new ReadableStream({ cancel }), {
                status: 429,
                headers: { "Retry-After": wait },
              });
          }),
        ),
      ),
    );
    expect(
      results.map((r) => r.status === "rejected" && r.reason.retryAfterSeconds),
    ).toEqual([7, 1, 3600, 45, 60]);
    expect(cancel).toHaveBeenCalledTimes(waits.length);
  });

  it.each([false, true])(
    "refreshes once on 401 (second attempt rejected: %s)",
    async (rejectAgain) => {
      const accessToken = vi.fn(async (options?: { forceRefresh?: boolean }) =>
        options?.forceRefresh ? "new" : "old",
      );
      const fetcher = server(({ method }, init) => {
        if (
          method === "tools/call" &&
          (rejectAgain ||
            new Headers(init.headers).get("authorization") === "Bearer old")
        )
          return new Response(null, { status: 401 });
      });
      const result = callTool(
        { ...session, accessToken },
        origin,
        "list_sites",
        {},
        fetcher,
      );
      if (rejectAgain)
        await expect(result).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
      else await expect(result).resolves.toMatchObject({ data: { ok: true } });
      expect(accessToken.mock.calls).toEqual([[], [{ forceRefresh: true }]]);
    },
  );

  it.each([
    [403, "", "ACCESS_DENIED", null],
    [429, "81", "RATE_LIMITED", 81],
    [503, "5", "SERVER_ERROR", 5],
    [503, "60", "CAPABILITY_UNAVAILABLE", 60],
  ] as const)(
    "maps refused reads and writes for HTTP %i with wait %s",
    async (status, wait, code, retryAfterSeconds) => {
      const fetcher = server(({ method }) =>
        method === "tools/call"
          ? new Response(null, { status, headers: { "Retry-After": wait } })
          : undefined,
      );
      for (const write of [false, true])
        await expect(call(fetcher, { write })).rejects.toMatchObject({
          code,
          retryAfterSeconds,
        });
    },
  );

  it("never confirms malformed write results or responses to another request", async () => {
    for (const result of [
      {},
      { structuredContent: null },
      { isError: "false", content: [] },
    ]) {
      const fetcher = server(({ method, id }) =>
        method === "tools/call"
          ? Response.json({ jsonrpc: "2.0", id, result })
          : undefined,
      );
      await expect(call(fetcher, { write: true })).rejects.toMatchObject({
        code: "WRITE_UNCONFIRMED",
      });
    }
    const wrongId = server(({ method, id }) =>
      method === "tools/call" ? Response.json(success(id + 1)) : undefined,
    );
    await expect(call(wrongId, { write: true })).rejects.toMatchObject({
      code: "WRITE_UNCONFIRMED",
    });
  });

  it("does not print untrusted JSON-RPC errors or assume a write failed safely", async () => {
    const fetcher = server(({ method, id }) =>
      method === "tools/call"
        ? Response.json({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "private details",
              data: { stack: "private" },
            },
          })
        : undefined,
    );
    await expect(call(fetcher)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.not.stringContaining("private"),
    });
    await expect(call(fetcher, { write: true })).rejects.toMatchObject({
      code: "WRITE_UNCONFIRMED",
    });
  });
});
