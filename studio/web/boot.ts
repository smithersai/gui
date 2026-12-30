// The only module with side effects. It joins the browser to the session and mounts the surface.
// The surface is plain JavaScript that the UI owns. The bundle keeps it as an external import, so
// it has no type declarations here and the next line expects exactly that error.
// @ts-expect-error
import { mount } from "./surface.mjs";
import { browserDictation, type Later } from "./dictation.ts";
import { browserStatusReader, spokenStatus, taskStatus } from "./read-aloud.ts";
import { parse } from "./spoken.ts";
import { failureExcerpt } from "./failure.ts";
import * as checklist from "./checklist.ts";
import { Session } from "./session.ts";

const later: Later = (work, ms) => {
  const timer = setTimeout(work, ms);
  return () => clearTimeout(timer);
};

function openStorage(name: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return window[name];
  } catch {
    return null; // The browser blocks storage. The session tells the person when a draft is at risk.
  }
}

const root = document.getElementById("studio");
if (root === null) throw new Error("The page has no studio element.");

const voice = browserDictation(later);
const session = new Session({
  origin: location.origin,
  open: (url) => new WebSocket(url),
  storage: openStorage("localStorage"),
  tab: openStorage("sessionStorage"),
  voice,
  later,
  report: (error) => reportError(error),
});
const unmount: unknown = mount(root, session.port, browserStatusReader(later), checklist, { parse, spokenStatus, taskStatus }, failureExcerpt);
void voice.prepare();

document.addEventListener("visibilitychange", () => {
  if (document.hidden) session.flush();
});
window.addEventListener("pagehide", (event) => {
  session.flush();
  if (event.persisted) return; // The page may return, and the session then reconnects by itself.
  voice.dispose();
  session.dispose();
  if (typeof unmount === "function") unmount();
});
