// Screenshots scaled down for the catalogue's cards, made on demand and kept in the store like the other blobs.
// Needs the optional `sharp`; without it, or for an image it should not or cannot scale, the original serves.
import type { ReleaseImageRow, Store } from "./store.ts";

export const THUMBNAIL_WIDTH = 640;
// no SVG (it would be rendered here) and no GIF (it may be animated)
const SCALED = new Set(["image/avif", "image/jpeg", "image/png", "image/webp"]);

/** null: this image stays as it is; undefined: nothing can be scaled here, so nothing to remember. */
async function scale(original: Uint8Array): Promise<Uint8Array | null | undefined> {
  const sharp = await import("sharp").then((module) => module.default, () => undefined);
  if (!sharp) return undefined;
  try {
    const image = sharp(original, { limitInputPixels: 40_000_000 });
    if (((await image.metadata()).pages ?? 1) > 1) return null;
    // the metadata is dropped, so the EXIF orientation has to be applied to the pixels
    const data = await image.autoOrient().resize({ width: THUMBNAIL_WIDTH, withoutEnlargement: true })
      .webp({ quality: 80 }).toBuffer();
    return data.length < original.length ? data : null;
  } catch { return null; }
}

/** The stored thumbnail of a screenshot, made first if there is none; undefined: serve the original. */
export function thumbnails(store: Store) {
  const making = new Map<string, Promise<void>>();
  const stored = async (source: string): Promise<{ sha256: string | null; size: number } | undefined> => {
    const known = store.thumbnail(source, THUMBNAIL_WIDTH);
    if (!known?.sha256) return known;
    const file = await store.openBlob(known.sha256);
    await file?.close();
    return file && known;   // a lost or damaged blob is made again
  };
  const make = async ({ sha256, size }: ReleaseImageRow) => {
    try {
      const file = await store.openBlob(sha256);
      if (!file) return;
      try {
        const data = await scale((await file.read(Buffer.alloc(size), 0, size, 0)).buffer);
        if (data !== undefined) store.saveThumbnail(sha256, THUMBNAIL_WIDTH, data);
      } finally { await file.close(); }
    } catch { /* a full disk and the like: the original serves, and the next request tries again */ }
  };
  // one at a time: decoding is the proxy's largest use of memory and processor
  let queue = Promise.resolve();
  return async (row: ReleaseImageRow): Promise<{ sha256: string; size: number; media_type: string } | undefined> => {
    if (!SCALED.has(row.media_type)) return undefined;
    let known = await stored(row.sha256);
    if (!known) {
      let pending = making.get(row.sha256);
      if (!pending) {
        making.set(row.sha256, pending = queue.then(() => make(row)).finally(() => making.delete(row.sha256)));
        queue = pending;
      }
      await pending;
      known = await stored(row.sha256);
    }
    return known?.sha256 ? { sha256: known.sha256, size: known.size, media_type: "image/webp" } : undefined;
  };
}
