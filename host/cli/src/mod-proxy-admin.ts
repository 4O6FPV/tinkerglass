import { readFileSync } from "node:fs";
import {
  ATTESTATIONS_WRITE_SCOPE, CACHE_DELETE_SCOPE, createAdminToken, YANKS_WRITE_SCOPE,
  type AdminTokenScope,
} from "../../proxy/src/admin-auth.ts";
import { GITHUB_HOST } from "../../proxy/src/forge.ts";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };
import { MOD, register, type Args, type Command, type Out } from "./registry.ts";

const KEY_TTL_SECONDS = 60;
const ADMIN_REQUEST_TIMEOUT_MS = 60_000;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const MOD_ID = /^[a-z][a-z0-9_]{1,31}$/;
const DIGEST = /^[0-9a-f]{64}$/;

function required(a: Args, key: string): string {
  const value = a.flags.get(key);
  if (typeof value !== "string" || !value) throw new Error(`--${key} needs a value`);
  return value;
}

function repoPath(a: Args): string {
  const parts = required(a, "repo").split("/");
  if (parts.length !== 2 || parts.some((part) => !SEGMENT.test(part) || part.includes("..")))
    throw new Error("--repo must be owner/repository");
  return `/repos/${GITHUB_HOST}/${parts.map(encodeURIComponent).join("/")}`;
}

function releasePath(a: Args): string {
  return `${repoPath(a)}/-/releases/${encodeURIComponent(required(a, "tag"))}`;
}

function variantPath(a: Args): string {
  const mod = required(a, "mod");
  if (!MOD_ID.test(mod)) throw new Error("--mod must be a valid mod ID");
  const digest = required(a, "sha256");
  if (!DIGEST.test(digest)) throw new Error("--sha256 must be a lowercase SHA-256 digest");
  return `${releasePath(a)}/mods/${encodeURIComponent(mod)}/variants/${digest}`;
}

export function proxyUrl(base: string, path: string): string {
  let url: URL;
  try { url = new URL(base); }
  catch (error) { throw new Error("--url must be an absolute HTTP(S) URL", { cause: error }); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("--url must be an absolute HTTP(S) URL without credentials, query or fragment");
  const prefix = url.pathname.replace(/\/+$/, "");
  const [pathname, query] = path.split("?");
  url.pathname = `${prefix}${pathname}`;
  if (query) url.search = query;
  return url.toString();
}

export function authorization(a: Args, scope: AdminTokenScope): string {
  const keyPath = a.flags.get("key");
  const supplied = a.flags.get("token");
  if (keyPath !== undefined && supplied !== undefined)
    throw new Error("use either --key or --token, not both");
  if (typeof supplied === "string") {
    if (!supplied || /\s/.test(supplied)) throw new Error("--token must be a compact JWT");
    return supplied;
  }
  if (typeof keyPath !== "string" || !keyPath) throw new Error("provide --key or --token");
  let pem: string;
  try { pem = readFileSync(keyPath, "utf8"); }
  catch (error) { throw new Error(`cannot read admin private key ${keyPath}`, { cause: error }); }
  return createAdminToken(pem, Date.now(), KEY_TTL_SECONDS, [scope]);
}

function parseBundle(path: string): string {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { throw new Error(`cannot read attestation bundle ${path}`, { cause: error }); }
  try { JSON.parse(text); }
  catch (error) { throw new Error(`attestation bundle ${path} is not valid JSON`, { cause: error }); }
  return text;
}

export async function requestProxy(url: string, method: "POST" | "DELETE", token: string | undefined,
  body: string | undefined, out: Out): Promise<number> {
  const response = await fetch(url, {
    method,
    redirect: "error",
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    signal: AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS),
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let result: unknown;
  if (text) {
    try { result = JSON.parse(text); }
    catch (error) {
      if (!response.ok) throw new Error(`proxy returned HTTP ${response.status}: ${text}`, { cause: error });
      throw new Error(`proxy returned invalid JSON with HTTP ${response.status}`, { cause: error });
    }
  }
  if (!response.ok) {
    const message = result && typeof result === "object" && !Array.isArray(result) &&
      "error" in result && typeof result.error === "string" ? result.error : text;
    throw new Error(`proxy returned HTTP ${response.status}${message ? `: ${message}` : ""}`);
  }
  out(`${method} ${new URL(url).pathname}: ${response.status}`, {
    ok: true, status: response.status, path: new URL(url).pathname,
    ...(result === undefined ? {} : { result }),
  });
  return 0;
}

interface AdminCommand {
  summary: string;
  usage: string;
  method: "POST" | "DELETE";
  scope: AdminTokenScope;
  allowed: string[];
  path(a: Args): string;
  body?(a: Args): string | undefined;
}

function registerAdmin(name: string, command: AdminCommand) {
  register(name, {
    summary: command.summary,
    usage: command.usage,
    run: async (a, out) => {
      if (a.pos.length) throw new Error(`${a.cmd} takes no arguments`);
      for (const [key, value] of a.flags) {
        if (key === "json") {
          if (value !== true) throw new Error("--json takes no value");
          continue;
        }
        if (!command.allowed.includes(key)) throw new Error(`unknown ${a.cmd} option --${key}`);
        if (value === true || (value === "" && key !== "reason"))
          throw new Error(`--${key} needs a value`);
      }
      const url = proxyUrl(a.flags.has("url") ? required(a, "url") : proxyContract.public_url, command.path(a));
      const token = authorization(a, command.scope);
      return requestProxy(url, command.method, token, command.body?.(a), out);
    },
  });
}

const authFlags = ["url", "key", "token"];
const repoFlags = [...authFlags, "repo"];
const variantFlags = [...repoFlags, "tag", "mod", "sha256"];
const authUsage = "[--key=<private-key.pem>|--token=<JWT>] [--url=<proxy-url>]";

registerAdmin(`${MOD}proxy yank add`, {
  summary: "yank a cached variant with an optional reason",
  usage: `tg mod proxy yank add ${authUsage} --repo=<owner/repo> --tag=<tag> --mod=<id> --sha256=<digest> [--reason=<text>]`,
  method: "POST", scope: YANKS_WRITE_SCOPE, allowed: [...variantFlags, "reason"],
  path: (a) => `${variantPath(a)}/yank`,
  body: (a) => a.flags.has("reason") ? JSON.stringify({ reason: a.flags.get("reason") }) : undefined,
});

registerAdmin(`${MOD}proxy yank remove`, {
  summary: "clear a cached variant's yank",
  usage: `tg mod proxy yank remove ${authUsage} --repo=<owner/repo> --tag=<tag> --mod=<id> --sha256=<digest>`,
  method: "DELETE", scope: YANKS_WRITE_SCOPE, allowed: variantFlags,
  path: (a) => `${variantPath(a)}/yank`,
});

registerAdmin(`${MOD}proxy attestation add`, {
  summary: "upload an attestation bundle or bundle array",
  usage: `tg mod proxy attestation add ${authUsage} --repo=<owner/repo> --tag=<tag> --mod=<id> --sha256=<digest> --bundle=<json-file>`,
  method: "POST", scope: ATTESTATIONS_WRITE_SCOPE, allowed: [...variantFlags, "bundle"],
  path: (a) => `${variantPath(a)}/attestations`,
  body: (a) => parseBundle(required(a, "bundle")),
});

const LOG_INDEX = /^(0|[1-9]\d{0,15})$/;

registerAdmin(`${MOD}proxy attestation remove`, {
  summary: "remove attestations: a variant's all or one by Rekor log index, or one by log index alone",
  usage: `tg mod proxy attestation remove ${authUsage} (--log-index=<n> | --repo=<owner/repo> --tag=<tag> --mod=<id> --sha256=<digest> [--log-index=<n>])`,
  method: "DELETE", scope: CACHE_DELETE_SCOPE, allowed: [...variantFlags, "log-index"],
  path: (a) => {
    const index = a.flags.get("log-index");
    if (index !== undefined && !LOG_INDEX.test(String(index))) throw new Error("--log-index must be a non-negative integer");
    if (index !== undefined && !["repo", "tag", "mod", "sha256"].some((flag) => a.flags.has(flag)))
      return `/attestations/log/${index}`;
    return `${variantPath(a)}/attestations${index !== undefined ? `?log-index=${index}` : ""}`;
  },
});

registerAdmin(`${MOD}proxy drop repo`, {
  summary: "delete a cached repository and its releases",
  usage: `tg mod proxy drop repo ${authUsage} --repo=<owner/repo>`,
  method: "DELETE", scope: CACHE_DELETE_SCOPE, allowed: repoFlags,
  path: repoPath,
});

registerAdmin(`${MOD}proxy drop release`, {
  summary: "delete a cached release and its descendants",
  usage: `tg mod proxy drop release ${authUsage} --repo=<owner/repo> --tag=<tag>`,
  method: "DELETE", scope: CACHE_DELETE_SCOPE, allowed: [...repoFlags, "tag"],
  path: releasePath,
});

registerAdmin(`${MOD}proxy drop mod`, {
  summary: "delete a mod and its variants from a cached release",
  usage: `tg mod proxy drop mod ${authUsage} --repo=<owner/repo> --tag=<tag> --mod=<id>`,
  method: "DELETE", scope: CACHE_DELETE_SCOPE, allowed: [...repoFlags, "tag", "mod"],
  path: (a) => {
    const mod = required(a, "mod");
    if (!MOD_ID.test(mod)) throw new Error("--mod must be a valid mod ID");
    return `${releasePath(a)}/mods/${encodeURIComponent(mod)}`;
  },
});

registerAdmin(`${MOD}proxy drop variant`, {
  summary: "delete one cached variant",
  usage: `tg mod proxy drop variant ${authUsage} --repo=<owner/repo> --tag=<tag> --mod=<id> --sha256=<digest>`,
  method: "DELETE", scope: CACHE_DELETE_SCOPE, allowed: variantFlags,
  path: variantPath,
});
