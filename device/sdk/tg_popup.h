/*
 * tg_popup.h — the popup frame file shared by tg_ui (the app writes) and core.display (the UI
 * shows it): run/display/popup, a tg_popup_hdr and then w x h premultiplied BGRA pixels. The
 * overlay card (run/display/overlay: always on, never takes a key) uses the same format.
 *
 * One writer, one reader, no lock between them: the sequence number is a seqlock. The writer
 * makes it odd while it changes pixels and even again when the frame is complete; a reader
 * copies only while it is even and checks it did not move meanwhile. Each frame also names the
 * part that changed since the previous frame (dirty), so a reader that has the previous frame
 * copies and redraws only that part; one that missed a frame copies everything.
 *
 * Header-only so a host test can drive both sides. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_POPUP_H
#define TG_POPUP_H

#include <stdint.h>
#include <string.h>

#define TG_POPUP_MAGIC 0x32504754u   /* "TGP2" */

typedef struct {
    uint32_t magic;
    uint32_t seq;                    /* 0: no frame yet; odd: being written; even: complete */
    int32_t x, y, w, h;              /* the card on the screen */
    int32_t dx0, dy0, dx1, dy1;      /* changed since the previous frame (card coordinates, x1/y1
                                        exclusive; empty when dx1 <= dx0) */
} tg_popup_hdr;

typedef struct { int x0, y0, x1, y1; } tg_popup_rect;

static inline uint32_t *tg_popup_pixels(tg_popup_hdr *h) { return (uint32_t *)(h + 1); }

/* Writer: an opaque row, which needs no premultiplying: compared in blocks and copied as it is.
 * Returns 0 when the row has a translucent pixel; else 1, with the changed columns in lo..hi
 * (lo -1: none). */
static inline int tg_popup_row_opaque(uint32_t *d, const uint32_t *s, int w, int first, int *lo, int *hi) {
    enum { BLOCK = 64 };
    uint32_t all = 0xffffffffu;
    for (int x = 0; x < w; x++) all &= s[x];
    if (all >> 24 != 255) return 0;
    int a = 0, b = w;
    if (!first) {
        while (a + BLOCK <= b && !memcmp(d + a, s + a, BLOCK * 4)) a += BLOCK;
        while (a < b && d[a] == s[a]) a++;
        while (b - BLOCK >= a && !memcmp(d + b - BLOCK, s + b - BLOCK, BLOCK * 4)) b -= BLOCK;
        while (b > a && d[b - 1] == s[b - 1]) b--;
    }
    *lo = a < b ? a : -1;
    *hi = b - 1;
    if (a < b) memcpy(d + a, s + a, (size_t)(b - a) * 4);
    return 1;
}

/* Writer: publish the card from `card`, its first pixel, `stride` pixels per line; straight alpha
 * is premultiplied here, `premultiplied` pixels are taken as they are. Only pixels that differ
 * from the previous frame are written; a frame without changes is not published. Returns 1
 * published, 0 nothing changed. */
static inline int tg_popup_write_card(tg_popup_hdr *h, const uint32_t *card, int stride, int premultiplied) {
    uint32_t seq = __atomic_load_n(&h->seq, __ATOMIC_RELAXED);
    int first = seq == 0;
    __atomic_store_n(&h->seq, seq + 1, __ATOMIC_RELAXED);
    __atomic_thread_fence(__ATOMIC_RELEASE);
    int x0 = h->w, y0 = h->h, x1 = 0, y1 = 0;
    uint32_t *o = tg_popup_pixels(h);
    for (int y = 0; y < h->h; y++) {
        const uint32_t *s = card + (size_t)y * stride;
        uint32_t *d = o + (size_t)y * h->w;
        int lo = -1, hi = -1;
        int opaque = tg_popup_row_opaque(d, s, h->w, first, &lo, &hi);
        for (int x = 0; !opaque && x < h->w; x++) {
            uint32_t p = s[x], a = p >> 24;
            if (a != 255 && !premultiplied) {
                uint32_t r = (((p >> 16) & 255) * a + 127) / 255, g = (((p >> 8) & 255) * a + 127) / 255,
                         b = ((p & 255) * a + 127) / 255;
                p = a << 24 | r << 16 | g << 8 | b;
            }
            if (!first && d[x] == p) continue;
            d[x] = p;
            if (lo < 0) lo = x;
            hi = x;
        }
        if (lo < 0) continue;
        if (lo < x0) x0 = lo;
        if (hi + 1 > x1) x1 = hi + 1;
        if (y < y0) y0 = y;
        y1 = y + 1;
    }
    if (x1 <= x0) {                  /* nothing changed: the previous frame stands */
        __atomic_store_n(&h->seq, seq, __ATOMIC_RELEASE);
        return 0;
    }
    h->dx0 = x0; h->dy0 = y0; h->dx1 = x1; h->dy1 = y1;
    uint32_t next = seq + 2;
    if (next == 0) next = 2;         /* 0 means "no frame" */
    __atomic_store_n(&h->seq, next, __ATOMIC_RELEASE);
    return 1;
}

/* Writer: the card (w x h at the header's place) out of a canvas of the screen, straight alpha */
static inline int tg_popup_write(tg_popup_hdr *h, const uint32_t *canvas, int stride) {
    return tg_popup_write_card(h, canvas + (size_t)h->y * stride + h->x, stride, 0);
}

/* Reader, before copying: the frame's sequence number if a complete one is there (0 if not). */
static inline uint32_t tg_popup_begin(const tg_popup_hdr *h) {
    uint32_t s = __atomic_load_n(&h->seq, __ATOMIC_ACQUIRE);
    return (s & 1) ? 0 : s;
}

/* Reader: what to copy for frame `seq` when the reader has frame `have` (0: nothing usable).
 * Only the dirty part when `seq` is the very next frame, else the whole card. */
static inline tg_popup_rect tg_popup_area(const tg_popup_hdr *h, uint32_t seq, uint32_t have) {
    uint32_t next = have + 2 ? have + 2 : 2;
    if (have && seq == next && h->dx1 > h->dx0 && h->dy1 > h->dy0 && h->dx0 >= 0 && h->dy0 >= 0 &&
        h->dx1 <= h->w && h->dy1 <= h->h)
        return (tg_popup_rect){ h->dx0, h->dy0, h->dx1, h->dy1 };
    return (tg_popup_rect){ 0, 0, h->w, h->h };
}

/* Reader, after copying: 1 if the frame did not change meanwhile (the copy is good). */
static inline int tg_popup_end(const tg_popup_hdr *h, uint32_t seq) {
    __atomic_thread_fence(__ATOMIC_ACQUIRE);
    return __atomic_load_n(&h->seq, __ATOMIC_RELAXED) == seq;
}

#endif /* TG_POPUP_H */
