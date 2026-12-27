import type { Session } from "../auth/session.js";
import { CliError, EXIT } from "../errors.js";
import { callTool } from "../mcp/client.js";
import { safeScript, safeText } from "../output.js";
import { record } from "../record.js";
import type { CommandContext } from "./context.js";

/** The command's own tool for each docs command (see tool-map.ts). */
export const DOCS_TOOLS = {
  search: "search_docs",
  read: "read_doc",
  guide: "get_event_guide",
} as const;

async function call(
  ctx: CommandContext,
  session: Session,
  tool: string,
  input: Record<string, unknown>,
) {
  const { data } = await callTool(
    session,
    ctx.config.origin,
    tool,
    input,
    ctx.fetcher,
    { signal: ctx.signal },
  );
  return record(data);
}

/** `crisper docs search <words...>`: Crisper's public guides, best page first. */
export async function docsSearch(
  ctx: CommandContext,
  session: Session,
  words: string[],
  flags: { limit?: string },
) {
  const query = words.join(" ").trim();
  if (!query)
    throw new CliError("INVALID_ARGUMENT", "Say what to look for.", {
      exit: EXIT.usage,
      next: "Example: crisper docs search does it work with Shopify",
    });
  const limit = flags.limit === undefined ? 5 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10)
    throw new CliError("INVALID_ARGUMENT", "--limit must be 1 to 10.", {
      exit: EXIT.usage,
    });
  const data = await call(ctx, session, DOCS_TOOLS.search, { query, limit });
  return {
    data,
    human: () => {
      const results = Array.isArray(data.results)
        ? data.results.map(record)
        : [];
      if (!results.length) return "No Crisper guide matches. Try other words.";
      return results
        .map((r) =>
          [
            `${safeText(r.title)}${r.section ? ` · ${safeText(r.section)}` : ""}`,
            safeText(r.url),
            "",
            safeScript(String(r.excerpt ?? "")),
          ].join("\n"),
        )
        .concat("Read a whole guide: crisper docs read <url>")
        .join("\n\n");
    },
  };
}

/** `crisper docs read <url>`: one guide in full, as Markdown. */
export async function docsRead(
  ctx: CommandContext,
  session: Session,
  url: string,
) {
  const data = await call(ctx, session, DOCS_TOOLS.read, { url });
  if (data.found !== true)
    throw new CliError(
      "INVALID_ARGUMENT",
      safeText(data.note ?? "No guide at that address."),
      {
        exit: EXIT.usage,
        next: "Find one with `crisper docs search <words>`.",
      },
    );
  return {
    data,
    human: () =>
      [
        safeScript(String(data.markdown ?? "")),
        data.truncated
          ? `\n(Cut short. The full guide: ${safeText(data.url)})`
          : "",
      ].join(""),
  };
}

/** `crisper events guide [action...]`: the event to push for an action, with its code. */
export async function eventsGuide(
  ctx: CommandContext,
  session: Session,
  words: string[],
  flags: { full?: boolean },
) {
  const action = words.join(" ").trim();
  const data = await call(
    ctx,
    session,
    DOCS_TOOLS.guide,
    action ? { action } : {},
  );
  return {
    data,
    human: () => {
      const match = data.match ? record(data.match) : null;
      const lines: string[] = [];
      if (match) {
        lines.push(
          `Push ${safeText(match.event)} (Meta ${safeText(match.metaEvent)}):`,
          "",
          safeScript(String(match.code ?? "")),
          "",
        );
      } else if (data.status === "all" || data.status === "no_match") {
        const events = Array.isArray(data.events) ? data.events : [];
        lines.push("Events Crisper forwards:");
        for (const event of events) {
          const e = record(event);
          lines.push(`  ${safeText(e.event)}  →  Meta ${safeText(e.metaEvent)}`);
        }
        lines.push("");
      }
      lines.push(safeText(data.note));
      if (flags.full) lines.push("", safeScript(String(data.guide ?? "")));
      else
        lines.push(
          "",
          "The full rules for your coding agent: crisper events guide --full",
          safeText(data.guideUrl),
        );
      return lines.join("\n");
    },
  };
}
