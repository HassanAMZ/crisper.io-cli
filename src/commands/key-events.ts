import type { Session } from "../auth/session.js";
import { CliError, EXIT } from "../errors.js";
import { normalizeDomain } from "../validation.js";
import type { CommandContext } from "./context.js";
import { KEY_EVENTS_TOOLS } from "./options.js";
import { approvalFlagsOrThrow, callWithApproval } from "./settings.js";
import {
  type Site,
  type TargetFlags,
  assertFastDefaultOrg,
  listSites,
  resolveOrg,
  resolveSite,
} from "./target.js";

type Flags = TargetFlags & {
  events?: string;
  sites?: string;
  newSites?: boolean;
  yes?: boolean;
  preview?: boolean;
  confirmation?: string;
};

export type KeyEventsOperation = keyof typeof KEY_EVENTS_TOOLS;

const ORG_OPERATIONS: readonly KeyEventsOperation[] = [
  "default",
  "set-default",
  "apply",
];

const list = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** Thin MCP client: the server checks the picks, the admin role and the sites. */
export async function keyEventsCommand(
  ctx: CommandContext,
  session: Session,
  flags: Flags,
  operation: KeyEventsOperation,
) {
  const tool = KEY_EVENTS_TOOLS[operation];
  const write = tool.startsWith("update_");
  approvalFlagsOrThrow(flags);
  const input: Record<string, unknown> = {};
  if (write) {
    if (!flags.events)
      throw new CliError(
        "INVALID_ARGUMENT",
        "Use --events with one or two key events, e.g. --events Purchase,SubmitApplication.",
        { exit: EXIT.usage },
      );
    input.keyEvents = list(flags.events);
  }
  let resolvedSite: { orgId: string; fastDefault: boolean } | null = null;
  if (ORG_OPERATIONS.includes(operation))
    input.orgId = await resolveOrg(ctx, session, flags.org);
  else {
    const resolved = await resolveSite(ctx, session, flags, {
      fastDefault: operation === "get",
      fresh: write,
    });
    resolvedSite = resolved;
    input.websiteId = resolved.site.websiteId;
  }
  if (operation === "apply") {
    if (flags.sites) {
      // A later exact ID takes precedence over a domain on an earlier page.
      const wanted = list(flags.sites);
      const pending = new Set(wanted);
      const { sites } = await listSites(ctx, session, String(input.orgId), (page) => {
        for (const site of page) pending.delete(site.websiteId);
        return pending.size === 0;
      });
      input.websiteIds = matchSiteIds(sites, wanted);
    }
    if (flags.newSites) input.includeNewSites = true;
  }
  if (flags.confirmation) input.confirmation = flags.confirmation;
  const result = await callWithApproval(ctx, session, tool, input, flags, write);
  if (resolvedSite) assertFastDefaultOrg(resolvedSite, result.data);
  return result;
}

/** --sites takes websiteIds or domains, matched only inside the organization. */
export function matchSiteIds(sites: Site[], wanted: string[]) {
  const byId = new Set<string>();
  const byDomain = new Map<string, string>();
  for (const site of sites) {
    byId.add(site.websiteId);
    const domain = normalizeDomain(site.domain);
    if (!byDomain.has(domain)) byDomain.set(domain, site.websiteId);
  }
  return wanted.map((value) => {
    if (byId.has(value)) return value;
    const found = byDomain.get(normalizeDomain(value));
    if (found === undefined)
      throw new CliError(
        "INVALID_ARGUMENT",
        `No website ${value} in this organization.`,
        { exit: EXIT.usage, next: "Run `crisper sites list` to see them." },
      );
    return found;
  });
}
