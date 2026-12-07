import { contextBridge, ipcRenderer } from "electron";

type Answer = { ok: true; value: unknown } | { ok: false; message: string };

// The panel's only way out of its sandbox. The answer carries the engine's own message; a rejected
// invoke would prefix Electron's wording.
contextBridge.exposeInMainWorld("traderRequest", async (name: string, input?: unknown): Promise<unknown> => {
  const answer: Answer = await ipcRenderer.invoke("trader:request", name, input);
  if (!answer.ok) throw new Error(answer.message);
  return answer.value;
});
