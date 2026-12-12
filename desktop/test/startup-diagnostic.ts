// Only the isolated desktop test uses this. A loader or sandbox error can also terminate
// Electron with a signal, so the more specific diagnostic takes precedence.
export function startupDiagnostic() {
  let tail = "";
  let reason: string | undefined;
  return {
    observe(chunk: Buffer) {
      if (reason) return;
      const text = tail + chunk.toString("utf8");
      if (/error while loading shared libraries:|cannot open shared object file/.test(text)) reason = "electron-missing-library";
      else if (/No usable sandbox|SUID sandbox helper binary was found|Failed to move to new namespace|Running as root without --no-sandbox|zygote_host_impl_linux\.cc.*Operation not permitted/i.test(text)) reason = "electron-sandbox-refused";
      // Keep only enough to recognise a diagnostic split between reads. Never log this text.
      tail = reason ? "" : text.slice(-256);
    },
    failure(exit: number | null, signal: NodeJS.Signals | null) {
      const code = reason ?? (signal ? "electron-signal" : exit !== null ? "electron-early-exit" : "electron-unknown");
      return Object.assign(new Error("Electron did not start"), { code });
    },
  };
}
