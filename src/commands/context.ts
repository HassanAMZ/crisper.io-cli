import { isDeepStrictEqual } from "node:util";
import { abortableSleep } from "../auth/device.js";
import { type Session, loadSession, needsRefresh } from "../auth/session.js";
import { ConfigStore, KeyringStore, type SecretStore } from "../auth/store.js";
import { type CliConfig, resolveConfig } from "../config.js";
import { authRequired } from "../errors.js";
import { runnerAware } from "../invocation.js";
import { closeConnections } from "../mcp/client.js";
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
  /** Waits between polls (events verify); replaceable so tests don't sleep. */
  sleep: (ms: number) => Promise<void>;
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
    sleep: (ms) => abortableSleep(ms, signal),
    resolved: {},
  };
}

export async function sessionOf(ctx: CommandContext): Promise<Session> {
  const { config, secrets, configs, fetcher, now, shell } = ctx;
  if (!shell) return loadSession({ config, secrets, configs, fetcher, now });

  shell.fetcher = fetcher;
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
    now,
  });
  let token: string | undefined;
  shell.session = {
    ...session,
    async accessToken(options) {
      if (token) {
        // Re-check config before reusing an in-memory token so an external
        // logout or account switch stops mid-command writes and long loops.
        const current = (await configs.read()).profiles[config.origin];
        if (
          !current ||
          current.clientId !== session.profile.clientId ||
          current.slot !== session.profile.slot
        ) {
          token = undefined;
          delete shell.session;
          shell.sites.clear();
          await closeConnections();
          throw authRequired();
        }
      }
      if (
        token &&
        (options?.forceRefresh || needsRefresh(session.profile, now()))
      ) {
        token = undefined;
        await closeConnections();
      }
      return (token ??= await session.accessToken(options));
    },
  };
  return shell.session;
}
