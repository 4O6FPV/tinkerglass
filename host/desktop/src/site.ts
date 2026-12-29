// The files of the static site (host/web/build) for the app's own scheme.
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** The file that answers `pathname`, or null. The service worker is not served: it would keep an old site after an update. */
export function siteFile(root: string, pathname: string): string | null {
  let path: string;
  try { path = decodeURIComponent(pathname); } catch { return null; }
  if (path.includes("\0") || path === "/service-worker.js") return null;
  const file = resolve(root, `.${path}`);
  if (file !== resolve(root) && !file.startsWith(resolve(root) + sep)) return null;
  for (const f of [file, `${file}.html`, join(file, "index.html")]) if (existsSync(f) && statSync(f).isFile()) return f;
  // a mod's page has no file of its own (host/web/vite.config.ts): the page builds it from the address
  return path.startsWith("/mod/") ? join(root, "fallback.html") : null;
}
