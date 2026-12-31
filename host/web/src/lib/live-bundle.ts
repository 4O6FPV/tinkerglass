import type { Bundle } from "#core/bundle.ts";

/** The dev server's bundle of the local checkouts, shared by every page that shows them. */
export interface LiveBundleState { bundle: Bundle | null; revision: string | null; error: string | null }

/** Loads into one shared state. Pages load on their own schedule, so loads overlap: only the newest one writes,
 *  and a failed one keeps the last good bundle (its cards stay) and leaves its error to show. */
export class LiveBundleLoader {
  private latest = 0;

  constructor(
    private readonly state: LiveBundleState,
    private readonly fetchLive: (method: "GET" | "HEAD") => Promise<Response>,
    private readonly read: (zip: Uint8Array) => Promise<Bundle>,
  ) {}

  /** `ifChanged`: ask for the revision first and download only a new build. The caller gets the bundle and
   *  revision it read, even when a newer load owns the shared state by then. */
  async load(ifChanged = false): Promise<{ bundle: Bundle; revision: string }> {
    const load = ++this.latest;
    const owns = () => load === this.latest;
    try {
      const { bundle: current, revision: known } = this.state;
      if (ifChanged && current && known) {
        const head = await this.fetchLive("HEAD");
        if (head.headers.get("x-tg-revision") === known) {
          if (owns()) this.state.error = null;
          return { bundle: current, revision: known };
        }
      }
      const response = await this.fetchLive("GET");
      const revision = response.headers.get("x-tg-revision");
      if (!revision) throw new Error("local bundle has no revision");
      const bundle = await this.read(new Uint8Array(await response.arrayBuffer()));
      if (owns()) Object.assign(this.state, { bundle, revision, error: null });
      return { bundle, revision };
    } catch (e) {
      if (owns()) this.state.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }
}
