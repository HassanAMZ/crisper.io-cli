import { CliError, EXIT } from "./errors.js";

/** Reject selectors before loading a session, which can refresh over the network. */
export function validateOrg(value: string | undefined) {
  if (
    value !== undefined &&
    (!/^org_[A-Za-z0-9]{10,64}$/.test(value) || value.trim() !== value)
  )
    throw new CliError("INVALID_ARGUMENT", "Invalid organization ID.", {
      exit: EXIT.usage,
      next: "Organization IDs look like org_… Run `crisper orgs list`.",
    });
}

export function validateSite(value: string | undefined) {
  if (
    value !== undefined &&
    (!value ||
      value.length > 253 ||
      /[\s\u0000-\u001f\u007f-\u009f]/.test(value))
  )
    throw new CliError("INVALID_ARGUMENT", "Invalid website ID or domain.", {
      exit: EXIT.usage,
      next: "Use a website ID or domain with no whitespace or control characters, at most 253 characters. Run `crisper sites list`.",
    });
}

/** A normalized domain must be a hostname, never a URL, port, or shell text. */
export function validateDomain(domain: string) {
  const labels =
    domain.length > 253 || /[^a-z0-9.-]/.test(domain) ? [] : domain.split(".");
  if (
    labels.length < 2 ||
    labels.some(
      (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    )
  )
    throw new CliError("INVALID_ARGUMENT", "Invalid website domain.", {
      exit: EXIT.usage,
      next: "Use a hostname such as example.com, with at least one dot and no leading or trailing hyphens in its labels.",
    });
}

/**
 * Drops everything from the first `/`. Only the last line is searched, as the
 * regex `/\/.*$/` did: a value with a line break in its path stays invalid
 * instead of being cut down to a valid domain. That regex took quadratic time.
 */
function withoutPath(value: string): string {
  const lastBreak = Math.max(
    ...["\n", "\r", "\u2028", "\u2029"].map((ch) => value.lastIndexOf(ch)),
  );
  const slash = value.indexOf("/", lastBreak + 1);
  return slash === -1 ? value : value.slice(0, slash);
}

/** `example.com`, `https://www.example.com/` and `EXAMPLE.com` name the same site. */
export function normalizeDomain(value: string): string {
  return withoutPath(
    value
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, ""),
  ).replace(/^www\./, "");
}
