import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ATTESTATIONS_WRITE_SCOPE } from "../../proxy/src/admin-auth.ts";
import { parseAttestationBundle } from "../../core/src/mod/attestation.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { archiveStatement, SIGSTORE, signStatement, tokenSubject, VOUCH_PREDICATE } from "../../core/src/sigstore-sign.ts";
import { authorization, proxyUrl, requestProxy } from "./mod-proxy-admin.ts";
import { modReader, modSelection } from "./mod-reader.ts";
import { interactiveIdToken } from "./oidc.ts";
import { MOD, register } from "./registry.ts";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };

function openBrowser(url: string) {
  const [command, ...args] = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["cmd", "/c", "start", "", url.replace(/&/g, "^&")] : ["xdg-open", url];
  spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

register(`${MOD}attest`, {
  summary: "sign a mod release with your own identity (sign in with GitHub, Google or Microsoft through Sigstore) and upload the attestation to the mod proxy (--no-upload: only write it)",
  usage: "tg mod attest <repository URL> [--id=<id> --tag=<tag> --sha256=<digest>] [--out=<bundle.json>] [--no-upload] [--url=<proxy-url>] [--key=<private-key.pem>|--token=<JWT>] [--identity-token=<jwt>] [--oidc-provider=github|google|microsoft] [--no-browser]",
  run: async (a, out) => {
    // progress is for people; with --json the result is the only line on stdout and the sign-in URL goes to stderr
    const say = (line: string) => { if (!a.json) out(line); };
    for (const flag of a.flags.keys())
      if (!["id", "tag", "sha256", "out", "url", "key", "token", "identity-token", "oidc-provider", "no-browser", "no-upload", "json"].includes(flag))
        throw new Error(`unknown mod attest option --${flag}`);
    if (a.pos.length !== 1) throw new Error("provide one mod repository URL");
    for (const key of ["out", "url", "key", "token", "identity-token", "oidc-provider"]) {
      const value = a.flags.get(key);
      if (value === true || value === "") throw new Error(`--${key} needs a value`);
    }
    if (typeof a.flags.get("no-browser") === "string") throw new Error("--no-browser takes no value");
    if (typeof a.flags.get("no-upload") === "string") throw new Error("--no-upload takes no value");
    if (a.flags.has("no-upload") && (a.flags.has("url") || a.flags.has("key") || a.flags.has("token")))
      throw new Error("--no-upload cannot be combined with --url, --key or --token");
    // the proxy takes bundles that verify from anyone; an admin key or token also lets it keep ones it cannot verify
    const push = a.flags.has("no-upload") ? undefined
      : typeof a.flags.get("url") === "string" ? String(a.flags.get("url")) : proxyContract.public_url;
    const withToken = a.flags.has("key") || a.flags.has("token");
    const provider = a.flags.get("oidc-provider");
    if (provider !== undefined && !(typeof provider === "string" && Object.hasOwn(SIGSTORE.connectors, provider)))
      throw new Error(`--oidc-provider must be one of ${Object.keys(SIGSTORE.connectors).join(", ")}`);
    const selection = modSelection(a);
    const source = modSource(a.pos[0]);

    // reading through the proxy that is pushed to also caches the release there, which its upload route needs
    const flags = new Map(a.flags);
    flags.set("allow-untrusted", true);
    if (typeof push === "string") flags.set("mod-proxy", push);
    const release = await modReader({ ...a, flags })(source, selection?.tag, selection);
    const manifest = release.mod.meta.manifest;
    say(`${manifest.id} ${manifest.version} ${release.tag} sha256:${release.digest}`);

    let token = typeof a.flags.get("identity-token") === "string" ? String(a.flags.get("identity-token")) : process.env.SIGSTORE_ID_TOKEN;
    if (!token) {
      say(a.flags.has("no-browser") ? "open the sign-in URL below" : "opening the browser to sign in…");
      token = await interactiveIdToken({
        issuer: SIGSTORE.oidcIssuer, clientId: SIGSTORE.oidcClientId, connector: typeof provider === "string" ? SIGSTORE.connectors[provider as keyof typeof SIGSTORE.connectors] : undefined,
        open: (url) => {
          if (a.json) process.stderr.write(`sign-in: ${url}\n`); else say(`sign-in: ${url}`);
          if (!a.flags.has("no-browser")) openBrowser(url);
        },
      });
    }
    const identity = tokenSubject(token);
    say(`signing as ${identity}`);

    const bundle = await signStatement(
      archiveStatement({ name: "tinkerglass-mod.zip", sha256: release.digest }, VOUCH_PREDICATE, {
        repository: source.url, tag: release.tag, mod: manifest.id, version: manifest.version,
      }), token);
    parseAttestationBundle(bundle, release.digest);
    const text = JSON.stringify(bundle);

    const written = typeof a.flags.get("out") === "string" ? resolve(String(a.flags.get("out"))) : undefined;
    if (written) writeFileSync(written, `${text}\n`, { flag: "wx" });
    let uploaded = false;
    if (typeof push === "string") {
      const path = `/repos/github.com/${source.owner}/${source.repo}/-/releases/${encodeURIComponent(release.tag)}` +
        `/mods/${encodeURIComponent(manifest.id)}/variants/${release.digest}/attestations`;
      await requestProxy(proxyUrl(push, path), "POST", withToken ? authorization(a, ATTESTATIONS_WRITE_SCOPE) : undefined, text, () => {});
      uploaded = true;
    }
    out(uploaded ? `uploaded to ${push}${written ? `, saved to ${written}` : ""}`
      : written ? `saved to ${written}` : text, {
      ok: true, identity, source: source.url, tag: release.tag, mod: manifest.id, sha256: release.digest,
      uploaded, ...(written ? { path: written } : {}), bundle,
    });
    return 0;
  },
});
