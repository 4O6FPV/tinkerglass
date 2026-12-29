// SPDX-License-Identifier: AGPL-3.0-or-later
/* The mDNS packet code on hand-built packets: exits 0 and prints "ok" when every check holds. */
#include <arpa/inet.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mdns.h"
#include "tg_network_contract.h"

static int failed;
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "line %d: %s\n", __LINE__, #c); failed = 1; } } while (0)

#define ID "d87d3d"
static uint32_t ADDR;
static unsigned rd16(const uint8_t *p) { return (unsigned)p[0] << 8 | p[1]; }
static uint32_t rd32(const uint8_t *p) { return (uint32_t)rd16(p) << 16 | rd16(p + 2); }

typedef struct { uint8_t b[512]; size_t n; } pkt_t;

static void p8(pkt_t *p, unsigned v) { p->b[p->n++] = (uint8_t)v; }
static void p16(pkt_t *p, unsigned v) { p8(p, v >> 8); p8(p, v); }
static void label(pkt_t *p, const char *s) { p8(p, (unsigned)strlen(s)); memcpy(p->b + p->n, s, strlen(s)); p->n += strlen(s); }

static void header(pkt_t *p, unsigned id, unsigned flags, unsigned qd) {
    p->n = 0;
    p16(p, id);
    p16(p, flags);
    p16(p, qd);
    p16(p, 0);
    p16(p, 0);
    p16(p, 0);
}

static void question(pkt_t *p, const char *host, const char *domain, unsigned type, unsigned cls) {
    label(p, host);
    label(p, domain);
    p8(p, 0);
    p16(p, type);
    p16(p, cls);
}

static pkt_t query(const char *host, unsigned type, unsigned cls) {
    pkt_t p;
    header(&p, 0, 0, 1);
    question(&p, host, "local", type, cls);
    return p;
}

/* <a>.<b>.local */
static pkt_t sd_query(const char *a, const char *b, unsigned type, unsigned cls) {
    pkt_t p;
    header(&p, 0, 0, 1);
    label(&p, a);
    question(&p, b, "local", type, cls);
    return p;
}

static unsigned records;
static size_t answer(const pkt_t *q, int legacy, uint8_t *out, size_t cap, int *unicast) {
    records = 0;
    return mdns_answer(q->b, q->n, "tinkerglass", ID, ADDR, legacy, out, cap, unicast, &records);
}

/* the first record after the header and the echoed questions: name length, type, class, ttl, rdata */
typedef struct { size_t name; unsigned type, cls; uint32_t ttl; const uint8_t *rdata; unsigned rdlen; size_t end; } rr_t;

static rr_t record(const uint8_t *p, size_t off) {
    rr_t r;
    size_t o = off;
    while (p[o]) o += 1 + p[o];
    r.name = o + 1 - off;
    o++;
    r.type = rd16(p + o);
    r.cls = rd16(p + o + 2);
    r.ttl = rd32(p + o + 4);
    r.rdlen = rd16(p + o + 8);
    r.rdata = p + o + 10;
    r.end = o + 10 + r.rdlen;
    return r;
}

int main(void) {
    ADDR = inet_addr("192.168.4.1");
    uint8_t out[512];
    int uni;

    /* a multicast question for A: the address, with the cache-flush bit, from id 0 */
    pkt_t q = query("tinkerglass", 1, 1);
    size_t n = answer(&q, 0, out, sizeof out, &uni);
    CHECK(n > 12 && !uni);
    CHECK(rd16(out) == 0 && rd16(out + 2) == 0x8400 && rd16(out + 4) == 0 && rd16(out + 6) == 1 && rd16(out + 10) == 0);
    rr_t r = record(out, 12);
    CHECK(r.type == 1 && r.cls == 0x8001 && r.ttl == 120 && r.rdlen == 4 && !memcmp(r.rdata, &ADDR, 4) && r.end == n);
    CHECK(!memcmp(out + 12, "\x0btinkerglass\x05local\x00", 19));

    /* QU: the asker wants a unicast reply; ANY is A too; the name is case-insensitive */
    q = query("TinkerGlass", 255, 0x8001);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == n && uni);

    /* AAAA: no IPv6 address, said with an NSEC for type A only, the address alongside */
    q = query("tinkerglass", 28, 1);
    n = answer(&q, 0, out, sizeof out, &uni);
    CHECK(n && rd16(out + 6) == 1 && rd16(out + 10) == 1);
    r = record(out, 12);
    CHECK(r.type == 47 && r.rdlen == 19 + 3 && !memcmp(r.rdata + 19, "\x00\x01\x40", 3) && !memcmp(r.rdata, "\x0btinkerglass\x05local\x00", 19));
    rr_t extra = record(out, r.end);
    CHECK(extra.type == 1 && !memcmp(extra.rdata, &ADDR, 4) && extra.end == n);

    /* not ours: another name, another type, another class, a response, another opcode, a subdomain */
    q = query("other", 1, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    q = query("tinkerglass", 16, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    q = query("tinkerglass", 1, 3);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    q = query("tinkerglass", 1, 1);
    q.b[2] = 0x84;
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    q = query("tinkerglass", 1, 1);
    q.b[2] = 0x10;
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    header(&q, 0, 0, 1);
    label(&q, "a");
    question(&q, "tinkerglass", "local", 1, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    header(&q, 0, 0, 1);
    label(&q, "tinkerglass.local");
    p8(&q, 0);
    p16(&q, 1);
    p16(&q, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    header(&q, 0, 0, 1);
    label(&q, "tinkerglass");
    p8(&q, 7);
    memcpy(q.b + q.n, "local\0x", 7);
    q.n += 7;
    p8(&q, 0);
    p16(&q, 1);
    p16(&q, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    q = query("tinkerglass", 1, 1);
    CHECK(mdns_answer(q.b, q.n, "", ID, ADDR, 0, out, sizeof out, &uni, &records) == 0);

    /* two questions, the second compressed against the first ("local" at offset 12 + 6) */
    header(&q, 0, 0, 2);
    question(&q, "other", "local", 1, 1);
    label(&q, "tinkerglass");
    p8(&q, 0xc0);
    p8(&q, 12 + 6);
    p16(&q, 1);
    p16(&q, 1);
    n = answer(&q, 0, out, sizeof out, &uni);
    CHECK(n && rd16(out + 6) == 1 && record(out, 12).type == 1);

    /* QU for the address and QM for the service: other listeners need the second, so the reply is multicast */
    header(&q, 0, 0, 2);
    question(&q, "tinkerglass", "local", 1, 0x8001);
    label(&q, "_tinkerglass");
    question(&q, "_tcp", "local", 12, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) && !uni && rd16(out + 6) == 2);

    /* records that just went to the group are left out of the next reply to it, but not of a unicast one */
    q = query("tinkerglass", 1, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni));
    CHECK(mdns_answer(q.b, q.n, "tinkerglass", ID, ADDR, 0, out, sizeof out, &uni, &records) == 0);
    CHECK(mdns_answer(q.b, q.n, "tinkerglass", ID, ADDR, 1, out, sizeof out, &uni, &records));
    q = sd_query("_tinkerglass", "_tcp", 12, 1);
    CHECK(mdns_answer(q.b, q.n, "tinkerglass", ID, ADDR, 0, out, sizeof out, &uni, &records) && rd16(out + 6) == 1 && rd16(out + 10) == 2);

    /* a legacy resolver (not port 5353): unicast, its id and question echoed, no cache-flush, a short ttl */
    q = query("tinkerglass", 1, 1);
    q.b[0] = 0x12;
    q.b[1] = 0x34;
    n = answer(&q, 1, out, sizeof out, &uni);
    CHECK(n && uni && rd16(out) == 0x1234 && rd16(out + 4) == 1 && rd16(out + 6) == 1);
    CHECK(!memcmp(out + 12, q.b + 12, q.n - 12));
    r = record(out, q.n);
    CHECK(r.type == 1 && r.cls == 1 && r.ttl == 10 && !memcmp(r.rdata, &ADDR, 4));
    header(&q, 1, 0, 2);
    question(&q, "tinkerglass", "local", 1, 1);
    question(&q, "tinkerglass", "local", 1, 1);
    CHECK(answer(&q, 1, out, sizeof out, &uni) == 0);

    /* a reply that does not fit is none, not a cut one */
    q = query("tinkerglass", 1, 1);
    for (size_t cap = 0; cap < 40; cap++) CHECK(answer(&q, 0, out, cap, &uni) == 0 || cap >= 12 + 19 + 10 + 4);

    /* malformed input: every prefix of valid queries, loops and forward pointers, then noise */
    header(&q, 0, 0, 2);
    question(&q, "other", "local", 1, 1);
    label(&q, "tinkerglass");
    p8(&q, 0xc0);
    p8(&q, 12 + 6);
    p16(&q, 28);
    p16(&q, 1);
    for (size_t k = 0; k <= q.n; k++) {
        records = 0;
        size_t r2 = mdns_answer(q.b, k, "tinkerglass", ID, ADDR, 0, out, sizeof out, &uni, &records);
        CHECK(k == q.n ? r2 > 0 : r2 == 0);
    }
    header(&q, 0, 0, 1);
    p8(&q, 0xc0);
    p8(&q, 12);
    p16(&q, 1);
    p16(&q, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    header(&q, 0, 0, 1);
    p8(&q, 0xc0);
    p8(&q, 40);
    p16(&q, 1);
    p16(&q, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    header(&q, 0, 0, 1);
    p8(&q, 0x80);
    p16(&q, 1);
    p16(&q, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    header(&q, 0, 0, 1);
    for (int i = 0; i < 6; i++) { p8(&q, 63); memset(q.b + q.n, 'a', 63); q.n += 63; if (q.n > 400) break; }
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    unsigned seed = 1;
    for (int i = 0; i < 200000; i++) {
        uint8_t noise[300];
        size_t len = (seed = seed * 1103515245 + 12345) >> 16 & 255;
        for (size_t j = 0; j < len; j++) noise[j] = (uint8_t)((seed = seed * 1103515245 + 12345) >> 16);
        if (len > 12 && i % 2) { noise[2] &= 0x7f; noise[3] = 0; noise[4] = 0; noise[5] = 1 + (uint8_t)(i % 3); }
        records = 0;
        mdns_answer(noise, len, "tinkerglass", ID, ADDR, i % 5 == 0, out, sizeof out, &uni, &records);
    }

    /* announcements: the service's PTR, SRV and TXT and the address, or their withdrawal (ttl 0); nothing without a name */
    n = mdns_announce("tinkerglass", ID, ADDR, 120, out, sizeof out);
    static const uint8_t SERVICE[] = "\x0c_tinkerglass\x04_tcp\x05local";
    CHECK(n && rd16(out + 2) == 0x8400 && rd16(out + 6) == 4 && rd16(out + 10) == 0);
    r = record(out, 12);
    CHECK(r.type == 12 && r.cls == 1 && r.ttl == 120 && !memcmp(out + 12, SERVICE, sizeof SERVICE));
    r = record(out, r.end);
    CHECK(r.type == 33 && r.cls == 0x8001 && r.ttl == 120);
    r = record(out, r.end);
    CHECK(r.type == 16 && r.cls == 0x8001);
    r = record(out, r.end);
    CHECK(r.type == 1 && r.cls == 0x8001 && r.ttl == 120 && !memcmp(r.rdata, &ADDR, 4) && r.end == n);
    n = mdns_announce("tinkerglass", ID, ADDR, 0, out, sizeof out);
    for (size_t o = 12, i = 0; n && i < 4; i++) {
        r = record(out, o);
        CHECK(r.ttl == 0);
        o = r.end;
    }
    CHECK(mdns_announce("", ID, ADDR, 120, out, sizeof out) == 0);
    CHECK(mdns_announce("tinkerglass", ID, ADDR, 120, out, 20) == 0);

    /* DNS-SD: a browse for the type gets the instance, and its SRV, TXT and the address along */
    static const uint8_t INSTANCE[] = "\x0btinkerglass\x0c_tinkerglass\x04_tcp\x05local";
    q = sd_query("_tinkerglass", "_tcp", 12, 1);
    n = answer(&q, 0, out, sizeof out, &uni);
    CHECK(n && !uni && rd16(out + 6) == 1 && rd16(out + 10) == 3);
    r = record(out, 12);
    CHECK(r.type == 12 && r.cls == 1 && r.rdlen == sizeof INSTANCE && !memcmp(r.rdata, INSTANCE, sizeof INSTANCE));
    r = record(out, r.end);
    CHECK(r.type == 33 && r.cls == 0x8001 && r.rdlen == 6 + 19 && rd16(r.rdata + 4) == 0 && !memcmp(r.rdata + 6, "\x0btinkerglass\x05local\x00", 19));
    r = record(out, r.end);
    CHECK(r.type == 16 && r.rdlen == 10 + 10 && !memcmp(r.rdata, "\x09txtvers=1\x09id=d87d3d", 20));
    r = record(out, r.end);
    CHECK(r.type == 1 && !memcmp(r.rdata, &ADDR, 4) && r.end == n);
    /* ... the same with an empty id: only txtvers */
    records = 0;
    n = mdns_answer(q.b, q.n, "tinkerglass", "", ADDR, 0, out, sizeof out, &uni, &records);
    r = record(out, record(out, record(out, 12).end).end);
    CHECK(r.type == 16 && r.rdlen == 10);
    /* a legacy browse is answered the same, unicast */
    CHECK(answer(&q, 1, out, sizeof out, &uni) && uni);
    /* ... without the additional records when they would pass 512 bytes */
    char host[64] = "";
    memset(host, 'a', 63);
    uint8_t big[2048];
    n = mdns_answer(q.b, q.n, host, ID, ADDR, 1, big, sizeof big, &uni, &records);
    CHECK(n && n <= 512 && rd16(big + 6) == 1 && rd16(big + 10) == 0 && record(big, q.n).end == n);
    /* the type enumeration lists the type */
    header(&q, 0, 0, 1);
    label(&q, "_services");
    label(&q, "_dns-sd");
    question(&q, "_udp", "local", 12, 1);
    n = answer(&q, 0, out, sizeof out, &uni);
    CHECK(n && rd16(out + 6) == 1 && rd16(out + 10) == 0);
    r = record(out, 12);
    CHECK(r.type == 12 && r.rdlen == sizeof SERVICE);
    q = sd_query("_other", "_tcp", 12, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);
    /* SRV and TXT of the instance, by name, and ANY */
    for (unsigned type = 16; type <= 255; type = type == 16 ? 33 : type == 33 ? 255 : 256) {
        header(&q, 0, 0, 1);
        label(&q, "TinkerGlass");
        label(&q, "_tinkerglass");
        question(&q, "_tcp", "local", type, 1);
        n = answer(&q, 0, out, sizeof out, &uni);
        CHECK(n && rd16(out + 6) == (type == 255 ? 2 : 1) && rd16(out + 10) == (type == 16 ? 0 : 1));
        CHECK(record(out, 12).type == (type == 16 ? 16 : 33));
    }
    header(&q, 0, 0, 1);
    label(&q, "other");
    label(&q, "_tinkerglass");
    question(&q, "_tcp", "local", 33, 1);
    CHECK(answer(&q, 0, out, sizeof out, &uni) == 0);

    CHECK(mdns_hostname_ok("tinkerglass") && mdns_hostname_ok("a") && mdns_hostname_ok("Goggles-3") && mdns_hostname_ok("3d"));
    char l63[64], l64[65];
    memset(l63, 'a', 63); l63[63] = 0;
    memset(l64, 'a', 64); l64[64] = 0;
    CHECK(mdns_hostname_ok(l63) && !mdns_hostname_ok(l64));
    const char *bad[] = { "", "-a", "a-", "a b", "a.b", "a_b", "ä", "a\n", "a/b" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) CHECK(!mdns_hostname_ok(bad[i]));

    /* ---- services of other mods ---- */
    mdns_svc_t sv[3];
    memset(sv, 0, sizeof sv);
    const char *t0[] = { "deviceid=AA:BB:CC:DD:EE:FF", "pw=false", "pk=a=b,c" }, *t1[] = { "am=AppleTV3,2" };
    struct { const char *type, *inst; unsigned port; const char **txt; int nt; } spec[] = {
        { "_airplay._tcp", "AirPlay", 7000, t0, 3 }, { "_raop._tcp", "AABBCCDDEEFF@Air Play", 7000, t1, 1 }, { "_airplay._tcp", "Other", 7001, NULL, 0 } };
    for (int i = 0; i < 3; i++) {
        snprintf(sv[i].type, sizeof sv[i].type, "%s", spec[i].type);
        snprintf(sv[i].instance, sizeof sv[i].instance, "%s", spec[i].inst);
        sv[i].port = spec[i].port;
        for (int k = 0; k < spec[i].nt; k++) {
            size_t l = strlen(spec[i].txt[k]);
            sv[i].txt[sv[i].txt_len++] = (uint8_t)l;
            memcpy(sv[i].txt + sv[i].txt_len, spec[i].txt[k], l);
            sv[i].txt_len += l;
        }
        if (!sv[i].txt_len) sv[i].txt[sv[i].txt_len++] = 0;
        CHECK(mdns_svc_ok(&sv[i]));
    }
    mdns_svc_t bad_svc = sv[0];
    strcpy(bad_svc.type, "_air.play._tcp"); CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; strcpy(bad_svc.type, "_airplay._sctp"); CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; strcpy(bad_svc.type, "airplay._tcp"); CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; strcpy(bad_svc.type, "_Airplay._tcp"); CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; strcpy(bad_svc.type, "_0123456789abcdef._tcp"); CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; strcpy(bad_svc.type, "_0123456789abcde._tcp"); CHECK(mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; bad_svc.instance[0] = 0; CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; strcpy(bad_svc.instance, "a.b"); CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; strcpy(bad_svc.instance, "a\tb"); CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; bad_svc.port = 0; CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; bad_svc.port = 65536; CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; bad_svc.txt_len = 0; CHECK(!mdns_svc_ok(&bad_svc));
    bad_svc = sv[0]; bad_svc.txt[0] = 200; CHECK(!mdns_svc_ok(&bad_svc));

    uint8_t served[MDNS_SVC_MAX] = { 0 };
    /* a browse for a type: the instance as PTR, with SRV, TXT and the address along */
    header(&q, 0, 0, 1);
    label(&q, "_raop");
    question(&q, "_tcp", "local", 12, 1);
    n = mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served);
    CHECK(n && !uni && rd16(big + 6) == 1 && rd16(big + 10) == 3 && served[1] == (1 << 1 | 1 << 2 | 1 << 3 | 1 << 4) && !served[0]);
    r = record(big, 12);
    CHECK(r.type == 12 && r.cls == 1 && r.ttl == 120);
    CHECK(!memcmp(r.rdata, "\x15" "AABBCCDDEEFF@Air Play\x05_raop\x04_tcp\x05local\x00", 1 + 21 + 6 + 5 + 6 + 1));
    rr_t srv = record(big, r.end), txt = record(big, srv.end), a = record(big, txt.end);
    CHECK(srv.type == 33 && srv.cls == 0x8001 && rd16(srv.rdata + 4) == 7000 && !memcmp(srv.rdata + 6, "\x0btinkerglass\x05local\x00", 19));
    CHECK(txt.type == 16 && txt.rdlen == sv[1].txt_len && !memcmp(txt.rdata, sv[1].txt, txt.rdlen));
    CHECK(a.type == 1 && !memcmp(a.rdata, &ADDR, 4) && a.end == n);
    /* asked again at once, the group's reply leaves out what it just sent */
    CHECK(mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served) == 0);
    /* two instances of a type: both are answers */
    memset(served, 0, sizeof served);
    header(&q, 0, 0, 1);
    label(&q, "_airplay");
    question(&q, "_tcp", "local", 12, 0x8001);
    n = mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served);
    CHECK(n && uni && rd16(big + 6) == 2 && rd16(big + 10) == 5);
    /* an instance's SRV or TXT, by its name in any case, with the address */
    header(&q, 0, 0, 1);
    label(&q, "aabbccddeeff@air play");
    label(&q, "_raop");
    question(&q, "_tcp", "local", 33, 1);
    memset(served, 0, sizeof served);
    n = mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served);
    CHECK(n && rd16(big + 6) == 1 && rd16(big + 10) == 1 && record(big, 12).type == 33 && record(big, record(big, 12).end).type == 1);
    q.n -= 4;
    p16(&q, 16); p16(&q, 1);
    memset(served, 0, sizeof served);
    n = mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served);
    CHECK(n && record(big, 12).type == 16 && record(big, 12).rdlen == sv[1].txt_len);
    /* the type enumeration lists each type once */
    header(&q, 0, 0, 1);
    label(&q, "_services");
    label(&q, "_dns-sd");
    question(&q, "_udp", "local", 12, 1);
    memset(served, 0, sizeof served);
    n = mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served);
    CHECK(n && rd16(big + 6) == 2 && rd16(big + 10) == 0);
    CHECK(record(big, 12).type == 12 && !memcmp(record(big, 12).rdata, "\x08_airplay\x04_tcp\x05local\x00", 20));
    /* legacy resolver: unicast, the question echoed, one question only */
    header(&q, 0x1234, 0, 1);
    label(&q, "_raop");
    question(&q, "_tcp", "local", 12, 1);
    memset(served, 0, sizeof served);
    n = mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 1, big, sizeof big, &uni, served);
    CHECK(n && uni && rd16(big) == 0x1234 && rd16(big + 4) == 1 && rd16(big + 6) >= 1 && n <= 512);
    /* not ours: another type, the host's own name (mdns_answer's), a response, no services */
    header(&q, 0, 0, 1);
    label(&q, "_ipp");
    question(&q, "_tcp", "local", 12, 1);
    CHECK(mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served) == 0);
    q = query("tinkerglass", 1, 1);
    CHECK(mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served) == 0);
    header(&q, 0, 0x8400, 1);
    label(&q, "_raop");
    question(&q, "_tcp", "local", 12, 1);
    CHECK(mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 3, 0, big, sizeof big, &uni, served) == 0);
    CHECK(mdns_answer_svc(q.b, q.n, "tinkerglass", ADDR, sv, 0, 0, big, sizeof big, &uni, served) == 0);
    /* announcements: PTR, SRV, TXT and A with the cache-flush bit, and ttl 0 to withdraw */
    n = mdns_announce_svc("tinkerglass", ADDR, &sv[0], 120, big, sizeof big);
    CHECK(n && rd16(big + 2) == 0x8400 && rd16(big + 6) == 4);
    r = record(big, 12);
    CHECK(r.type == 12 && r.cls == 1 && r.ttl == 120);
    srv = record(big, r.end);
    CHECK(srv.type == 33 && srv.cls == 0x8001 && rd16(srv.rdata + 4) == 7000);
    n = mdns_announce_svc("tinkerglass", ADDR, &sv[0], 0, big, sizeof big);
    CHECK(n && record(big, 12).ttl == 0 && record(big, record(big, 12).end).ttl == 0);
    CHECK(mdns_announce_svc("tinkerglass", ADDR, &sv[0], 120, big, 40) == 0);

    if (!failed) puts("ok");
    return failed;
}
