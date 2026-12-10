import { Command, CommanderError } from "commander";

import {
  EXAMPLES,
  EXIT_CODES,
  commandCatalog,
  commandTree,
  subcommands,
} from "./command-tree.js";
import { login, logout, status } from "./commands/auth.js";
import {
  type CommandContext,
  defaultContext,
  sessionOf,
} from "./commands/context.js";
import { docsRead, docsSearch, eventsGuide } from "./commands/docs.js";
import {
  KEY_EVENTS_TOOLS,
  type KeyEventsOperation,
  keyEventsCommand,
} from "./commands/key-events.js";
import { logsDrop, logsExport, logsList, logsStats } from "./commands/logs.js";
import { type MembersRequest, membersCommand } from "./commands/members.js";
import {
  orgsCreate,
  orgsList,
  orgsUse,
  requireOrgIdUnlessChoosing,
} from "./commands/orgs.js";
import { settingsCommand } from "./commands/settings.js";
import {
  billingCancel,
  billingLink,
  billingStatus,
  dnsCheck,
  dnsRecords,
  eventsList,
  eventsVerify,
  installCheck,
  installGuide,
  installSnippet,
  integrationsConnect,
  integrationsLink,
  integrationsList,
} from "./commands/setup.js";
import {
  SITE_TYPES,
  requireSiteUnlessChoosing,
  sitesAdd,
  sitesHealth,
  sitesList,
  sitesStatus,
  sitesUse,
} from "./commands/sites.js";
import { normalizeDomain } from "./commands/target.js";
import { CliError, EXIT, sanitize } from "./errors.js";
import { runnerAware } from "./invocation.js";
import { closeConnections } from "./mcp/client.js";
import {
  type Context,
  type Envelope,
  type OutputMode,
  type Writer,
  emit,
  envelope,
  safeJson,
  stdio,
  table,
} from "./output.js";
import { validateDomain, validateOrg, validateSite } from "./validation.js";
import { VERSION } from "./version.js";

export type Outcome = {
  data: unknown;
  human: (env: Envelope) => string;
  meta?: Record<string, unknown>;
  /** The org and site the command resolved, for the envelope's context. */
  context?: { orgId?: string | null; siteId?: string | null };
};

export type ProgramDeps = {
  /** Builds the per-invocation context; tests inject fakes here. */
  context?: (mode: OutputMode, signal: AbortSignal) => CommandContext;
  writer?: Writer;
  signal?: AbortSignal;
  /** The argv being parsed, so usage errors know whether `--json` was asked for. */
  argv?: string[];
  env?: NodeJS.ProcessEnv;
};

/**
 * One program, one contract: every command, including a usage error, ends
 * with exactly one envelope under `--json` and an exit code from the table in
 * the spec. Commander's own `process.exit` is overridden so that holds.
 */
export function createProgram(deps: ProgramDeps = {}): {
  program: Command;
  run: (argv: string[]) => Promise<number>;
} {
  const writer = deps.writer ?? runnerAware(stdio);
  const signal = deps.signal ?? new AbortController().signal;
  const env = deps.env ?? process.env;
  const makeContext = deps.context ?? defaultContext;

  const program = new Command("crisper")
    .description(
      "Crisper from the terminal. Sign in once, then set up and check conversion tracking for your sites.\nDocs: https://crisper.io/mcp",
    )
    .version(VERSION)
    .option(
      "--json",
      "write one JSON envelope to stdout; progress goes to stderr",
      false,
    )
    .option("--no-color", "plain output (also honours NO_COLOR)")
    .option(
      "--timing",
      "show how long each request takes, in milliseconds (also CRISPER_TIMING=1)",
    )
    .exitOverride()
    .configureOutput({
      writeOut: (s) => writer.out(s.replace(/\n$/, "")),
      writeErr: (s) => writer.err(s.replace(/\n$/, "")),
    });

  let exitCode: number = EXIT.ok;
  let activeCommand = program;
  let usageCommand = "crisper";
  program.hook("preAction", (_root, command) => {
    activeCommand = command;
  });

  const modeOf = (argv: string[]): OutputMode => {
    const opts = program.opts<{
      json?: boolean;
      color?: boolean;
      timing?: boolean;
    }>();
    return {
      json: Boolean(opts.json) || argv.includes("--json"),
      color:
        opts.color !== false && !env.NO_COLOR && !argv.includes("--no-color"),
      timing:
        Boolean(opts.timing) ||
        argv.includes("--timing") ||
        env.CRISPER_TIMING === "1",
    };
  };

  /** Run a command: one envelope on success or failure, exit code from the error. */
  const run = async (
    name: string,
    argv: string[],
    work: (ctx: CommandContext) => Promise<Outcome>,
  ) => {
    const mode = modeOf(argv);
    let out: Writer = writer;
    let ctx: CommandContext | null = null;
    const started = performance.now();
    // Origin plus whatever org and site the command resolved before it ended.
    const contextOf = (): Context => ({
      origin: ctx?.config.origin ?? "",
      ...(ctx?.resolved.orgId ? { orgId: ctx.resolved.orgId } : {}),
      ...(ctx?.resolved.siteId ? { siteId: ctx.resolved.siteId } : {}),
    });
    try {
      const flags = activeCommand.opts<{ org?: string; site?: string }>();
      validateOrg(flags.org);
      validateSite(flags.site);
      if (name === "orgs use") validateOrg(activeCommand.args[0]);
      if (name === "sites use") validateSite(activeCommand.args[0]);
      if (name === "sites add")
        validateDomain(normalizeDomain(activeCommand.args[0]!));
      ctx = makeContext(mode, signal);
      ctx.argv = [...argv];
      out = ctx.writer;
      const outcome = await work(ctx);
      emit(
        mode,
        envelope(
          name,
          { ...contextOf(), ...outcome.context },
          {
            ok: true,
            data: outcome.data,
            ...(outcome.meta ? { meta: outcome.meta } : {}),
          },
        ),
        outcome.human,
        out,
      );
      exitCode = EXIT.ok;
    } catch (error) {
      const err = sanitize(error);
      emit(
        mode,
        envelope(name, contextOf(), { ok: false, error: err }),
        () => "",
        out,
      );
      exitCode = err.exit;
    } finally {
      await closeConnections();
    }
    if (mode.timing)
      out.err(
        `[timing] ${name}: ${Math.round(performance.now() - started)} ms in total`,
      );
  };

  let argvForRun: string[] = [];

  program
    .command("login")
    .description("sign in to Crisper in your browser")
    .option("--no-browser", "print the link and code only (SSH, containers)")
    .action((opts: { browser: boolean }) =>
      run("login", argvForRun, (ctx) => login(ctx, opts)),
    );

  program
    .command("logout")
    .description("revoke this sign-in and forget it")
    .action(() => run("logout", argvForRun, logout));

  const auth = program.command("auth").description("sign-in state");
  auth
    .command("status")
    .description("who is signed in on this computer")
    .action(() => run("auth status", argvForRun, status));

  const orgs = program
    .command("orgs")
    .description("organizations this login can use");
  orgs
    .command("list")
    .description("list organizations")
    .action(() =>
      run("orgs list", argvForRun, async (ctx) =>
        orgsList(ctx, await sessionOf(ctx)),
      ),
    );
  orgs
    .command("use [orgId]")
    .description(
      "choose the organization later commands use (no ID: pick from a list)",
    )
    .action((orgId: string | undefined) =>
      run("orgs use", argvForRun, async (ctx) => {
        requireOrgIdUnlessChoosing(ctx, orgId);
        return orgsUse(ctx, await sessionOf(ctx), orgId);
      }),
    );
  orgs
    .command("create <name>")
    .description(
      "create an organization and use it for later commands (reuses yours with the same name; no charge)",
    )
    .option("--yes", "don't ask for confirmation", false)
    .action((name: string, flags: { yes: boolean }) =>
      run("orgs create", argvForRun, async (ctx) =>
        orgsCreate(ctx, await sessionOf(ctx), name, flags),
      ),
    );

  const members = program
    .command("members")
    .description(
      "people in an organization: invite, revoke invites, change roles (organization admins)",
    );
  const orgOption = (cmd: Command) =>
    cmd.option("--org <orgId>", "organization (default: `crisper orgs use`)");
  const membersRun =
    (name: string, request: (flags: { org?: string }) => MembersRequest) =>
    (flags: { org?: string }) =>
      run(name, argvForRun, async (ctx) =>
        membersCommand(ctx, await sessionOf(ctx), flags, request(flags)),
      );
  orgOption(
    members.command("list").description("list members and pending invites"),
  ).action(membersRun("members list", () => ({ operation: "list" })));
  orgOption(
    members
      .command("invite <emails...>")
      .description(
        "invite up to 10 people by email; they join as Members unless --admin (final, no confirmation)",
      )
      .option("--admin", "invite them as Admins", false),
  ).action((emails: string[], flags: { org?: string; admin: boolean }) =>
    membersRun("members invite", () => ({
      operation: "invite",
      emails,
      admin: flags.admin,
    }))(flags),
  );
  orgOption(
    members
      .command("revoke <target>")
      .description("withdraw a pending invite, by email or invitation ID"),
  ).action((target: string, flags: { org?: string }) =>
    membersRun("members revoke", () => ({ operation: "revoke", target }))(
      flags,
    ),
  );
  orgOption(
    members
      .command("role <target> <role>")
      .description(
        "make a member (email or user ID) an admin or a member; never your own role",
      ),
  ).action((target: string, role: string, flags: { org?: string }) =>
    membersRun("members role", () => ({ operation: "role", target, role }))(
      flags,
    ),
  );

  // Every site command takes the same two selectors.
  type Target = { org?: string; site?: string };
  const withSite = (cmd: Command) =>
    cmd
      .option("--org <orgId>", "organization (default: `crisper orgs use`)")
      .option(
        "--site <site>",
        "website ID or domain (default: `crisper sites use`)",
      );
  const signedIn =
    <F>(
      fn: (
        ctx: CommandContext,
        session: Awaited<ReturnType<typeof sessionOf>>,
        flags: F,
      ) => Promise<Outcome>,
    ) =>
    (ctx: CommandContext, flags: F) =>
      sessionOf(ctx).then((session) => fn(ctx, session, flags));

  const sites = program
    .command("sites")
    .description("websites in an organization");
  sites
    .command("list")
    .description("list websites")
    .option("--org <orgId>", "organization (default: `crisper orgs use`)")
    .action((flags: Target) =>
      run("sites list", argvForRun, (ctx) => signedIn(sitesList)(ctx, flags)),
    );
  withSite(
    sites
      .command("use [site]")
      .description(
        "choose the website later commands use (none given: pick from a list)",
      ),
  ).action((site: string | undefined, flags: Target) =>
    run("sites use", argvForRun, (ctx) => {
      const chosen = site ?? flags.site;
      requireSiteUnlessChoosing(ctx, chosen);
      return signedIn(sitesUse)(
        ctx,
        chosen ? { ...flags, site: chosen } : flags,
      );
    }),
  );
  withSite(
    sites.command("status").description("setup progress and the next step"),
  ).action((flags: Target) =>
    run("sites status", argvForRun, (ctx) => signedIn(sitesStatus)(ctx, flags)),
  );
  withSite(
    sites
      .command("health")
      .description("purchases and leads received today and this week"),
  ).action((flags: Target) =>
    run("sites health", argvForRun, (ctx) => signedIn(sitesHealth)(ctx, flags)),
  );
  sites
    .command("add <domain>")
    .description("add a website (no charge)")
    .option("--org <orgId>", "organization (default: `crisper orgs use`)")
    .requiredOption(
      "--type <platform>",
      `website platform: ${SITE_TYPES.join(", ")}`,
    )
    .option("--timezone <zone>", "IANA timezone (default: this computer's)")
    .option("--currency <code>", "three-letter currency (default: USD)")
    .option("--no-restricted", "Meta does not restrict this business category")
    .option("--yes", "don't ask for confirmation", false)
    .action(
      (
        domain: string,
        flags: Target & {
          type: string;
          timezone?: string;
          currency?: string;
          restricted: boolean;
          yes: boolean;
        },
      ) =>
        run("sites add", argvForRun, (ctx) =>
          sessionOf(ctx).then((session) =>
            sitesAdd(ctx, session, domain, flags),
          ),
        ),
    );

  const billing = program
    .command("billing")
    .description("a website's subscription");
  withSite(billing.command("status").description("subscription state")).action(
    (flags: Target) =>
      run("billing status", argvForRun, (ctx) =>
        signedIn(billingStatus)(ctx, flags),
      ),
  );
  withSite(
    billing
      .command("link")
      .description(
        "the page to choose a plan and pay (charges nothing by itself)",
      )
      .option("--open", "open it in the browser", false),
  ).action((flags: Target & { open: boolean }) =>
    run("billing link", argvForRun, (ctx) => signedIn(billingLink)(ctx, flags)),
  );
  withSite(
    billing
      .command("cancel")
      .description("cancel at the end of the current period")
      .option("--yes", "don't ask for confirmation", false),
  ).action((flags: Target & { yes: boolean }) =>
    run("billing cancel", argvForRun, (ctx) =>
      signedIn(billingCancel)(ctx, flags),
    ),
  );

  const dns = program
    .command("dns")
    .description("the tracking domain's DNS records");
  withSite(
    dns.command("records").description("records to add at your DNS provider"),
  ).action((flags: Target) =>
    run("dns records", argvForRun, (ctx) => signedIn(dnsRecords)(ctx, flags)),
  );
  withSite(
    dns
      .command("check")
      .description("verify the records now (exit 6 until verified)"),
  ).action((flags: Target) =>
    run("dns check", argvForRun, (ctx) => signedIn(dnsCheck)(ctx, flags)),
  );

  const install = program.command("install").description("the tracking script");
  withSite(
    install
      .command("check")
      .description(
        "homepage source evidence only; no runtime or delivery proof (exit 7 if absent/unknown)",
      ),
  ).action((flags: Target) =>
    run("install check", argvForRun, (ctx) =>
      signedIn(installCheck)(ctx, flags),
    ),
  );
  withSite(
    install.command("snippet").description("the script to add to the website"),
  ).action((flags: Target) =>
    run("install snippet", argvForRun, (ctx) =>
      signedIn(installSnippet)(ctx, flags),
    ),
  );
  withSite(
    install
      .command("guide")
      .description(
        "the dashboard's installation page for the website's platform",
      )
      .option("--open", "open it in the browser", false),
  ).action((flags: Target & { open: boolean }) =>
    run("install guide", argvForRun, (ctx) =>
      signedIn(installGuide)(ctx, flags),
    ),
  );

  const events = program
    .command("events")
    .description("what Crisper received, and the events a website sends it");
  events
    .command("guide [action...]")
    .description(
      "the <name>_crisper event to push for an action, with its code (no site needed)",
    )
    .option("--full", "also print the full rules for a coding agent", false)
    .action((action: string[], flags: { full: boolean }) =>
      run("events guide", argvForRun, async (ctx) =>
        eventsGuide(ctx, await sessionOf(ctx), action, flags),
      ),
    );
  withSite(
    events
      .command("list")
      .description("recent saved events, newest first")
      .option("--type <type>", "purchase or lead")
      .option("--limit <n>", "1 to 50 (default 20)"),
  ).action((flags: Target & { type?: string; limit?: string }) =>
    run("events list", argvForRun, (ctx) => signedIn(eventsList)(ctx, flags)),
  );
  withSite(
    events
      .command("verify")
      .description("did a test purchase or lead arrive? (exit 6 if not)")
      .requiredOption("--type <type>", "purchase or lead")
      .option("--since <minutes>", "look back this far (default 30)")
      .option("--wait <minutes>", "keep checking every minute, up to 10"),
  ).action((flags: Target & { type?: string; since?: string; wait?: string }) =>
    run("events verify", argvForRun, (ctx) =>
      signedIn(eventsVerify)(ctx, flags),
    ),
  );

  const docs = program
    .command("docs")
    .description("answers from Crisper's guides (no site needed)");
  docs
    .command("search <words...>")
    .description("search Crisper's guides; best page first, with an excerpt")
    .option("--limit <n>", "1 to 10 (default 5)")
    .action((words: string[], flags: { limit?: string }) =>
      run("docs search", argvForRun, async (ctx) =>
        docsSearch(ctx, await sessionOf(ctx), words, flags),
      ),
    );
  docs
    .command("read <url>")
    .description("one guide in full, as Markdown, by its URL from docs search")
    .action((url: string) =>
      run("docs read", argvForRun, async (ctx) =>
        docsRead(ctx, await sessionOf(ctx), url),
      ),
    );

  const logs = program
    .command("logs")
    .description("pull the site's request logs and conversion counts");
  type Window = Target & { since: string; until?: string };
  type Filters = { event?: string; client?: string; status?: string };
  const windowed = (cmd: Command, untilHelp: string) =>
    withSite(cmd)
      .requiredOption(
        "--since <time>",
        "start: ISO time, date (2026-11-04) or age (90m, 24h, 7d)",
      )
      .option("--until <time>", untilHelp);
  const filtered = (cmd: Command) =>
    cmd
      .option("--event <name>", "only this event, e.g. Purchase or PageView")
      .option("--client <name>", "only this client, e.g. GA4")
      .option("--status <code>", "only this HTTP status, e.g. 200");
  filtered(
    windowed(
      logs
        .command("list")
        .description(
          "requests in a time window (10 days); contacts masked: j***@gmail.com, •••• 1234, first IP block",
        ),
      "end (default: now)",
    ),
  )
    .option("--limit <n>", "rows per page, 1 to 100 (default 50)")
    .option("--cursor <cursor>", "continue from a previous page")
    .action((flags: Window & Filters & { limit?: string; cursor?: string }) =>
      run("logs list", argvForRun, (ctx) => signedIn(logsList)(ctx, flags)),
    );
  filtered(
    windowed(
      logs
        .command("export")
        .description(
          "every request in a time window to a file (NDJSON or CSV, last 10 days)",
        ),
      "end (default: now)",
    ),
  )
    .requiredOption("--output <file>", "file to write")
    .option("--format <format>", "ndjson or csv", "ndjson")
    .option(
      "--max-pages <n>",
      "stop after this many pages of 100 (default 100)",
    )
    .option("--force", "replace the file if it exists", false)
    .option(
      "--cursor <cursor>",
      "continue an export that stopped at --max-pages (data.nextCursor)",
    )
    .action(
      (
        flags: Window &
          Filters & {
            output: string;
            format: string;
            maxPages?: string;
            force: boolean;
            cursor?: string;
          },
      ) =>
        run("logs export", argvForRun, (ctx) =>
          signedIn(logsExport)(ctx, flags),
        ),
    );
  windowed(
    logs
      .command("stats")
      .description(
        "purchases and leads counted and summed per day, event, source, medium or client (last 90 days)",
      ),
    "end (default: now)",
  )
    .option(
      "--by <groups>",
      "one or two of day, event, source, medium, client",
      "day",
    )
    .option("--type <type>", "purchase or lead (default: both)")
    .action((flags: Window & { by?: string; type?: string }) =>
      run("logs stats", argvForRun, (ctx) => signedIn(logsStats)(ctx, flags)),
    );
  withSite(
    logs
      .command("drop")
      .description(
        "why leads dropped: the day it started, and platforms, sources and alerts before and after (last 12 days)",
      ),
  ).action((flags: Target) =>
    run("logs drop", argvForRun, (ctx) => signedIn(logsDrop)(ctx, flags)),
  );

  for (const group of ["settings", "alerts"] as const) {
    const parent = program
      .command(group)
      .description(
        group === "settings"
          ? "shared website settings"
          : "personal email preferences and shared site silence rules",
      );
    for (const operation of ["get", "update"] as const) {
      const tool = `${operation}_${group === "settings" ? "site_settings" : "alert_settings"}`;
      const node = withSite(
        parent
          .command(operation)
          .description(
            `${operation} ${group}; writes require an impact preview and approval`,
          ),
      );
      if (operation === "update")
        node
          .option(
            "--input-stdin",
            "change JSON from stdin; otherwise hidden prompt",
            false,
          )
          .option(
            "--preview",
            "return impact and confirmation without applying",
            false,
          )
          .option(
            "--confirmation <nonce>",
            "nonce from the reviewed preview; resend identical input",
          )
          .option("--yes", "approve only the supplied --confirmation", false)
          .addHelpText(
            "after",
            group === "settings"
              ? '\nInput: {"settings":{"siteType":"shopify","timezone":"UTC","currency":"USD","restricted":true,"autoResendEnabled":false},"storefrontPassword":"optional secret"}. Omitted values stay unchanged; blank password clears it. Never put passwords in flags.\n'
              : '\nInput: {"alerts":{"personal":{"health_alerts":true,"daily_digest":false,"setup_help":true,"operational":false,"pauseAll":false},"rules":{"eventsEnabled":true,"eventsHours":24,"conversionsEnabled":true,"conversionsHours":24,"minimumHourlyEvents":0}}}. Hours: 1–168; minimum events/hour: 0–100. Omitted preferences are not written, but inherited defaults can change; read the full preview.\n',
          );
      node.action((flags) =>
        run(`${group} ${operation}`, argvForRun, (ctx) =>
          signedIn((c, session) => settingsCommand(c, session, flags, tool))(
            ctx,
            flags,
          ),
        ),
      );
    }
  }
  const keyEvents = program
    .command("key-events")
    .description(
      "the events each website counts as conversions, and what new websites start on",
    )
    .addHelpText(
      "after",
      "\nKey events: Purchase, GenerateLead (Lead), SubmitApplication, SignUp, Login. Pick one or two; Lead and SubmitApplication can't be picked together. Changes need an organization admin, a preview and approval.\n",
    );
  const keyEventsCommands: {
    operation: KeyEventsOperation;
    description: string;
    org: boolean;
  }[] = [
    { operation: "get", description: "a website's key events", org: false },
    {
      operation: "update",
      description: "change a website's key events",
      org: false,
    },
    {
      operation: "default",
      description: "the key events new websites start on",
      org: true,
    },
    {
      operation: "set-default",
      description: "set what new websites start on; existing ones keep theirs",
      org: true,
    },
    {
      operation: "apply",
      description:
        "save the same key events on many websites (all unless --sites)",
      org: true,
    },
  ];
  for (const { operation, description, org } of keyEventsCommands) {
    const command = keyEvents.command(operation).description(description);
    const node = org
      ? command.option(
          "--org <orgId>",
          "organization (default: `crisper orgs use`)",
        )
      : withSite(command);
    if (operation === "apply")
      node
        .option(
          "--sites <sites>",
          "comma-separated websiteIds or domains (default: every website)",
        )
        .option("--new-sites", "also make these what new websites start on");
    if (KEY_EVENTS_TOOLS[operation].startsWith("update_"))
      node
        .requiredOption(
          "--events <events>",
          "one or two key events, comma-separated, e.g. Purchase,SubmitApplication",
        )
        .option(
          "--preview",
          "return the change and confirmation without saving",
          false,
        )
        .option(
          "--confirmation <nonce>",
          "nonce from the reviewed preview; resend identical input",
        )
        .option("--yes", "approve only the supplied --confirmation", false);
    node.action((flags) =>
      run(`key-events ${operation}`, argvForRun, (ctx) =>
        signedIn((c, session) =>
          keyEventsCommand(c, session, flags, operation),
        )(ctx, flags),
      ),
    );
  }
  for (const operation of ["resend-options", "resend"] as const) {
    const node = withSite(
      logs
        .command(operation)
        .description(
          operation === "resend"
            ? "preview and confirm a shared Logs re-send; acceptance is not delivery"
            : "inspect a log's outgoing IDs without raw bodies",
        )
        .requiredOption("--log <id>", "incoming log ID from logs list")
        .option("--at <iso>", "that log's ISO time"),
    );
    if (operation === "resend")
      node
        .requiredOption("--integration <id>", "attached integration ID")
        .option(
          "--outgoing <id>",
          "outgoing ID from resend-options; omit for Meta/TikTok undelivered path",
        )
        .option(
          "--collection <name>",
          "specific conversion collection from the logged event",
        )
        .option(
          "--preview",
          "return impact and confirmation without sending",
          false,
        )
        .option(
          "--confirmation <nonce>",
          "nonce from the reviewed preview; retain identical selectors",
        )
        .option("--yes", "approve only the supplied --confirmation", false);
    node.action((flags) =>
      run(`logs ${operation}`, argvForRun, (ctx) =>
        signedIn((c, session) =>
          settingsCommand(
            c,
            session,
            flags,
            operation === "resend" ? "resend_event" : "get_resend_options",
          ),
        )(ctx, flags),
      ),
    );
  }

  const integrations = program
    .command("integrations")
    .description("Meta, TikTok and other platforms")
    .addHelpText(
      "after",
      `\nConfiguration JSON fields (hidden prompt or --configuration-stdin only):\n  meta, tiktok, snapchat: pixelId, capiToken\n  ga4: measurementId, optional apiSecret (omission preserves the saved secret on update)\n  gads: conversionId (AW- number), purchase label, optional event labels\n  twitter: pixelId, accessToken, purchase event ID, optional event IDs\n  microsoft_ads: uetTagId, capiToken\n  linkedin: accessToken and at least one event conversion ID\n  pinterest: advertiserId, capiToken\n  openai (beta): pixelId, apiKey\n  reddit (beta): pixelId, accessToken\n  quora (beta): accountId, accessToken\n  nextdoor (beta): pixelId, clientId, accessToken\n  yelp (beta): accessToken, adAccountId (optional)\n  adroll (beta): advertisableId, pixelId, accessToken\n  amazon (beta): tagId, region (optional; NA or EU, default NA)\n  spotify (beta): connectionId, authToken\nEvent keys: purchase, generateLead, addToCart, beginCheckout, addPaymentInfo, addShippingInfo, pageView, viewCart, viewItem.\nUpdates replace the full event mapping; omitted events are removed. Credentials affect all sites sharing the integration.\nUse integrations link for browser setup guidance. Saving manual configuration does not grant OAuth access or prove delivery.\n`,
    );
  withSite(
    integrations
      .command("list")
      .description(
        "connected integrations; scope organization includes saved connections",
      )
      .option("--scope <scope>", "site or organization"),
  ).action((flags: Target) =>
    run("integrations list", argvForRun, (ctx) =>
      signedIn(integrationsList)(ctx, flags),
    ),
  );
  withSite(
    integrations
      .command("link")
      .description(
        "the page to connect any platform, such as GA4 or Google Ads (connects nothing by itself)",
      )
      .option("--open", "open it in the browser", false),
  ).action((flags: Target & { open: boolean }) =>
    run("integrations link", argvForRun, (ctx) =>
      signedIn(integrationsLink)(ctx, flags),
    ),
  );
  for (const operation of ["connect", "update"] as const) {
    withSite(
      integrations
        .command(operation)
        .description(
          `${operation} a manual integration; org-shared credentials via hidden JSON prompt or stdin only`,
        )
        .option(
          "--platform <platform>",
          "meta, tiktok, snapchat, twitter, ga4, gads, microsoft_ads, linkedin, pinterest, openai, reddit, quora, nextdoor, yelp, adroll, amazon, spotify",
        )
        .option(
          "--integration <id>",
          "saved integration ID; required for update; connect attaches it without credentials",
        )
        .option(
          "--pixel <id>",
          "legacy Meta/TikTok pixel ID (hidden token prompt)",
        )
        .option("--label <name>", "name shown in Crisper")
        .option("--token-stdin", "legacy Meta/TikTok token from stdin", false)
        .option(
          "--configuration-stdin",
          "full provider configuration JSON from stdin; never put secrets in flags",
          false,
        )
        .option("--yes", "explicitly approve the org-shared change", false),
    ).action((flags) =>
      run(`integrations ${operation}`, argvForRun, (ctx) =>
        signedIn((c, session) =>
          integrationsConnect(c, session, flags, operation === "update"),
        )(ctx, flags),
      ),
    );
  }

  program
    .command("commands")
    .description("list every command, option, example, and error code")
    .action(() =>
      run("commands", argvForRun, async () => {
        const data = commandCatalog(program);
        return {
          data,
          human: () =>
            table(data.commands.map((c) => [c.command, c.description])),
        };
      }),
    );

  for (const { command, node } of [
    { command: "", node: program },
    ...commandTree(program),
  ]) {
    node.exitOverride((error) => {
      usageCommand = ["crisper", command].filter(Boolean).join(" ");
      throw error;
    });
    for (const option of node.options)
      if (option.mandatory) option.description += " (required)";
    if (EXAMPLES[command])
      node.addHelpText(
        "after",
        `\nExamples:\n${EXAMPLES[command]!.map((e) => `  ${e}`).join("\n")}`,
      );
  }
  program.addHelpText(
    "after",
    [
      "\nAgents: add --json for a single structured envelope.",
      `Exit codes: ${Object.entries(EXIT_CODES)
        .map(([code, label]) => `${code} ${label}`)
        .join(", ")}.`,
      "Run crisper commands --json to list every command and option.",
    ].join("\n"),
  );

  const runArgv = async (argv: string[]): Promise<number> => {
    argvForRun = argv;
    exitCode = EXIT.ok;
    usageCommand = "crisper";
    // `--version --json`: one envelope like every other command.
    const words = argv.filter((a) => !a.startsWith("-"));
    if (
      modeOf(argv).json &&
      words.length === 0 &&
      (argv.includes("--version") || argv.includes("-V"))
    ) {
      writer.out(
        safeJson(
          envelope(
            "version",
            { origin: "" },
            {
              ok: true,
              data: { version: VERSION },
            },
          ),
        ),
      );
      return EXIT.ok;
    }
    try {
      await program.parseAsync(argv, { from: "user" });
      return exitCode;
    } catch (error) {
      if (error instanceof CommanderError) {
        // `--help` and `--version` exit 0; help shown because a subcommand
        // is missing (`crisper orgs`) carries a nonzero code and is a usage error.
        if (error.exitCode === 0) return EXIT.ok;
        // A group without its subcommand (`crisper sites`): commander shows
        // help and reports "(outputHelp)"; name the choices instead.
        // Bare `crisper` (as with `crisper --json` from a script) is the top group.
        const group =
          usageCommand === "crisper"
            ? program
            : commandTree(program).find(
                (c) => `crisper ${c.command}` === usageCommand,
              )?.node;
        const usage = new CliError(
          "INVALID_ARGUMENT",
          error.code === "commander.help" && group
            ? `Choose a subcommand: ${subcommands(group)
                .map((c) => c.name())
                .join(", ")}.`
            : error.message
                .replace(/^error:\s*/i, "")
                .replace(/\s+/g, " ")
                .trim(),
          {
            exit: EXIT.usage,
            next: `Run \`${usageCommand} --help\`.`,
          },
        );
        const mode = modeOf(argv);
        if (mode.json)
          writer.out(
            safeJson(
              envelope("crisper", { origin: "" }, { ok: false, error: usage }),
            ),
          );
        return EXIT.usage;
      }
      const err = sanitize(error);
      emit(
        modeOf(argv),
        envelope("crisper", { origin: "" }, { ok: false, error: err }),
        () => "",
        writer,
      );
      return err.exit;
    }
  };

  return { program, run: runArgv };
}
