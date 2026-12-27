import { isDeepStrictEqual } from "node:util";
import { abortableSleep } from "../auth/device.js";
import { type Session, loadSession } from "../auth/session.js";
import { ConfigStore, KeyringStore, type SecretStore } from "../auth/store.js";
import { type CliConfig, resolveConfig } from "../config.js";
import { runnerAware } from "../invocation.js";
import { closeConnections, retireConnection } from "../mcp/client.js";
import {
  quiet,
  retryingFetch,
  setProgress,
  spinner,
  timedFetch,
} from "../net.js";
import { type OutputMode, type Writer, stdio } from "../output.js";
import { type Prompter, terminal } from "../prompt.js";
import type { SiteList } from "./target.js";

/** Lives only for the duration of an interactive shell. */
export type ShellCache = {
  sites: Map<string, SiteList>;
  session?: Session;
  signal?: AbortSignal;
  fetcher: typeof fetch;
};

/** Everything a command needs, built once per invocation and replaceable in tests. */
export type CommandContext = {
  /** Original user arguments, retained for an approval replay. */
  argv?: string[];
  shell?: ShellCache;
  config: CliConfig;
  mode: OutputMode;
  writer: Writer;
  secrets: SecretStore;
  configs: ConfigStore;
  fetcher: typeof fetch;
  interactive: boolean;
  openBrowser: (url: string) => Promise<void>;
  signal: AbortSignal;
  now: () => number;
  prompter: Prompter;
  /** Waits between polls or rate-limit windows; replaceable so tests don't sleep. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The org and site this command resolved, reported in success and failure envelopes. */
  resolved: { orgId?: string; siteId?: string };
};

export function defaultContext(
  mode: OutputMode,
  signal: AbortSignal,
  stores?: Pick<CommandContext, "configs" | "secrets">,
): CommandContext {
  setProgress(!mode.json && process.stderr.isTTY ? spinner() : quiet);
  return {
    config: resolveConfig(),
    mode,
    writer: runnerAware(stdio),
    secrets: stores?.secrets ?? new KeyringStore(),
    configs: stores?.configs ?? new ConfigStore(),
    // Timed inside the retries, so every attempt gets its own line.
    fetcher: retryingFetch(mode.timing ? timedFetch(fetch) : fetch),
    interactive: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    openBrowser: async (url) => {
      const { default: open } = await import("open");
      await open(url, { wait: false });
    },
    signal,
    now: Date.now,
    prompter: terminal,
    sleep: (ms, waitSignal) => abortableSleep(ms, waitSignal ?? signal),
    resolved: {},
  };
}

export async function sessionOf(ctx: CommandContext): Promise<Session> {
  const { config, secrets, configs, fetcher, now, shell } = ctx;
  if (!shell)
    return loadSession({ config, secrets, configs, fetcher, now, signal: ctx.signal });

  shell.fetcher = fetcher;
  shell.signal = ctx.signal;
  if (shell.session) {
    // Another process may have signed out, changed accounts or switched
    // targets while we waited at the prompt. Never reuse that old session.
    const current = (await configs.read()).profiles[config.origin];
    if (
      current &&
      current.origin === config.origin &&
      (!config.clientId || current.clientId === config.clientId) &&
      isDeepStrictEqual(current, shell.session.profile)
    )
      return shell.session;
    delete shell.session;
    shell.sites.clear();
    await closeConnections();
  }

  const session = await loadSession({
    config,
    secrets,
    configs,
    fetcher: (input, init) => shell.fetcher(input, init),
    get signal() {
      return shell.signal;
    },
    now,
  });
  // Session verifies the sign-in on every lookup, including mid-command.
  // Only retain the previous token to retire connections after rotation.
  let previous: string | undefined;
  shell.session = {
    ...session,
    async accessToken(options) {
      const token = await session.accessToken(options);
      if (previous !== undefined && previous !== token)
        retireConnection(config.origin, previous);
      previous = token;
      return token;
    },
  };
  return shell.session;
}
