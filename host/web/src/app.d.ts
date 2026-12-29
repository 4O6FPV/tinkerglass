// SvelteKit's app-wide types (https://svelte.dev/docs/kit/types#app.d.ts)
declare global {
  namespace App {
    interface PageState {
      /** a mod's details show in a dialog over the page: Back closes it (ModDetailDialog) */
      modDetails?: true;
    }
  }
}

export {};
