import { type Session } from "../auth/session.js";
import { CliError, EXIT, sanitize } from "../errors.js";
import { callTool, callToolNow } from "../mcp/client.js";
import { waiting } from "../net.js";
import { safeText, shellArg, table } from "../output.js";
import { confirm } from "../prompt.js";
import { record } from "../record.js";
import { type CommandContext } from "./context.js";
import { SITE_TYPES } from "./options.js";
import { canChoose } from "./orgs.js";
import { humanStatus } from "./setup.js";
import {
  type Site,
  type TargetFlags,
  assertFastDefaultOrg,
  chooseSite,
  listSites,
  normalizeDomain,
  resolveOrg,
  resolveSite,
} from "./target.js";

export { SITE_TYPES };

const str = (v: unknown) => (typeof v === "string" ? v : null);

export async function sitesList(
  ctx: CommandContext,
  session: Session,
  flags: TargetFlags,
) {
  const orgId = await resolveOrg(ctx, session, flags.org);
  const result = await listSites(ctx, session, orgId, { fresh: true });
  const current = session.profile.defaultSiteId ?? null;
  const domain = result.sites.find((s) => s.websiteId === current)?.domain;
  if (domain && domain !== session.profile.defaultSiteDomain)
    await session.updateProfile({ defaultSiteDomain: domain }).catch(() => {});
  return {
    data: { ...result, defaultSiteId: current },
    context: { orgId },
    human: () => {
      if (result.sites.length === 0)
        return "No websites yet. Add one: crisper sites add <domain> --type <platform>";
      const lines = [
        table([
          ["", "SITE ID", "DOMAIN", "PLATFORM"],
          ...result.sites.map((s) => [
            s.websiteId === current ? "*" : "",
            s.websiteId,
            s.domain,
            s.siteType,
          ]),
        ]),
      ];
      if (result.truncated)
        lines.push(
          "",
          `Only the first ${result.sites.length} websites are listed; see the dashboard for the rest.`,
        );
      return lines.join("\n");
    },
  };
}

/** `sites use` without a website only works where the list can be shown. */
export function requireSiteUnlessChoosing(
  ctx: CommandContext,
  site: string | undefined,
) {
  if (!site && !canChoose(ctx))
    throw new CliError("INVALID_ARGUMENT", "Name the website to use.", {
      exit: EXIT.usage,
      next: "Run `crisper sites use <domain>`; `crisper sites list` shows them.",
    });
}

export async function sitesUse(
  ctx: CommandContext,
  session: Session,
  flags: TargetFlags & { site?: string },
) {
  requireSiteUnlessChoosing(ctx, flags.site);
  let orgId: string;
  let site: Site;
  if (flags.site) {
    ({ orgId, site } = await resolveSite(ctx, session, flags, { fresh: true }));
  } else {
    orgId = await resolveOrg(ctx, session, flags.org);
    const { sites } = await listSites(ctx, session, orgId, { fresh: true });
    if (sites.length === 0)
      throw new CliError(
        "CUSTOMER_ACTION_REQUIRED",
        "This organization has no websites yet.",
        {
          exit: EXIT.customerAction,
          next: "Add one: crisper sites add <domain> --type <platform>",
        },
      );
    const chosen = await chooseSite(
      ctx,
      sites,
      session.profile.defaultSiteId ?? null,
    );
    const selected = sites.find((s) => s.websiteId === chosen);
    if (!selected)
      throw new CliError("INTERRUPTED", "Nothing was changed.", {
        exit: EXIT.interrupted,
      });
    site = selected;
    ctx.resolved.siteId = site.websiteId;
  }
  await session.updateProfile({
    defaultOrgId: orgId,
    // --org may name another organization; its name isn't known here.
    ...(orgId !== session.profile.defaultOrgId ? { defaultOrgName: null } : {}),
    defaultSiteId: site.websiteId,
    defaultSiteDomain: site.domain,
  });
  return {
    data: {
      defaultOrgId: orgId,
      defaultSiteId: site.websiteId,
      domain: site.domain,
    },
    context: { orgId, siteId: site.websiteId },
    human: () => `Using ${safeText(site.domain)} for later commands.`,
  };
}

type Setup = {
  billing: boolean;
  domainVerified: boolean;
  scriptsGenerated: boolean;
  integrationAttached: boolean;
};

/** The one next step, in the product's order: billing, DNS, script, integrations. */
export function nextStep(setup: Setup, domain: string, orgId?: string) {
  // Name the org too, so the command works whatever org is saved as default.
  const site = `${orgId ? `--org ${shellArg(orgId)} ` : ""}--site ${shellArg(domain)}`;
  if (!setup.billing)
    return {
      step: "billing",
      command: `crisper billing link ${site}`,
      text: "Start billing for this website.",
    };
  if (!setup.domainVerified)
    return {
      step: "dns",
      command: `crisper dns records ${site}`,
      text: "Add the DNS records for the tracking domain, then run `crisper dns check`.",
    };
  if (!setup.scriptsGenerated)
    return {
      step: "install",
      command: `crisper install snippet ${site}`,
      text: "Add the tracking script to the website.",
    };
  if (!setup.integrationAttached)
    return {
      step: "integrations",
      command: `crisper integrations connect ${site} --platform meta --pixel <id>`,
      text: "Connect Meta or TikTok.",
    };
  return {
    step: "verify",
    command: `crisper events verify ${site} --type purchase`,
    text: "Send a test purchase or lead and check that Crisper received it.",
  };
}

export async function sitesStatus(
  ctx: CommandContext,
  session: Session,
  flags: TargetFlags,
) {
  const resolved = await resolveSite(ctx, session, flags, {
    fastDefault: true,
  });
  const { orgId, site } = resolved;
  const { data } = await callTool(
    session,
    ctx.config.origin,
    "get_site_setup",
    { websiteId: site.websiteId },
    ctx.fetcher,
    { signal: ctx.signal },
  );
  assertFastDefaultOrg(resolved, data);
  const d = record(data);
  const s = record(d.setup);
  const setup: Setup = {
    billing: s.billing === true,
    domainVerified: s.domainVerified === true,
    scriptsGenerated: s.scriptsGenerated === true,
    integrationAttached: s.integrationAttached === true,
  };
  const next = nextStep(setup, site.domain, orgId);
  // Older servers send no billingDisplayStatus; fall back to the raw status.
  const billingLabel =
    humanStatus(d.billingDisplayStatus) ?? humanStatus(d.billingStatus);
  return {
    data: {
      websiteId: site.websiteId,
      orgId,
      domain: site.domain,
      setup,
      billingStatus: str(d.billingStatus),
      billingDisplayStatus: str(d.billingDisplayStatus),
      next,
      note: str(d.note),
    },
    context: { orgId, siteId: site.websiteId },
    human: () => {
      const mark = (ok: boolean) => (ok ? "done" : "to do");
      return [
        `${safeText(site.domain)}`,
        table([
          ["STEP", "STATE"],
          [
            "Billing",
            `${mark(setup.billing)}${billingLabel ? ` (${safeText(billingLabel)})` : ""}`,
          ],
          ["DNS records", mark(setup.domainVerified)],
          [
            "Tracking script",
            setup.scriptsGenerated
              ? "generated (not proof it's installed)"
              : "to do",
          ],
          ["Meta / TikTok", setup.integrationAttached ? "connected" : "to do"],
        ]),
        "",
        `Next: ${next.text}`,
        `  ${next.command}`,
      ].join("\n");
    },
  };
}

export async function sitesHealth(
  ctx: CommandContext,
  session: Session,
  flags: TargetFlags,
) {
  const resolved = await resolveSite(ctx, session, flags, {
    fastDefault: true,
  });
  const { site } = resolved;
  const { data } = await callTool(
    session,
    ctx.config.origin,
    "get_site_health",
    { websiteId: site.websiteId },
    ctx.fetcher,
    { signal: ctx.signal },
  );
  assertFastDefaultOrg(resolved, data);
  const d = record(data);
  const c = record(d.conversions);
  const today = record(c.today);
  const week = record(c.rolling7Days);
  const n = (v: unknown) => (typeof v === "number" ? String(v) : "unknown");
  const asOf =
    typeof c.asOf === "number" ? new Date(c.asOf).toISOString() : null;
  return {
    data,
    human: () =>
      [
        `${safeText(site.domain)}: ${safeText(d.status ?? "unknown")}`,
        table([
          ["", "PURCHASES", "LEADS"],
          [
            `Today${today.date ? ` (${safeText(today.date)})` : ""}`,
            n(today.purchases),
            n(today.leads),
          ],
          [
            week.startDate && week.endDate
              ? `${safeText(week.startDate)} to ${safeText(week.endDate)}`
              : "Last 7 site days",
            n(week.purchases),
            n(week.leads),
          ],
        ]),
        "",
        `Cached counts${asOf ? ` from ${asOf}` : ""}${c.timezone ? `, site timezone ${safeText(c.timezone)}` : ""}. They are what Crisper received, not what Meta or TikTok accepted.`,
      ].join("\n"),
  };
}

export const HEALTH_ALL_CONCURRENCY = 5;
const MAX_CONSECUTIVE_RATE_LIMITS = 3;

const STOP_HEALTH_ALL = new Set([
  "AUTH_REQUIRED",
  "AUTH_EXPIRED",
  "CAPABILITY_UNAVAILABLE",
  "INTERRUPTED",
]);

type HealthRow = {
  websiteId: string;
  domain: string;
  siteType: string;
} & (
  | { status: unknown; conversions: unknown; data: unknown }
  | { error: { code: string; message: string } }
);

function healthTable(rows: HealthRow[], truncated: boolean, failed: number) {
  if (!rows.length && !truncated)
    return "No websites yet. Add one: crisper sites add <domain> --type <platform>";
  const count = (n: unknown) => (typeof n === "number" ? String(n) : "?");
  const counts = (period: unknown) => {
    const { purchases, leads } = record(period);
    return `${count(purchases)}/${count(leads)}`;
  };
  const lines = [
    table([
      ["DOMAIN", "STATUS", "TODAY (P/L)", "7D (P/L)"],
      ...rows.map((row) => {
        if ("error" in row)
          return [
            row.domain,
            `error: ${safeText(row.error.message)}`,
            "-",
            "-",
          ];
        const c = record(row.conversions);
        return [
          row.domain,
          safeText(row.status ?? "unknown"),
          counts(c.today),
          counts(c.rolling7Days),
        ];
      }),
    ]),
    "",
    "Cached counts of purchases/leads received by Crisper in each site's timezone.",
  ];
  if (truncated) lines.push("Incomplete list. Some websites may be missing.");
  if (failed) lines.push(`${failed} of ${rows.length} website checks failed.`);
  return lines.join("\n");
}

function sleepUntilOrAbort(
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    sleep(ms, signal).then(done, done);
  });
}

export async function sitesHealthAll(
  ctx: CommandContext,
  session: Session,
  flags: TargetFlags,
) {
  // A fatal batch error or Ctrl-C cancels the remaining requests and waits.
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, stop.signal]);
  const batch = { ...ctx, signal };
  const orgId = await resolveOrg(batch, session, flags.org);
  const { sites, truncated } = await listSites(batch, session, orgId, {
    allPages: true,
  });
  const results: Array<HealthRow | undefined> = Array.from({
    length: sites.length,
  });
  const retryQueue: number[] = [];
  let next = 0;
  let completed = 0;
  let failed = 0;
  let firstError: CliError | null = null;
  let pause: Promise<void> | null = null;
  let rateLimitEpoch = 0;
  let completedSinceWait = 0;
  let consecutiveRateLimits = 0;

  const partialPayload = () => {
    const finished = results.filter((row): row is HealthRow => row !== undefined);
    return {
      orgId,
      truncated,
      sites: finished,
      summary: { total: sites.length, checked: completed - failed, failed },
    };
  };

  const attachPartial = (err: CliError) => {
    if (completed > 0) err.data = partialPayload();
    return err;
  };

  const takeNext = () => {
    if (retryQueue.length) return retryQueue.shift()!;
    if (next < sites.length) return next++;
    return undefined;
  };

  async function worker() {
    while (!signal.aborted) {
      if (pause) {
        await pause;
        continue;
      }
      const index = takeNext();
      if (index === undefined) return;
      const { websiteId, domain, siteType } = sites[index]!;
      const site = { websiteId, domain, siteType };
      const epoch = rateLimitEpoch;
      try {
        const { data } = await callToolNow(
          session,
          ctx.config.origin,
          "get_site_health",
          { websiteId },
          ctx.fetcher,
          { signal },
        );
        const { status, conversions } = record(data);
        results[index] = { ...site, status, conversions, data };
        completed++;
        completedSinceWait++;
      } catch (error) {
        if (signal.aborted) return;
        const err = sanitize(error);
        if (err.code === "RATE_LIMITED") {
          retryQueue.unshift(index);
          // Only one pause per rate-limit window; an in-flight 429 from before
          // a completed wait just retries immediately in the fresh window.
          if (!pause && epoch === rateLimitEpoch) {
            rateLimitEpoch++;
            if (completedSinceWait > 0) {
              completedSinceWait = 0;
              consecutiveRateLimits = 1;
            } else {
              consecutiveRateLimits++;
            }
            if (consecutiveRateLimits > MAX_CONSECUTIVE_RATE_LIMITS) {
              stop.abort(attachPartial(err));
              return;
            }
            const waitSec = err.retryAfterSeconds ?? 60;
            ctx.writer.err(
              `Rate limited. Waiting ${waitSec}s before checking the remaining sites…`,
            );
            pause = sleepUntilOrAbort(ctx.sleep, waitSec * 1_000, signal).finally(
              () => {
                pause = null;
              },
            );
          }
          if (pause) await pause;
          continue;
        }
        if (STOP_HEALTH_ALL.has(err.code)) {
          stop.abort(attachPartial(err));
          return;
        }
        failed++;
        completed++;
        completedSinceWait++;
        firstError ??= err;
        results[index] = {
          ...site,
          error: { code: err.code, message: err.message },
        };
      }
    }
  }
  const workers = Math.min(HEALTH_ALL_CONCURRENCY, sites.length);
  if (workers)
    await waiting(async () => {
      await Promise.all(Array.from({ length: workers }, worker));
      if (ctx.signal.aborted)
        throw new CliError("INTERRUPTED", "Interrupted.", {
          exit: EXIT.interrupted,
        });
      stop.signal.throwIfAborted();
    });

  const finished = results.filter((row): row is HealthRow => row !== undefined);
  const total = sites.length;
  const payload = {
    orgId,
    truncated,
    sites: finished,
    summary: { total, checked: total - failed, failed },
  };
  const failure = firstError as CliError | null;
  if (total > 0 && failed === total && failure) {
    const err = new CliError(failure.code, failure.message, {
      exit: failure.exit,
      retryable: failure.retryable,
      ...(failure.next ? { next: failure.next } : {}),
    });
    err.data = payload;
    throw err;
  }
  return {
    data: payload,
    context: { orgId },
    human: () => healthTable(finished, truncated, failed),
  };
}

export type AddFlags = TargetFlags & {
  type: string;
  timezone?: string;
  currency?: string;
  restricted: boolean;
  yes: boolean;
};

/** The computer's timezone, or UTC when it has none (founder default, 28 Oct). */
export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export async function sitesAdd(
  ctx: CommandContext,
  session: Session,
  rawDomain: string,
  flags: AddFlags,
) {
  if (!(SITE_TYPES as readonly string[]).includes(flags.type))
    throw new CliError(
      "INVALID_ARGUMENT",
      `Unknown platform "${safeText(flags.type)}".`,
      {
        exit: EXIT.usage,
        next: `Use one of: ${SITE_TYPES.join(", ")}.`,
      },
    );
  const orgId = await resolveOrg(ctx, session, flags.org);
  const domain = normalizeDomain(rawDomain);
  const settings = {
    domain,
    siteType: flags.type,
    timezone: flags.timezone ?? localTimezone(),
    currency: (flags.currency ?? "USD").toUpperCase(),
    restricted: flags.restricted,
  };
  const changes = [
    `Add ${safeText(domain)} to organization ${safeText(orgId)}: ${safeText(settings.siteType)}, ${safeText(settings.currency)}, ${safeText(settings.timezone)}, ${settings.restricted ? "restricted category on" : "restricted category off"}. No charge is made.`,
  ];
  ctx.writer.err(changes.join("\n"));
  await confirm(
    ctx.prompter,
    ctx.interactive && !ctx.mode.json,
    flags.yes,
    "Add this website?",
    {
      changes,
      argv: ctx.argv ?? [],
    },
  );
  const { data } = await callTool(
    session,
    ctx.config.origin,
    "create_site",
    { orgId, ...settings },
    ctx.fetcher,
    { write: true, signal: ctx.signal },
  );
  const d = record(data);
  const websiteId = str(d.websiteId);
  if (!websiteId)
    throw new CliError(
      "WRITE_UNCONFIRMED",
      "Crisper didn't confirm the new website.",
      {
        exit: EXIT.unconfirmed,
        next: "Run `crisper sites list` before trying again.",
      },
    );
  // The new site becomes the default only when no --org override was given,
  // so a one-off add for another client doesn't redirect later commands.
  // The site exists either way: a failed config write must not report failure.
  // created, existing or restored; servers before MCP 1.4.0 send only replay.
  const outcome =
    d.outcome === "created" ||
    d.outcome === "existing" ||
    d.outcome === "restored"
      ? d.outcome
      : d.replay === true
        ? "existing"
        : "created";
  let remembered = !flags.org;
  if (remembered)
    await session
      .updateProfile({
        defaultOrgId: orgId,
        defaultSiteId: websiteId,
        defaultSiteDomain: domain,
      })
      .catch(() => {
        remembered = false;
      });
  return {
    data: {
      websiteId,
      orgId,
      domain: str(d.domain) ?? domain,
      settings,
      replay: d.replay === true,
      outcome,
      defaultChanged: remembered,
      next: {
        step: "billing",
        command: `crisper billing link --org ${shellArg(orgId)} --site ${shellArg(domain)}`,
      },
    },
    context: { orgId, siteId: websiteId },
    human: () =>
      [
        outcome === "existing"
          ? `${safeText(domain)} was already in this organization.`
          : outcome === "restored"
            ? `Restored ${safeText(domain)}, which had been archived in this organization.`
            : `Added ${safeText(domain)}.`,
        ...(remembered ? [`Later commands now use ${safeText(domain)}.`] : []),
        "",
        "Next: start billing. Crisper creates the tracking domain once billing is active.",
        `  crisper billing link --org ${shellArg(orgId)} --site ${shellArg(domain)}`,
      ].join("\n"),
  };
}
