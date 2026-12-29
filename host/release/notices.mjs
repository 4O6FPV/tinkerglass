// The licenses of the npm packages in what is shipped, added to THIRD-PARTY-NOTICES (which lists the site's packages, the
// fonts and the mods' sources by hand). From esbuild's metafile, so an update of a dependency needs no edit here.
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** The folders of the packages with code in the output. */
export function bundledPackages({ outputs }) {
  const dirs = new Set();
  for (const { inputs } of Object.values(outputs)) for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
    const dir = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0];
    if (dir && bytesInOutput) dirs.add(resolve(dir));
  }
  return [...dirs];
}

/** Append the notices of the packages in `dirs` that `file` does not have yet. */
export function addNotices(file, dirs) {
  const line = "=".repeat(67), have = readFileSync(file, "utf8"), notices = new Map();
  for (const dir of dirs) {
    const p = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), title = `${p.name} ${p.version}`;
    if (have.includes(`\n${title}\n`)) continue;
    const license = readdirSync(dir).find((f) => /^licen[cs]e(\.|$)/i.test(f));
    const from = p.homepage ?? p.repository?.url ?? p.repository ?? `https://www.npmjs.com/package/${p.name}`;
    notices.set(title, `\n${line}\n${title}\n${line}\n${license ? readFileSync(join(dir, license), "utf8").trim() : `License: ${p.license}. ${from}`}\n`);
  }
  appendFileSync(file, [...notices].sort(([a], [b]) => a < b ? -1 : 1).map(([, text]) => text).join(""));
}
