// stands in for SvelteKit's $app/state in the catalog browser test: a shallow entry's state (goto in
// navigation.ts) until history Back leaves it
export const page = $state({ url: new URL(location.href), state: {} as { modDetails?: true } });
/** shallow entries above the page's own, for the test to check none is left behind */
export const shallow = { entries: 0 };
(globalThis as unknown as { shallow: typeof shallow }).shallow = shallow;
addEventListener("popstate", () => { page.state = {}; shallow.entries--; });
