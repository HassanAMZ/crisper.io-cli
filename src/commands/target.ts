import { type Session } from "../auth/session.js";
import { CliError, EXIT } from "../errors.js";
import { callTool } from "../mcp/client.js";
import { safeText } from "../output.js";
import { isRecord } from "../record.js";
import { normalizeDomain } from "../validation.js";
import { type CommandContext } from "./context.js";
import { canChoose, fetchOrganizations } from "./orgs.js";

export { normalizeDomain };

export type Site = {
  websiteId: string;
  domain: string;
  siteType: string;
  dashboardUrl: string | null;
};

export type SiteList = { orgId: string; sites: Site[]; truncated: boolean };

export type TargetFlags = { org?: string; site?: string };

/**
 * Which organization a command acts on: --org, else the saved default, else
 * the only one. Several and no choice is a usage error, never a guess.
 */
export async function resolveOrg(
  ctx: CommandContext,
  session: Session,
  flag: string | undefined,
): Promise<string> {
  const chosen = flag ?? session.profile.defaultOrgId ?? ctx.resolved.orgId;
  if (chosen) return (ctx.resolved.orgId = chosen);
  const { organizations } = await fetchOrganizations(ctx, session);
  if (organizations.length === 1)
    return (ctx.resolved.orgId = organizations[0]!.orgId);
  if (organizations.length === 0)
    throw new CliError(
      "CUSTOMER_ACTION_REQUIRED",
      "This login has no Crisper organization yet.",
      {
        exit: EXIT.customerAction,
        next: "Create one: crisper orgs create <business name>",
      },
    );
  throw new CliError("INVALID_ARGUMENT", "Choose an organization first.", {
    exit: EXIT.usage,
    next: "Run `crisper orgs use` to choose one, or pass --org.",
  });
}

export const MAX_SITE_PAGES = 50;

/** Always start a new listing. Only a targeted lookup may stop early. */
export async function listSites(
  ctx: CommandContext,
  session: Session,
  orgId: string,
  stopAfterPage?: (sites: Site[]) => boolean,
): Promise<SiteList> {
  const cache = ctx.shell?.sites;
  cache?.delete(orgId);
  const sites: Site[] = [];
  const seenSites = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    const result = await listSitesPage(ctx, session, orgId, cursor);
    const offset = sites.length;
    for (const site of result.sites) {
      if (seenSites.has(site.websiteId)) continue;
      seenSites.add(site.websiteId);
      sites.push(site);
    }
    const { truncated, nextCursor } = result;
    if (
      stopAfterPage?.(sites.slice(offset)) ||
      !truncated ||
      page >= MAX_SITE_PAGES ||
      typeof nextCursor !== "string" ||
      !nextCursor ||
      seenCursors.has(nextCursor)
    ) {
      const list = { orgId, sites, truncated };
      cache?.set(orgId, list);
      return list;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

async function listSitesPage(
  ctx: CommandContext,
  session: Session,
  orgId: string,
  cursor: string | undefined,
) {
  const { data } = await callTool(
    session,
    ctx.config.origin,
    "list_sites",
    cursor ? { orgId, cursor } : { orgId },
    ctx.fetcher,
    { signal: ctx.signal },
  );
  if (!isRecord(data) || !Array.isArray(data.sites))
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "Crisper answered in a shape this version of the CLI doesn't understand.",
      { exit: EXIT.unavailable, next: "Update the CLI: npx crisperio@latest" },
    );
  const sites = data.sites.flatMap((item): Site[] => {
    if (!isRecord(item)) return [];
    const s = item;
    if (typeof s.websiteId !== "string" || typeof s.domain !== "string")
      return [];
    return [
      {
        websiteId: s.websiteId,
        domain: s.domain,
        siteType: typeof s.siteType === "string" ? s.siteType : "",
        dashboardUrl:
          typeof s.dashboardUrl === "string" ? s.dashboardUrl : null,
      },
    ];
  });
  return {
    sites,
    truncated: data.truncated === true,
    nextCursor: data.nextCursor,
  };
}

export type ResolveOptions = {
  /**
   * Trust the site saved by `crisper sites use` without listing the
   * organization's sites first. Only for commands that change nothing: the
   * returned site has no siteType or dashboardUrl.
   */
  fastDefault?: boolean;
  /** Bypass the shell cache before a change or a new selection. */
  fresh?: boolean;
};

/**
 * Which site a command acts on: --site (a websiteId or a domain), else the
 * saved default, else the organization's only site. A domain is matched only
 * inside the chosen organization, so a typo can never reach another tenant.
 *
 * With `fastDefault`, a saved default in its own organization is used as is.
 * The websiteId alone picks the site, and the server checks on every call
 * that this login may see it: a deleted site, or one this login lost, still
 * ends in ACCESS_DENIED.
 */
const wrongOrgError = () =>
  new CliError(
    "INVALID_ARGUMENT",
    "Your saved website belongs to a different organization.",
    {
      exit: EXIT.usage,
      next: "Pass --site, or run `crisper sites use <domain>` for this organization.",
    },
  );

/**
 * When a saved default skipped `list_sites`, check the server's returned
 * `orgId` against the resolved organization so a site moved between two
 * organizations this login can see never displays or exports under the wrong
 * organization context.
 */
export function assertFastDefaultOrg(
  resolved: { orgId: string; fastDefault?: boolean },
  data: unknown,
): void {
  if (!resolved.fastDefault || !isRecord(data)) return;
  if (typeof data.orgId === "string" && data.orgId !== resolved.orgId)
    throw wrongOrgError();
}

export async function resolveSite(
  ctx: CommandContext,
  session: Session,
  flags: TargetFlags,
  options: ResolveOptions = {},
): Promise<{ orgId: string; site: Site; fastDefault: boolean }> {
  const orgId = await resolveOrg(ctx, session, flags.org);
  const found = (site: Site, fastDefault = false) => {
    ctx.resolved.siteId = site.websiteId;
    return { orgId, site, fastDefault };
  };
  const { defaultOrgId, defaultSiteId, defaultSiteDomain } = session.profile;
  if (
    options.fastDefault === true &&
    !options.fresh &&
    flags.site === undefined &&
    orgId === defaultOrgId &&
    defaultSiteId &&
    defaultSiteDomain
  )
    return found(
      {
        websiteId: defaultSiteId,
        domain: defaultSiteDomain,
        siteType: "",
        dashboardUrl: null,
      },
      true,
    );
  const wanted = flags.site ?? defaultSiteId ?? null;
  // A cached match is useful for reads. Refresh on a miss or an implicit
  // single-site choice, since other sites may have appeared in the meantime.
  const cached = !options.fresh && wanted ? ctx.shell?.sites.get(orgId) : undefined;
  if (cached) {
    const site = matchSite(cached, wanted);
    if (site) return found(site);
  }
  const list = await listSites(ctx, session, orgId, (sites) =>
    !wanted || !!matchSite({ sites, truncated: true }, wanted),
  );
  const site = matchSite(list, wanted);
  if (site) return found(site);
  const { sites, truncated } = list;
  if (!wanted) {
    const none = sites.length === 0 && !truncated;
    throw new CliError(
      none ? "CUSTOMER_ACTION_REQUIRED" : "INVALID_ARGUMENT",
      none
        ? "This organization has no websites yet."
        : "Choose a website first.",
      {
        exit: none ? EXIT.customerAction : EXIT.usage,
        next: none
          ? "Add one: crisper sites add <domain> --type <platform>"
          : "Run `crisper sites use <domain>` or pass --site.",
      },
    );
  }
  if (!flags.site)
    // The saved default came from `crisper sites use` in another organization.
    throw wrongOrgError();
  throw new CliError(
    "ACCESS_DENIED",
    truncated
      ? `That website isn't in the first ${sites.length} sites Crisper listed for this organization.`
      : "That website isn't in this organization.",
    {
      exit: EXIT.denied,
      next: "Run `crisper sites list` to see your websites.",
    },
  );
}

function matchSite({ sites, truncated }: Pick<SiteList, "sites" | "truncated">, wanted: string | null) {
  // A truncated list may hide other sites, so "the only one" can't be trusted.
  if (!wanted) return sites.length === 1 && !truncated ? sites[0] : undefined;
  const byId = sites.find((s) => s.websiteId === wanted);
  if (byId) return byId;
  const domain = normalizeDomain(wanted);
  return sites.find((s) => normalizeDomain(s.domain) === domain);
}

/** Ask which website to use, with the arrow keys. Null when skipped. */
export function chooseSite(
  ctx: CommandContext,
  sites: Site[],
  current: string | null = null,
): Promise<string | null> {
  const domains = sites.map((s) => safeText(s.domain));
  let width = 0;
  for (const domain of domains) width = Math.max(width, domain.length);
  return ctx.prompter.choose(
    "Which website should later commands use?",
    sites.map((s, i) => ({
      label:
        `${domains[i]!.padEnd(width)}  ${safeText(s.siteType)}${s.websiteId === current ? "  (current)" : ""}`.trimEnd(),
      value: s.websiteId,
    })),
  );
}

/**
 * Right after an organization is chosen: its only website, or one picked
 * from a list by a person at a terminal. Null when there's none to pick,
 * no one to ask, or the person skipped.
 */
export async function siteAfterChoosingOrg(
  ctx: CommandContext,
  session: Session,
  orgId: string,
  current: string | null = null,
): Promise<Site | null> {
  if (!canChoose(ctx)) return null;
  const { sites, truncated } = await listSites(ctx, session, orgId);
  if (sites.length === 1 && !truncated) return sites[0]!;
  if (sites.length === 0) return null;
  const chosen = await chooseSite(ctx, sites, current);
  return sites.find((s) => s.websiteId === chosen) ?? null;
}
