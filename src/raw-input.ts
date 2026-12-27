/**
 * What the picker, the line editor and the hidden prompt share: keys read
 * from stdin in raw mode, and the terminal put back however the read ends.
 */

const SIGNALS = ["SIGTERM", "SIGHUP"] as const;
const DISCONNECTED = new Set(["EIO", "EPIPE", "EBADF"]);

/**
 * Write to a terminal stream, tolerating a disconnected TTY (`EIO`/`EPIPE`/`EBADF`)
 * during terminal-loss cleanup without leaving lingering error listeners.
 */
export function writeTerminal(
  output: NodeJS.WriteStream,
  text: string,
  tolerateDisconnect = false,
): void {
  if (!tolerateDisconnect) {
    output.write(text);
    return;
  }
  if (output.destroyed || !output.writable) return;
  const ignore = (err: NodeJS.ErrnoException) => {
    if (err.code && DISCONNECTED.has(err.code)) {
      cleanup();
      return;
    }
    cleanup();
    if (output.listenerCount("error") === 0) throw err;
  };
  let timer: NodeJS.Timeout | undefined;
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    output.removeListener?.("error", ignore);
  };
  output.prependListener?.("error", ignore);
  // Keep the guard across libuv's next I/O poll turn where PTY EIO fires.
  timer = setTimeout(cleanup, 50);
  timer.unref?.();
  try {
    output.write(text);
  } catch (err) {
    cleanup();
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (!code || !DISCONNECTED.has(code)) throw err;
  }
}

/** Remove the last Unicode scalar value, never splitting a UTF-16 surrogate pair. */
export function dropLastChar(text: string): string {
  if (text.length === 0) return text;
  const last = text.charCodeAt(text.length - 1);
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const prev = text.charCodeAt(text.length - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) return text.slice(0, -2);
  }
  return text.slice(0, -1);
}

/**
 * Send raw input to `onData`. `onLost` runs when there will be no more of it:
 * stdin ended or failed, or the process was told to stop. The caller restores
 * the screen there; a signal then ends the process as it would have anyway.
 * Returns a function that stops listening and leaves raw mode.
 */
export function readRaw(
  input: NodeJS.ReadStream,
  onData: (chunk: string) => void,
  onLost: () => void,
): () => void {
  let started = false;
  let released = false;
  const lost = () => {
    if (released) return;
    // The caller has nothing to release until this function has returned.
    if (started) {
      try {
        onLost();
      } finally {
        release();
      }
    } else process.nextTick(lost);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    lost();
    release();
    // Listening replaced the signal's default action, so ask for it again,
    // unless someone else is handling this signal.
    if (process.listenerCount(signal) > 0) return;
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(1); // Windows can't send itself SIGHUP.
    }
  };
  const setRaw = (on: boolean) => {
    if (!input.isTTY) return;
    try {
      input.setRawMode(on);
    } catch {
      lost(); // The terminal is already gone.
    }
  };
  const release = () => {
    if (released) return;
    released = true;
    input.removeListener("data", onData);
    input.removeListener("end", lost);
    setRaw(false); // Can emit "error", so that listener goes last.
    input.removeListener("error", lost);
    input.pause();
    for (const signal of SIGNALS) process.removeListener(signal, onSignal);
  };

  input.on("end", lost);
  input.on("error", lost);
  for (const signal of SIGNALS) process.on(signal, onSignal);
  // Already over: "end" won't fire again, so don't wait for it.
  if (input.readableEnded || input.destroyed) lost();
  else {
    setRaw(true);
    input.setEncoding("utf8");
    input.resume();
    input.on("data", onData);
  }
  started = true;
  return release;
}

/** The first `width` characters, never splitting a surrogate pair. */
export function cut(line: string, width: number): string {
  if (line.length <= width) return line;
  // A character is at most two units, so the rest of a long line can't matter.
  return [...line.slice(0, width * 2)].slice(0, width).join("");
}
