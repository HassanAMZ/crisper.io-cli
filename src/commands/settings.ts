import type { Session } from "../auth/session.js";
import { CliError, EXIT } from "../errors.js";
import { callTool } from "../mcp/client.js";
import { safeText, table } from "../output.js";
import { confirm } from "../prompt.js";
import { record } from "../record.js";
import { type CommandContext, sessionOf } from "./context.js";
import { type TargetFlags, assertFastDefaultOrg, resolveSite } from "./target.js";

type ResendFlags = TargetFlags &
  ApprovalFlags & {
    log?: string;
    logs?: string;
    at?: string;
    integration?: string;
    outgoing?: string;
    collection?: string;
  };

/** Thin MCP client: all eligibility, state and payload handling stays on the server. */
export async function settingsCommand(
  ctx: CommandContext,
  session: Session,
  flags: TargetFlags & ApprovalFlags,
  tool: string,
) {
  const write = tool.startsWith("update_");
  const input: Record<string, unknown> = {};
  approvalFlagsOrThrow(flags);
  if (flags.confirmation) input.confirmation = flags.confirmation;
  if (write && flags.inputStdin)
    Object.assign(input, parseChange(await ctx.prompter.stdin(ctx.signal), tool));
  const fastDefault = tool === "get_site_settings" || tool === "get_alert_settings";
  const resolved = await resolveSite(ctx, session, flags, {
    fastDefault,
    fresh: !fastDefault,
  });
  const { site } = resolved;
  input.websiteId = site.websiteId;
  if (write && !flags.inputStdin) {
    const raw = await ctx.prompter.secret("Change JSON (hidden; see --help): ");
    Object.assign(input, parseChange(raw, tool));
  }
  const result = await callWithApproval(ctx, session, tool, input, flags, write);
  assertFastDefaultOrg(resolved, result.data);
  return result;
}

function parseChange(raw: string, tool: string) {
  try {
    if (raw.length > 12000) throw new Error();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error();
    const obj = record(parsed);
    const allowed =
      tool === "update_site_settings"
        ? ["settings", "storefrontPassword"]
        : ["alerts"];
    if (Object.keys(obj).some((key) => !allowed.includes(key)))
      throw new Error();
    return obj;
  } catch {
    throw new CliError(
      "INVALID_ARGUMENT",
      "Provide the documented change JSON object. Input is never echoed.",
      { exit: EXIT.usage },
    );
  }
}

export async function resendCommand(
  ctx: CommandContext,
  flags: ResendFlags,
  operation: "resend-options" | "resend",
) {
  const write = operation === "resend";
  const { logs } = flags;
  const batch = logs !== undefined;
  if (batch ? !write || flags.log !== undefined : !flags.log)
    throw new CliError(
      "INVALID_ARGUMENT",
      write ? "Use exactly one of --log or --logs." : "Use --log.",
      { exit: EXIT.usage },
    );
  if (write && !flags.integration?.trim())
    throw new CliError("INVALID_ARGUMENT", "Use --integration.", {
      exit: EXIT.usage,
    });
  approvalFlagsOrThrow(flags);
  const input: Record<string, unknown> = {};
  if (flags.integration) input.integrationId = flags.integration;
  if (flags.collection) input.eventCollection = flags.collection;
  if (flags.confirmation) input.confirmation = flags.confirmation;
  if (batch) {
    if (flags.confirmation !== undefined && !flags.confirmation.trim())
      throw new CliError(
        "INVALID_ARGUMENT",
        "Use a non-empty --confirmation.",
        {
          exit: EXIT.usage,
        },
      );
    if (flags.at !== undefined || flags.outgoing !== undefined)
      throw new CliError(
        "INVALID_ARGUMENT",
        "Do not combine --logs with --at or --outgoing.",
        { exit: EXIT.usage },
      );
    const ids = logs.split(",").map((id) => id.trim());
    if (ids.length > 10 || ids.some((id) => !id || id.length > 256))
      throw new CliError(
        "INVALID_ARGUMENT",
        "Use --logs with 1 to 10 comma-separated IDs of up to 256 characters each.",
        { exit: EXIT.usage },
      );
    input.logIds = [...new Set(ids)];
  } else {
    input.logId = flags.log;
    if (flags.at) {
      const seconds = Date.parse(flags.at) / 1000;
      if (!Number.isFinite(seconds))
        throw new CliError(
          "INVALID_ARGUMENT",
          "Use the log's ISO time with --at.",
          { exit: EXIT.usage },
        );
      input.logDateUnix = seconds;
    }
    if (flags.outgoing) input.outgoingLogId = flags.outgoing;
  }
  const session = await sessionOf(ctx);
  // Writes and resend options (which omit orgId) need a fresh site lookup.
  const { site } = await resolveSite(ctx, session, flags, { fresh: true });
  input.websiteId = site.websiteId;
  if (batch)
    return callWithApproval(
      ctx,
      session,
      "resend_events_batch",
      input,
      flags,
      true,
    );
  const tool = write ? "resend_event" : "get_resend_options";
  return callWithApproval(ctx, session, tool, input, flags, write);
}

type ApprovalFlags = {
  yes?: boolean;
  preview?: boolean;
  confirmation?: string;
  inputStdin?: boolean;
};

export function approvalFlagsOrThrow(flags: ApprovalFlags) {
  if (flags.confirmation && (flags.preview || !flags.yes))
    throw new CliError(
      "INVALID_ARGUMENT",
      "Use --confirmation with --yes and identical input; do not combine it with --preview.",
      { exit: EXIT.usage },
    );
}

/**
 * Calls a tool; a write's preview is shown and approved (or returned with
 * --preview) before the same input is sent again with its confirmation.
 */
export async function callWithApproval(
  ctx: CommandContext,
  session: Session,
  tool: string,
  input: Record<string, unknown>,
  flags: ApprovalFlags,
  write: boolean,
) {
  let { data } = await callTool(
    session,
    ctx.config.origin,
    tool,
    input,
    ctx.fetcher,
    { write, signal: ctx.signal },
  );
  let d = record(data);
  const batch = tool === "resend_events_batch";
  if (write && d.status === "confirmation_required") {
    if (batch && flags.confirmation) return batchOutcome(d);
    if (
      flags.confirmation ||
      typeof d.confirmation !== "string" ||
      (batch && !d.confirmation.trim())
    )
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The server did not return a confirmation.",
        { exit: EXIT.unavailable },
      );
    const changes =
      batch && d.changes == null
        ? batchImpact(d, input)
        : [safeText(JSON.stringify(d.changes)), safeText(d.note)];
    ctx.writer.err(changes.join("\n"));
    // A returned command must approve this exact nonce, never a fresh preview.
    const argv = (ctx.argv ?? []).filter(
      (arg) => arg !== "--yes" && arg !== "--preview",
    );
    const end = argv.indexOf("--");
    argv.splice(
      end === -1 ? argv.length : end,
      0,
      "--confirmation",
      d.confirmation,
    );
    try {
      await confirm(
        ctx.prompter,
        !flags.preview &&
          ctx.interactive &&
          !ctx.mode.json &&
          !flags.inputStdin,
        false,
        "Apply this change?",
        { changes, argv },
        ctx.signal,
      );
    } catch (error) {
      if (error instanceof CliError && error.code === "CONFIRMATION_REQUIRED") {
        error.data = {
          ...d,
          ...record(error.data),
          changes: batch ? (d.changes ?? changes) : d.changes,
        };
        if (flags.preview)
          return {
            data: error.data,
            human: () =>
              batch
                ? `After approval: ${safeText(record(error.data).confirmCommand)}`
                : safeText(JSON.stringify(error.data, null, 2)),
          };
      }
      throw error;
    }
    ({ data } = await callTool(
      session,
      ctx.config.origin,
      tool,
      { ...input, confirmation: d.confirmation },
      ctx.fetcher,
      { write: true, signal: ctx.signal },
    ));
    d = record(data);
  }
  if (batch) return batchOutcome(d);
  if (
    write &&
    ![
      "updated",
      "accepted_or_already_observed",
      "rejected",
      "unknown",
    ].includes(String(d.status))
  )
    throw new CliError(
      "WRITE_UNCONFIRMED",
      "The server did not confirm the outcome. Inspect current settings or Logs before retrying.",
      { exit: EXIT.unconfirmed },
    );
  if (d.status === "unknown")
    throw Object.assign(
      new CliError(
        "WRITE_UNCONFIRMED",
        "Re-send outcome is unknown. Inspect Logs before retrying; do not blindly repeat it.",
        { exit: EXIT.unconfirmed },
      ),
      { data },
    );
  if (d.status === "rejected")
    throw Object.assign(
      new CliError(
        "NOT_OBSERVED",
        "The platform rejected the re-send. Inspect Logs before retrying.",
        { exit: EXIT.customerAction },
      ),
      { data },
    );
  return { data, human: () => safeText(JSON.stringify(data, null, 2)) };
}

function batchImpact(
  d: Record<string, unknown>,
  input: Record<string, unknown>,
) {
  const count =
    d.logCount ?? (Array.isArray(input.logIds) ? input.logIds.length : 0);
  const target = d.integrationName ?? input.integrationId;
  return [
    `Re-send ${safeText(count)} logged events to ${safeText(d.platform ?? "integration")} (${safeText(target)})`,
    safeText(d.instructions),
    safeText(d.note),
  ].filter(Boolean);
}

function batchOutcome(data: Record<string, unknown>) {
  const { status, total, sent, alreadySent, failed, results, note } = data;
  const rows = Array.isArray(results) ? results.map(record) : [];
  if (
    status !== "completed" ||
    !Array.isArray(results) ||
    total !== rows.length ||
    sent !== rows.filter((r) => r.status === "sent").length ||
    alreadySent !== rows.filter((r) => r.status === "already_sent").length ||
    failed !== rows.filter((r) => r.status === "failed").length ||
    total !== sent + alreadySent + failed
  )
    throw Object.assign(
      new CliError(
        "WRITE_UNCONFIRMED",
        "The server did not confirm the batch outcome. Inspect Logs before retrying.",
        { exit: EXIT.unconfirmed },
      ),
      { data },
    );
  if (total > 0 && sent === 0 && alreadySent === 0 && failed > 0) {
    const unknown = rows.some((row) =>
      /unknown|could not be confirmed/i.test(safeText(row.message)),
    );
    throw Object.assign(
      new CliError(
        unknown ? "WRITE_UNCONFIRMED" : "NOT_OBSERVED",
        unknown
          ? "At least one re-send outcome is unknown. Inspect Logs before retrying."
          : "All re-sends failed. Inspect Logs before retrying.",
        { exit: unknown ? EXIT.unconfirmed : EXIT.customerAction },
      ),
      { data },
    );
  }
  return {
    data,
    human: () =>
      [
        `Sent: ${sent}, already sent: ${alreadySent}, failed: ${failed}`,
        table([
          ["LOG ID", "STATUS", "MESSAGE"],
          ...rows.map((row) =>
            [row.logId, row.status, row.message].map(safeText),
          ),
        ]),
        safeText(note),
      ]
        .filter(Boolean)
        .join("\n"),
  };
}
