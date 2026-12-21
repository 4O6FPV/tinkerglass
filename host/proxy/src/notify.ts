export type AnnouncementKind = "new-mod" | "new-version" | "trusted";

export interface Announcement {
  kind: AnnouncementKind;
  /** `owner/repo` */
  repo: string;
  url: string;
  modId: string;
  tag: string;
  name: string;
  summary?: string;
  trust: string;
}

export interface Notifier {
  send(announcement: Announcement): void;
  /** resolves once everything sent so far was delivered or given up on */
  idle(): Promise<void>;
}

/** Discord's own hosts only: the URL carries a secret and must not make the proxy fetch anything else. */
const WEBHOOK_URL = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+(?:\?[\w=&-]*)?$/;

export const isDiscordWebhookUrl = (value: string): boolean => WEBHOOK_URL.test(value);

const COLORS: Record<AnnouncementKind, number> = { "new-mod": 0x2ecc71, "new-version": 0x3498db, trusted: 0xf1c40f };
const SEND_TIMEOUT_MS = 10_000;
const MAX_RETRY_MS = 10_000;

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
/** Manifest text is the mod author's; keep it from becoming links, mentions or formatting. */
const plain = (text: string) => text.replace(/[\\*_~|`>[\]()#@<:]/g, "\\$&");

export function discordMessage(a: Announcement, at: string): unknown {
  const title = {
    "new-mod": `🆕 New mod ${a.modId}`,
    "new-version": `📦 ${a.modId} ${a.tag}`,
    trusted: `🛡️ ${a.modId} ${a.tag} is now trusted`,
  }[a.kind];
  return {
    username: "Tinkerglass mod proxy",
    allowed_mentions: { parse: [] },
    embeds: [{
      title: clip(plain(title), 256),
      url: a.url,
      ...(a.summary ? { description: clip(plain(a.summary), 4096) } : {}),
      color: COLORS[a.kind],
      timestamp: at,
      fields: [
        { name: "Repository", value: clip(plain(a.repo), 1024), inline: true },
        { name: "Mod", value: clip(plain(`${a.name} (${a.modId})`), 1024), inline: true },
        { name: "Version", value: clip(plain(a.tag), 1024), inline: true },
        { name: "Trust", value: clip(plain(a.trust), 1024) },
      ],
    }],
  };
}

export function discordNotifier(options: {
  url: string; fetch: typeof fetch; now: () => number; log: (line: string) => void;
}): Notifier {
  const { url, now, log } = options;
  let chain: Promise<void> = Promise.resolve();

  async function post(announcement: Announcement) {
    const body = JSON.stringify(discordMessage(announcement, new Date(now()).toISOString()));
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await options.fetch(url, {
        method: "POST", headers: { "content-type": "application/json" }, body,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (res.ok) return;
      const wait = Number(res.headers.get("retry-after")) * 1000;
      if (res.status === 429 && attempt === 0 && wait >= 0 && wait <= MAX_RETRY_MS) {
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
        continue;
      }
      throw new Error(`HTTP ${res.status}`);
    }
  }

  return {
    send(announcement) {
      // one at a time, in order; the webhook URL is a secret and never goes into the log
      chain = chain.then(() => post(announcement)).catch((error) =>
        log(`discord ${announcement.kind} ${announcement.repo} ${announcement.modId}@${announcement.tag}: ${error instanceof Error ? error.message : error}`));
    },
    idle: () => chain,
  };
}
