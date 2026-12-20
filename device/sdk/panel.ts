import device from "../../contract/device.json" with { type: "json" };

export interface PanelManifest {
  id: string;
  name: string;
  version: string;
  config?: Record<string, { type: string; label: string; default: unknown; options?: string[]; help?: string }>;
  data?: Record<string, { label: string; accept: string; max_kb: number }>;
}

/** A screen capture the app made for this panel (a sandboxed panel may not ask the browser itself). */
export interface PanelCapture {
  /** The captured frames; the oldest are dropped when the reader is slow. Close each frame. Closes when the capture ends. */
  frames: ReadableStream<VideoFrame>;
  /** The capture track's frame rate setting. */
  frameRate: number | null;
  stop(): Promise<void>;
}

export interface PanelClient {
  manifest: PanelManifest;
  asset(path: string): Promise<Uint8Array>;
  status(): Promise<{ installed: boolean; version: string; running: boolean }>;
  getConfig(): Promise<Record<string, string>>;
  setConfig(values: Record<string, string>): Promise<void>;
  readData(slot: string): Promise<Uint8Array | null>;
  writeData(slot: string, bytes: Uint8Array): Promise<void>;
  removeData(slot: string): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  getPreference(key: string): Promise<string | null>;
  setPreference(key: string, value: string): Promise<void>;
  restart(): Promise<void>;
  requestRestart(): Promise<boolean>;
  /** The started app's pid: pass it to `stream.open` to reach that instance only. */
  launch(index: number, args?: string[]): Promise<{ pid: number }>;
  stream: {
    /** `pid`: only the process a `launch` returned may answer (not an older instance). */
    open(opts?: { pid?: number }): Promise<void>;
    send(bytes: Uint8Array): Promise<void>;
    recv(): Promise<Uint8Array>;
    close(): Promise<void>;
  };
  capture: {
    /** Asks the browser to share a screen or window (call it from a click); one capture at a time. */
    start(opts: { fps: number; width: number; height: number }): Promise<PanelCapture>;
  };
  close(): void;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Frames from the app: at most two wait for the reader, the oldest is dropped first. */
class CaptureQueue {
  readonly frames: ReadableStream<VideoFrame>;
  private waiting: VideoFrame[] = [];
  private ended = false;
  private wake: (() => void) | null = null;

  constructor(private readonly onend: () => void) {
    this.frames = new ReadableStream<VideoFrame>({
      pull: async (controller) => {
        while (!this.waiting.length && !this.ended) await new Promise<void>((resolve) => { this.wake = resolve; });
        const frame = this.waiting.shift();
        if (frame) controller.enqueue(frame); else controller.close();
      },
      cancel: () => this.end(true),
    }, { highWaterMark: 0 });
  }

  push(frame: VideoFrame): void {
    if (this.ended) { frame.close(); return; }
    this.waiting.push(frame);
    while (this.waiting.length > 2) this.waiting.shift()!.close();
    this.wake?.();
  }

  /** The capture is over; frames already queued are still delivered unless `discard`. */
  end(discard = false): void {
    if (discard) { for (const frame of this.waiting.splice(0)) frame.close(); }
    if (!this.ended) { this.ended = true; this.onend(); }
    this.wake?.();
  }

  /** Over without telling the app: its start request failed. */
  drop(): void {
    this.ended = true;
    for (const frame of this.waiting.splice(0)) frame.close();
    this.wake?.();
  }
}

/** Connect from the panel's sandbox; the host validates requests. */
export function connectPanel(): Promise<PanelClient> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener("message", init);
      reject(new Error("panel host did not connect"));
    }, 15_000);
    function init(event: MessageEvent<unknown>) {
      if (event.source !== window.parent || !record(event.data) ||
          event.data.type !== "tinkerglass-panel" || event.data.version !== 1 ||
          !record(event.data.manifest) || event.ports.length !== 1) return;
      const m = event.data.manifest;
      if (typeof m.id !== "string" || typeof m.name !== "string" || typeof m.version !== "string") {
        clearTimeout(timer);
        window.removeEventListener("message", init);
        reject(new Error("invalid panel manifest"));
        return;
      }
      const manifest: PanelManifest = { id: m.id, name: m.name, version: m.version };
      if (record(m.config)) {
        manifest.config = {};
        for (const [key, field] of Object.entries(m.config)) {
          if (!record(field) || typeof field.type !== "string" || typeof field.label !== "string") continue;
          const options = Array.isArray(field.options) && field.options.every((option) => typeof option === "string")
            ? field.options : undefined;
          manifest.config[key] = {
            type: field.type, label: field.label, default: field.default, options,
            ...(typeof field.help === "string" ? { help: field.help } : {}),
          };
        }
      }
      if (record(m.data)) {
        manifest.data = {};
        for (const [key, slot] of Object.entries(m.data)) {
          if (record(slot) && typeof slot.label === "string" && typeof slot.accept === "string" && typeof slot.max_kb === "number")
            manifest.data[key] = { label: slot.label, accept: slot.accept, max_kb: slot.max_kb };
        }
      }
      clearTimeout(timer);
      window.removeEventListener("message", init);
      const port = event.ports[0];
      let next = 1, closed = false;
      const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
      let capture: CaptureQueue | null = null;
      const close = () => {
        if (closed) return;
        closed = true;
        try { port.postMessage({ version: 1, id: next++, method: "panel.close", params: {} }); }
        catch (error) { console.error("panel close notification failed", error); }
        port.close();
        window.removeEventListener("pagehide", close);
        for (const request of pending.values()) request.reject(new Error("panel connection closed"));
        pending.clear();
        capture?.end();
      };
      port.onmessageerror = close;
      port.onmessage = (reply: MessageEvent<unknown>) => {
        const data = reply.data;
        if (record(data) && data.version === 1 && typeof data.event === "string") {
          if (data.event === "capture.frame" && typeof VideoFrame !== "undefined" && data.frame instanceof VideoFrame) {
            if (capture) capture.push(data.frame);
            else data.frame.close();
          } else if (data.event === "capture.end") capture?.end();
          return;
        }
        if (!record(data) || data.version !== 1 || typeof data.id !== "number") return;
        const request = pending.get(data.id);
        if (!request) return;
        pending.delete(data.id);
        if (data.ok === true) request.resolve(data.result);
        else request.reject(new Error(typeof data.error === "string" ? data.error : "panel request failed"));
      };
      port.start();
      window.addEventListener("pagehide", close, { once: true });
      const request = (method: string, params: Record<string, unknown> = {}, transfer: Transferable[] = []): Promise<unknown> => {
        if (closed) return Promise.reject(new Error("panel connection closed"));
        if (pending.size >= 8) return Promise.reject(new Error("too many pending panel requests"));
        const id = next++;
        return new Promise((ok, fail) => {
          pending.set(id, { resolve: ok, reject: fail });
          try { port.postMessage({ version: 1, id, method, params }, transfer); }
          catch (error) { pending.delete(id); fail(error); }
        });
      };
      const bytes = async (method: string, params: Record<string, unknown> = {}): Promise<Uint8Array> => {
        const value = await request(method, params);
        if (!(value instanceof Uint8Array)) throw new Error("invalid panel byte response");
        return value;
      };
      const done = async (method: string, params: Record<string, unknown> = {}, transfer: Transferable[] = []) => {
        await request(method, params, transfer);
      };
      const sendBytes = (method: string, data: Uint8Array, params: Record<string, unknown> = {}) => {
        const copy = new Uint8Array(data);
        return done(method, { ...params, bytes: copy }, [copy.buffer]);
      };
      resolve({
        manifest,
        asset: (path) => bytes("asset.get", { path }),
        status: async () => {
          const value = await request("status.get");
          if (!record(value) || typeof value.installed !== "boolean" ||
              typeof value.version !== "string" || typeof value.running !== "boolean")
            throw new Error("invalid panel status response");
          return { installed: value.installed, version: value.version, running: value.running };
        },
        getConfig: async () => {
          const value = await request("config.get");
          if (!record(value) || Object.values(value).some((item) => typeof item !== "string"))
            throw new Error("invalid panel config response");
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
        },
        setConfig: (values) => done("config.set", { values }),
        readData: async (slot) => {
          const value = await request("data.get", { slot });
          if (value !== null && !(value instanceof Uint8Array)) throw new Error("invalid panel data response");
          return value;
        },
        writeData: (slot, data) => sendBytes("data.set", data, { slot }),
        removeData: (slot) => done("data.remove", { slot }),
        readFile: (path) => bytes("file.get", { path }),
        getPreference: async (key) => {
          const value = await request("preference.get", { key });
          if (value !== null && typeof value !== "string") throw new Error("invalid panel preference response");
          return value;
        },
        setPreference: (key, value) => done("preference.set", { key, value }),
        restart: () => done("restart.request"),
        requestRestart: async () => {
          const value = await request("restart.request");
          if (typeof value !== "boolean") throw new Error("app does not report restart confirmation; update the app");
          return value;
        },
        launch: async (index, args = []) => {
          const value = await request("launch", { index, args });
          // an app before this answer has none: 0, as a stream without a pid
          return { pid: record(value) && typeof value.pid === "number" ? value.pid : 0 };
        },
        stream: {
          open: (opts = {}) => done("stream.open", opts.pid ? { pid: opts.pid } : {}),
          send: (data) => sendBytes("stream.send", data),
          recv: () => bytes("stream.recv"),
          close: () => done("stream.close"),
        },
        capture: {
          start: async (opts) => {
            if (capture) throw new Error("capture already running");
            const queue = new CaptureQueue(() => {
              if (capture === queue) capture = null;
              if (!closed) void request("capture.stop").catch(() => {});
            });
            capture = queue;
            try {
              const value = await request("capture.start", opts);
              if (!record(value)) throw new Error("invalid panel capture response");
              return {
                frames: queue.frames,
                frameRate: typeof value.frameRate === "number" ? value.frameRate : null,
                stop: async () => { queue.end(true); },
              };
            } catch (e) {
              if (capture === queue) capture = null;
              queue.drop();
              throw e;
            }
          },
        },
        close,
      });
    }
    window.addEventListener("message", init);
  });
}
export const panelLimits = {
  screencastRecordBytes: device.limits.screencast_record_max,
  liveviewFirstFrameMs: device.liveview_clean.first_frame_ms,
};
export const panelPaths = {
  stockBackground: device.paths.stock_background,
};
