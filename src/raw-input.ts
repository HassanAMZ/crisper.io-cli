/**
 * What the picker, the line editor and the hidden prompt share: keys read
 * from stdin in raw mode, and the terminal put back however the read ends.
 */

const SIGNALS = ["SIGTERM", "SIGHUP"] as const;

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
    if (started) onLost();
    else process.nextTick(lost);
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
