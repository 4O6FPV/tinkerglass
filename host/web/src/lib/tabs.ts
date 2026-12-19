// One tab of the app on the goggles' link: a tab that holds a link connection answers the others,
// and a tab asks before it claims a link interface. Two tabs would otherwise take both link
// interfaces (and leave none for a stream's own connection); the second one stays on ADB.
const NAME = "tinkerglass-link";
/** How long a tab waits for another one to say it holds a link. */
const ASK_MS = 200;

let held: BroadcastChannel | null = null;

/** This tab holds a link connection now: it answers the others' question. */
export function holdLink() {
  if (held) return;
  held = new BroadcastChannel(NAME);
  held.onmessage = (e) => { if (e.data === "ask") held?.postMessage("held"); };
}

/** This tab let go of its link connection. */
export function releaseLink() {
  held?.close();
  held = null;
}

/** Does another tab of the app hold a link connection? (Ask only while this one holds none: its
 *  own answer would count.) */
export async function otherTabHolds(ms = ASK_MS): Promise<boolean> {
  const ch = new BroadcastChannel(NAME);
  try {
    return await new Promise<boolean>((ok) => {
      const t = setTimeout(() => ok(false), ms);
      ch.onmessage = (e) => { if (e.data === "held") { clearTimeout(t); ok(true); } };
      ch.postMessage("ask");
    });
  } finally {
    ch.close();
  }
}

export const TAB_BUSY = "Another tab or window with this app has the goggles' link: this one stays on ADB. " +
  "Close the other one, then Reconnect.";
