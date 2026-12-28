// stands in for SvelteKit's $app/navigation in the catalog browser test: a shallow goto with state adds a history
// entry of the same URL, as SvelteKit's does
import { page, shallow } from "./state.svelte.ts";

export const goto = async (_url?: string, options?: { shallow?: boolean; state?: { modDetails?: true } }) => {
  if (!options?.shallow || !options.state) return;
  history.pushState(null, "");
  shallow.entries++;
  page.state = options.state;
};
