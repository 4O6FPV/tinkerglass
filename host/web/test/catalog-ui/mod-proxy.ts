// the web app's marketplace client, without the download that adding a repository starts: the test answers it
import type { KnownMod } from "../../../core/src/mod/proxy.ts";

export * from "../../src/lib/mod-proxy.ts";
export const addBrowserRepository = () =>
  new Promise<KnownMod[]>((resolve) => { Object.assign(globalThis, { answerRepository: resolve }); });
