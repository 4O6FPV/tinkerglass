// SPDX-License-Identifier: AGPL-3.0-or-later
/* The responder process: one UDP socket on the mDNS port, a membership of the group on every interface that has
 * an IPv4 address, and for each of them an announcement of <hostname>.local with that interface's own address.
 * The interfaces are rescanned every tick_ms and at once when the kernel reports a link or address change
 * (netlink, Linux); the hostname is read from the mod's config file on every tick, so a change applies live. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <limits.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <linux/netlink.h>
#include <linux/rtnetlink.h>
#endif

#include "mdns.h"
#include "tg_contract.h"
#include "tg_network_contract.h"
#include "tg_status.h"

#define MAX_IFACES 16
#define SVC_KINDS 5        /* the bits of mdns_answer_svc's served[]: enumeration, PTR, SRV, TXT, A */
#define PACKET_MAX 2048
#define CONFIG_MAX 8192

typedef struct {
    char name[IFNAMSIZ];
    unsigned idx;
    uint32_t addr, mask;        /* network byte order */
    int joined;                 /* member of the group on this interface */
    int join_failed;            /* the failure to join is logged once */
    int send_failed;            /* so is the failure to announce, until one goes out */
    int sent;                   /* announcements sent for the current name and address */
    long long next;             /* when the next one is due, 0 for none */
    long long replied[MDNS_RECORDS];    /* when a reply to the group last had each record */
    int svc_sent[MDNS_SVC_MAX];         /* the same for each service of other mods (g_svc) */
    long long svc_next[MDNS_SVC_MAX];
    long long svc_replied[MDNS_SVC_MAX][SVC_KINDS];
} iface_t;

static iface_t g_if[MAX_IFACES];
static int g_n;
static mdns_svc_t g_svc[MDNS_SVC_MAX];                              /* the services of other mods, by file name */
static char g_svc_file[MDNS_SVC_MAX][TG_MDNS_SERVICE_FILE_NAME_MAX + 1];
static int g_nsvc;
static char g_host[TG_MDNS_HOSTNAME_MAX + 1];
static int g_sock = -1, g_nl = -1, g_sig[2] = { -1, -1 };
static volatile sig_atomic_t g_stop;
static volatile sig_atomic_t g_held;    /* started for mods, not by the user's switch: ends with the last holder */
static FILE *g_log;
static int g_foreground;
static size_t g_logged;
static char g_state[1024];
static char g_id[5];
static char g_default[TG_MDNS_HOSTNAME_MAX + 1];

/* the host test (TG_MDNS_HOST_TEST): another port, and the loopback interface counts */
#ifdef TG_MDNS_HOST_TEST
static int test_port(void) {
    const char *p = getenv("TG_MDNS_PORT");
    return p && *p ? atoi(p) : TG_MDNS_PORT;
}
static int test_loopback(void) {
    const char *p = getenv("TG_MDNS_LOOPBACK");
    return p && *p;
}
static const char *mac_file(void) { return getenv("TG_MDNS_MAC_FILE"); }
#else
static int test_port(void) { return TG_MDNS_PORT; }
static int test_loopback(void) { return 0; }
static const char *mac_file(void) { return TG_MDNS_MAC_FILE; }
#endif

void mdns_run_path(char *out, size_t n, const char *name) {
    const char *dir = getenv("TG_RUN_DIR");
    if (dir && *dir) snprintf(out, n, "%s/%s", dir, name);
    else snprintf(out, n, "%s/" TG_NETWORK_MOD "/%s", TG_PATH_RUN, name);
}

static long long now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...) {
    char b[256];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(b, sizeof b, fmt, ap);
    va_end(ap);
    if (g_foreground) fprintf(stderr, "network_mdns: %s\n", b);
    if (!g_log || g_logged >= TG_MDNS_LOG_MAX_BYTES) return;
    char line[320];
    int k = snprintf(line, sizeof line, "%lld %s\n", (long long)time(NULL), b);
    if (k < 0 || g_logged + (size_t)k > TG_MDNS_LOG_MAX_BYTES) {
        k = snprintf(line, sizeof line, "%lld log full, no more lines\n", (long long)time(NULL));
        g_logged = TG_MDNS_LOG_MAX_BYTES;
    } else {
        g_logged += (size_t)k;
    }
    fputs(line, g_log);
    fflush(g_log);
}

static void on_signal(int sig) {
    (void)sig;
    int e = errno;
    g_stop = 1;
    if (write(g_sig[1], "x", 1) < 0) {}
    errno = e;
}

/* the user's switch on while mods hold it: it is the user's from here on */
static void on_keep(int sig) {
    (void)sig;
    int e = errno;
    g_held = 0;
    if (write(g_sig[1], "k", 1) < 0) {}
    errno = e;
}

/* key's value in key=value text (the first line of it); 1 when there */
static int cfg_value(const char *text, const char *key, char *out, size_t n) {
    size_t kl = strlen(key);
    for (const char *l = text; *l;) {
        if (!strncmp(l, key, kl) && l[kl] == '=') {
            size_t len = strcspn(l + kl + 1, "\r\n");
            if (len >= n) len = n - 1;
            memcpy(out, l + kl + 1, len);
            out[len] = 0;
            return 1;
        }
        const char *nl = strchr(l, '\n');
        if (!nl) break;
        l = nl + 1;
    }
    return 0;
}

static ssize_t read_bytes(const char *path, void *b, size_t n) {
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return -1;
    ssize_t r = read(fd, b, n);
    close(fd);
    return r;
}

/* The id that tells goggles apart: the end of the Wi-Fi MAC, from DJI's copy because wlan0 exists only once the
 * driver is loaded. A saved id wins, so the name stays; without a MAC a random one is saved. */
static void identify(void) {
    char path[256], saved[6] = "";
    unsigned char mac[6] = { 0 };
    const char *dir = getenv("TG_DATA_DIR");
    if (dir && *dir) snprintf(path, sizeof path, "%s/" TG_MDNS_ID_FILE, dir);
    else snprintf(path, sizeof path, "%s/" TG_NETWORK_MOD "/" TG_MDNS_ID_FILE, TG_PATH_DATA);
    ssize_t n = read_bytes(path, saved, sizeof saved - 1);
    if (n >= 4 && strspn(saved, "0123456789abcdef") == 4 && (!saved[4] || saved[4] == '\n')) {
        snprintf(g_id, sizeof g_id, "%.4s", saved);
    } else {
        int random = read_bytes(mac_file(), mac, sizeof mac) != (ssize_t)sizeof mac && getentropy(mac, sizeof mac) == 0;
        snprintf(g_id, sizeof g_id, "%02x%02x", mac[4], mac[5]);
        if (random && tg_status_store(path, g_id) < 0) say("cannot save the random id in %s: %s", path, strerror(errno));
    }
    snprintf(g_default, sizeof g_default, "%s-%s", TG_MDNS_HOSTNAME_PREFIX, g_id);
}

/* The hostname setting: missing, auto or malformed is the default name, empty is none (the responder idles). -1
 * when the file cannot be read now: the name stays as it is. */
static int read_hostname(char *out, size_t n) {
    char path[256], text[CONFIG_MAX], v[TG_MDNS_HOSTNAME_MAX + 2];
    const char *env = getenv("TG_CONFIG_FILE");
    if (env && *env) snprintf(path, sizeof path, "%s", env);
    else snprintf(path, sizeof path, "%s/" TG_NETWORK_CONFIG, TG_PATH_CONFIG);
    snprintf(out, n, "%s", g_default);
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return errno == ENOENT ? 0 : -1;
    ssize_t r = read(fd, text, sizeof text - 1);
    close(fd);
    if (r < 0 || (size_t)r == sizeof text - 1) return -1;
    text[r] = 0;
    if (cfg_value(text, "hostname", v, sizeof v)) {
        if (!*v) out[0] = 0;
        else if (strcmp(v, TG_MDNS_HOSTNAME_AUTO) && mdns_hostname_ok(v)) snprintf(out, n, "%s", v);
    }
    return 0;
}

static int fd_flags(int fd) {
    return fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 && fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) == 0 ? 0 : -1;
}

static int sock_open(char *err, size_t n) {
    int s = socket(AF_INET, SOCK_DGRAM, 0), on = 1, off = 0, ttl = 255;
    if (s < 0 || fd_flags(s) < 0) {
        snprintf(err, n, "cannot open a socket: %s", strerror(errno));
        return -1;
    }
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons((uint16_t)test_port()) };
    /* other responders (Avahi, a PC Display bridge) may hold the port too */
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
#ifdef SO_REUSEPORT
    setsockopt(s, SOL_SOCKET, SO_REUSEPORT, &on, sizeof on);
#endif
    setsockopt(s, IPPROTO_IP, IP_MULTICAST_TTL, &ttl, sizeof ttl);
    setsockopt(s, IPPROTO_IP, IP_MULTICAST_LOOP, &off, sizeof off);
    if (setsockopt(s, IPPROTO_IP, IP_PKTINFO, &on, sizeof on) < 0 || bind(s, (struct sockaddr *)&a, sizeof a) < 0) {
        snprintf(err, n, "cannot listen on UDP port %d: %s", test_port(), strerror(errno));
        close(s);
        return -1;
    }
    return s;
}

/* the kernel's word that a link or an address changed; -1 where there is none */
static int netlink_open(void) {
#ifdef __linux__
    int s = socket(AF_NETLINK, SOCK_RAW, NETLINK_ROUTE);
    if (s < 0) return -1;
    struct sockaddr_nl a = { .nl_family = AF_NETLINK, .nl_groups = RTMGRP_LINK | RTMGRP_IPV4_IFADDR };
    if (fd_flags(s) < 0 || bind(s, (struct sockaddr *)&a, sizeof a) < 0) {
        close(s);
        return -1;
    }
    return s;
#else
    return -1;
#endif
}

static int netlink_drain(void) {
    int got = 0;
    char b[4096];
    for (;;) {
        ssize_t r = recv(g_nl, b, sizeof b, MSG_DONTWAIT);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0 && errno != EAGAIN) got = 1;      /* ENOBUFS: events were lost, scan anyway */
        if (r <= 0) return got;
        got = 1;
    }
}

/* The interfaces to answer on: up, running, multicast-capable, not loopback, with an IPv4 address (the first). */
static int scan(iface_t *out, int max) {
    struct ifaddrs *all;
    if (getifaddrs(&all) < 0) return -1;
    int n = 0;
    for (const struct ifaddrs *a = all; a && n < max; a = a->ifa_next) {
        if (!a->ifa_addr || a->ifa_addr->sa_family != AF_INET || !a->ifa_netmask) continue;
        unsigned fl = a->ifa_flags;
        int lo = fl & IFF_LOOPBACK;
        if (!(fl & IFF_UP) || !(fl & IFF_RUNNING) || (lo ? !test_loopback() : !(fl & IFF_MULTICAST))) continue;
        uint32_t addr = ((const struct sockaddr_in *)a->ifa_addr)->sin_addr.s_addr;
        unsigned idx = if_nametoindex(a->ifa_name);
        if (!addr || !idx) continue;
        int seen = 0;
        for (int i = 0; i < n; i++) seen |= !strcmp(out[i].name, a->ifa_name);
        if (seen) continue;
        iface_t *f = &out[n++];
        memset(f, 0, sizeof *f);
        snprintf(f->name, sizeof f->name, "%s", a->ifa_name);
        f->idx = idx;
        f->addr = addr;
        f->mask = ((const struct sockaddr_in *)a->ifa_netmask)->sin_addr.s_addr;
    }
    freeifaddrs(all);
    return n;
}

static int send_group(const iface_t *f, const uint8_t *p, size_t n) {
    /* by index: a withdrawn address is no longer local, and a failed selection must not send on the last interface */
    struct ip_mreqn sel = { .imr_ifindex = (int)f->idx };
    struct sockaddr_in to = { .sin_family = AF_INET, .sin_port = htons((uint16_t)test_port()) };
    inet_pton(AF_INET, TG_MDNS_GROUP, &to.sin_addr);
    if (setsockopt(g_sock, IPPROTO_IP, IP_MULTICAST_IF, &sel, sizeof sel) < 0) return -1;
    return sendto(g_sock, p, n, 0, (struct sockaddr *)&to, sizeof to) == (ssize_t)n ? 0 : -1;
}

static struct ip_mreq group_of(const iface_t *f) {
    struct ip_mreq m = { .imr_interface.s_addr = f->addr };
    inet_pton(AF_INET, TG_MDNS_GROUP, &m.imr_multiaddr);
    return m;
}

/* retried on every scan until it works */
static void join_group(iface_t *f) {
    if (f->joined) return;
    struct ip_mreq m = group_of(f);
    f->joined = setsockopt(g_sock, IPPROTO_IP, IP_ADD_MEMBERSHIP, &m, sizeof m) == 0 || errno == EADDRINUSE;
    if (!f->joined && !f->join_failed) {
        f->join_failed = 1;
        say("%s: cannot join %s: %s (still answering queries sent to it)", f->name, TG_MDNS_GROUP, strerror(errno));
    }
}

static void goodbye(const iface_t *f, const char *host) {
    uint8_t b[PACKET_MAX];
    size_t n = mdns_announce(host, g_id, f->addr, 0, b, sizeof b);
    if (n) send_group(f, b, n);
}

static void goodbye_svc(const iface_t *f, const char *host, const mdns_svc_t *s) {
    uint8_t b[PACKET_MAX];
    size_t n = mdns_announce_svc(host, f->addr, s, 0, b, sizeof b);
    if (n) send_group(f, b, n);
}

static void announce_svc(iface_t *f, int i, long long now) {
    uint8_t b[PACKET_MAX];
    size_t n = mdns_announce_svc(g_host, f->addr, &g_svc[i], TG_MDNS_TTL, b, sizeof b);
    if (n && send_group(f, b, n) < 0) {
        f->svc_next[i] = now + TG_MDNS_ANNOUNCE_MS;
        return;
    }
    f->svc_sent[i]++;
    f->svc_next[i] = f->svc_sent[i] < TG_MDNS_ANNOUNCE_COUNT ? now + TG_MDNS_ANNOUNCE_MS : 0;
}

static void announce(iface_t *f, long long now) {
    uint8_t b[PACKET_MAX];
    size_t n = mdns_announce(g_host, g_id, f->addr, TG_MDNS_TTL, b, sizeof b);
    if (n && send_group(f, b, n) < 0) {
        if (!f->send_failed) say("%s: cannot announce %s.%s: %s", f->name, g_host, TG_MDNS_DOMAIN, strerror(errno));
        f->send_failed = 1;
        f->next = now + TG_MDNS_ANNOUNCE_MS;
        return;
    }
    f->send_failed = 0;
    f->sent++;
    f->next = f->sent < TG_MDNS_ANNOUNCE_COUNT ? now + TG_MDNS_ANNOUNCE_MS : 0;
}

static void retire(iface_t *f) {
    if (g_host[0]) {
        goodbye(f, g_host);
        for (int i = 0; i < g_nsvc; i++) goodbye_svc(f, g_host, &g_svc[i]);
    }
    if (f->joined) {
        struct ip_mreq m = group_of(f);
        setsockopt(g_sock, IPPROTO_IP, IP_DROP_MEMBERSHIP, &m, sizeof m);
    }
}

static int state_publish(void) {
    char b[sizeof g_state];
    int k = tg_status_self(b, sizeof b);
    k += snprintf(b + k, sizeof b - (size_t)k, "tone=%s\nvalue=%s\n", g_host[0] ? "green" : "grey", g_host[0] ? "Announcing" : "Idle");
    if (g_held) k += snprintf(b + k, sizeof b - (size_t)k, "held=1\n");
    if (g_host[0]) k += snprintf(b + k, sizeof b - (size_t)k, "detail=%s.%s\nhostname=%s.%s\n", g_host, TG_MDNS_DOMAIN, g_host, TG_MDNS_DOMAIN);
    for (int i = 0; i < g_nsvc && (size_t)k < sizeof b; i++)
        k += snprintf(b + k, sizeof b - (size_t)k, "service=%s\t%s\t%u\n", g_svc[i].type, g_svc[i].instance, g_svc[i].port);
    for (int i = 0; i < g_n && (size_t)k < sizeof b; i++) {
        char ip[INET_ADDRSTRLEN];
        inet_ntop(AF_INET, &g_if[i].addr, ip, sizeof ip);
        k += snprintf(b + k, sizeof b - (size_t)k, "interface=%s\t%s\n", g_if[i].name, ip);
    }
    if (!strcmp(b, g_state)) return 0;
    char path[256];
    mdns_run_path(path, sizeof path, TG_MDNS_STATE_FILE);
    if (tg_status_store(path, b) < 0) {
        say("cannot write %s: %s", path, strerror(errno));
        return -1;
    }
    snprintf(g_state, sizeof g_state, "%s", b);
    return 0;
}

static void apply_host(const char *host, long long now) {
    if (!strcmp(host, g_host)) return;
    say("hostname %s -> %s", g_host[0] ? g_host : "(none)", host[0] ? host : "(none)");
    for (int i = 0; i < g_n; i++) {
        if (g_host[0]) {
            goodbye(&g_if[i], g_host);
            for (int j = 0; j < g_nsvc; j++) goodbye_svc(&g_if[i], g_host, &g_svc[j]);
        }
        g_if[i].sent = 0;
        g_if[i].send_failed = 0;
    }
    snprintf(g_host, sizeof g_host, "%s", host);
    for (int i = 0; i < g_n; i++) {
        g_if[i].next = g_host[0] ? now : 0;
        for (int j = 0; j < g_nsvc; j++) { g_if[i].svc_sent[j] = 0; g_if[i].svc_next[j] = g_host[0] ? now : 0; }
    }
}

/* Brings the list up to date: an interface that went or has another address is withdrawn, a new one joins the
 * group and is announced. */
static void sync_ifaces(long long now) {
    iface_t cur[MAX_IFACES];
    int n = scan(cur, MAX_IFACES);
    if (n < 0) {
        say("cannot list the interfaces: %s", strerror(errno));
        return;
    }
    for (int i = 0; i < g_n;) {
        int k = -1;
        for (int j = 0; j < n; j++)
            if (!strcmp(cur[j].name, g_if[i].name) && cur[j].addr == g_if[i].addr && cur[j].idx == g_if[i].idx) k = j;
        if (k >= 0) {
            g_if[i].mask = cur[k].mask;
            i++;
            continue;
        }
        char ip[INET_ADDRSTRLEN];
        inet_ntop(AF_INET, &g_if[i].addr, ip, sizeof ip);
        say("%s %s is gone or changed", g_if[i].name, ip);
        retire(&g_if[i]);
        memmove(&g_if[i], &g_if[i + 1], (size_t)(g_n - i - 1) * sizeof *g_if);
        g_n--;
    }
    for (int j = 0; j < n && g_n < MAX_IFACES; j++) {
        int have = 0;
        for (int i = 0; i < g_n; i++) have |= !strcmp(cur[j].name, g_if[i].name);
        if (have) continue;
        iface_t *f = &g_if[g_n++];
        *f = cur[j];
        char ip[INET_ADDRSTRLEN];
        inet_ntop(AF_INET, &f->addr, ip, sizeof ip);
        say("%s %s: answering for %s.%s", f->name, ip, g_host[0] ? g_host : "(no name)", TG_MDNS_DOMAIN);
        f->next = g_host[0] ? now : 0;
        for (int j = 0; j < g_nsvc; j++) f->svc_next[j] = g_host[0] ? now : 0;
    }
    for (int i = 0; i < g_n; i++) join_group(&g_if[i]);
}

static void announce_due(long long now) {
    for (int i = 0; i < g_n; i++) {
        if (g_host[0] && g_if[i].next && g_if[i].next <= now) announce(&g_if[i], now);
        for (int j = 0; j < g_nsvc; j++)
            if (g_host[0] && g_if[i].svc_next[j] && g_if[i].svc_next[j] <= now) announce_svc(&g_if[i], j, now);
    }
}

/* ---- services of other mods ------------------------------------------------------------------------ */

static char g_bad_name[16][TG_MDNS_SERVICE_FILE_NAME_MAX + 1];       /* files refused already, and when they were written */
static long long g_bad_stamp[16];
static int g_nbad;

static int svc_dir(char *out, size_t n) {
    char p[256];
    mdns_run_path(p, sizeof p, TG_NETWORK_MDNS_DIR);
    return snprintf(out, n, "%s", p) < (int)n ? 0 : -1;
}

static int bad_seen(const char *name, long long stamp) {
    for (int i = 0; i < g_nbad; i++)
        if (!strcmp(g_bad_name[i], name)) {
            int same = g_bad_stamp[i] == stamp;
            g_bad_stamp[i] = stamp;
            return same;
        }
    if (g_nbad < 16) {
        snprintf(g_bad_name[g_nbad], sizeof g_bad_name[0], "%.64s", name);
        g_bad_stamp[g_nbad++] = stamp;
    }
    return 0;
}

static int svc_file_name_ok(const char *n) {
    size_t l = strlen(n);
    if (!l || l > TG_MDNS_SERVICE_FILE_NAME_MAX || n[0] == '.') return 0;
    for (size_t i = 0; i < l; i++) {
        char c = n[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-')) return 0;
    }
    return 1;
}

enum { SVC_OK, SVC_DEAD, SVC_BAD };

/* the file's text (changed in place) as a service; *why says what is wrong with one that is not SVC_OK */
static int svc_parse(char *text, mdns_svc_t *s, const char **why) {
    memset(s, 0, sizeof *s);
    long pid = 0;
    unsigned long long start = 0;
    int have_type = 0, have_inst = 0;
    size_t tl = 0;
    for (char *l = text; *l;) {
        char *e = strchr(l, '\n');
        char *next = e ? e + 1 : l + strlen(l);
        if (e) *e = 0;
        l[strcspn(l, "\r")] = 0;
        if (!strncmp(l, "pid=", 4)) pid = strtol(l + 4, NULL, 10);
        else if (!strncmp(l, "start=", 6)) start = strtoull(l + 6, NULL, 10);
        else if (!strncmp(l, "type=", 5)) {
            if (strlen(l + 5) >= sizeof s->type) { *why = "type too long"; return SVC_BAD; }
            snprintf(s->type, sizeof s->type, "%s", l + 5);
            have_type = 1;
        } else if (!strncmp(l, "instance=", 9)) {
            if (strlen(l + 9) >= sizeof s->instance) { *why = "instance too long"; return SVC_BAD; }
            snprintf(s->instance, sizeof s->instance, "%s", l + 9);
            have_inst = 1;
        } else if (!strncmp(l, "port=", 5)) {
            char *end;
            unsigned long p = strtoul(l + 5, &end, 10);
            if (!l[5] || *end || p > 65535) { *why = "bad port"; return SVC_BAD; }
            s->port = (unsigned)p;
        } else if (!strncmp(l, "txt=", 4)) {
            size_t vl = strlen(l + 4);
            if (!vl) { l = next; continue; }
            if (vl > TG_MDNS_SERVICE_TXT_ENTRY_MAX || tl + 1 + vl > TG_MDNS_SERVICE_TXT_MAX) { *why = "TXT too long"; return SVC_BAD; }
            for (size_t i = 0; i < vl; i++)
                if ((uint8_t)l[4 + i] < 0x20 || (uint8_t)l[4 + i] > 0x7e) { *why = "TXT not printable"; return SVC_BAD; }
            s->txt[tl++] = (uint8_t)vl;
            memcpy(s->txt + tl, l + 4, vl);
            tl += vl;
        }
        l = next;       /* other lines are for later versions */
    }
    if (!tl) s->txt[tl++] = 0;
    s->txt_len = tl;
    if (pid <= 1) { *why = "no pid= line"; return SVC_BAD; }
    tg_status writer;
    memset(&writer, 0, sizeof writer);
    writer.pid = pid;
    writer.start = start;
    if (!tg_status_writer_alive(&writer)) return SVC_DEAD;
    if (!have_type || !have_inst || !mdns_svc_ok(s)) { *why = "not a service (type, instance, port or TXT)"; return SVC_BAD; }
    return SVC_OK;
}

static int svc_same(const mdns_svc_t *a, const mdns_svc_t *b) {
    return !strcmp(a->type, b->type) && !strcmp(a->instance, b->instance) && a->port == b->port && a->txt_len == b->txt_len &&
           !memcmp(a->txt, b->txt, a->txt_len);
}

static int name_cmp(const void *a, const void *b) { return strcmp(a, b); }

/* Brings the services up to date with the folder: one gone, dead or changed is withdrawn, a new or changed one is
 * announced. */
static void svc_load(long long now) {
    static mdns_svc_t cur[MDNS_SVC_MAX];
    static char cur_file[MDNS_SVC_MAX][TG_MDNS_SERVICE_FILE_NAME_MAX + 1];
    char dir[300];
    int n = 0;
    if (svc_dir(dir, sizeof dir) < 0) return;
    DIR *d = opendir(dir);
    if (d) {
        static char names[64][TG_MDNS_SERVICE_FILE_NAME_MAX + 1];
        int nn = 0;
        for (struct dirent *e; nn < 64 && (e = readdir(d));)
            if (svc_file_name_ok(e->d_name)) snprintf(names[nn++], sizeof names[0], "%.64s", e->d_name);
        closedir(d);
        qsort(names, (size_t)nn, sizeof names[0], name_cmp);
        for (int i = 0; i < nn; i++) {
            char path[400], text[TG_MDNS_SERVICE_FILE_MAX + 2];
            snprintf(path, sizeof path, "%s/%.64s", dir, names[i]);
            int fd = tg_status_open(path);
            struct stat st;
            if (fd < 0 || fstat(fd, &st) < 0) { if (fd >= 0) close(fd); continue; }
            ssize_t r = read(fd, text, sizeof text - 1);
            close(fd);
            if (r < 0) continue;
            text[r] = 0;
            long long stamp = (long long)st.st_mtime * 1000003 + st.st_size;
            const char *why = "";
            mdns_svc_t s;
            int res = (size_t)r > TG_MDNS_SERVICE_FILE_MAX ? (why = "file too large", SVC_BAD) : svc_parse(text, &s, &why);
            if (res == SVC_OK)
                for (int j = 0; j < n; j++)
                    if (!strcmp(cur[j].type, s.type) && !strcmp(cur[j].instance, s.instance)) { why = "same type and instance as another file", res = SVC_BAD; }
            if (res == SVC_OK && n >= MDNS_SVC_MAX) { why = "too many services", res = SVC_BAD; }
            if (res == SVC_DEAD) {
                unlink(path);
                say("service %s: its writer is gone, file removed", names[i]);
            } else if (res == SVC_BAD) {
                if (!bad_seen(names[i], stamp)) say("service %s refused: %s", names[i], why);
            } else {
                cur[n] = s;
                snprintf(cur_file[n++], sizeof cur_file[0], "%.64s", names[i]);
            }
        }
    }
    int changed = n != g_nsvc;
    for (int i = 0; !changed && i < n; i++) changed = strcmp(cur_file[i], g_svc_file[i]) || !svc_same(&cur[i], &g_svc[i]);
    if (!changed) return;

    /* what no longer is there as it was is withdrawn first */
    for (int j = 0; j < g_nsvc; j++) {
        int kept = 0;
        for (int i = 0; i < n; i++) kept |= !strcmp(cur_file[i], g_svc_file[j]) && svc_same(&cur[i], &g_svc[j]);
        if (!kept) {
            say("service %s %s: withdrawn", g_svc[j].type, g_svc[j].instance);
            if (g_host[0]) for (int k = 0; k < g_n; k++) goodbye_svc(&g_if[k], g_host, &g_svc[j]);
        }
    }
    for (int k = 0; k < g_n; k++) {
        iface_t *f = &g_if[k];
        int sent[MDNS_SVC_MAX];
        long long next[MDNS_SVC_MAX], replied[MDNS_SVC_MAX][SVC_KINDS];
        memcpy(sent, f->svc_sent, sizeof sent);
        memcpy(next, f->svc_next, sizeof next);
        memcpy(replied, f->svc_replied, sizeof replied);
        memset(f->svc_replied, 0, sizeof f->svc_replied);
        for (int i = 0; i < n; i++) {
            int old = -1;
            for (int j = 0; j < g_nsvc; j++) if (!strcmp(cur_file[i], g_svc_file[j]) && svc_same(&cur[i], &g_svc[j])) old = j;
            if (old >= 0) {
                f->svc_sent[i] = sent[old];
                f->svc_next[i] = next[old];
                memcpy(f->svc_replied[i], replied[old], sizeof replied[old]);
            } else {
                f->svc_sent[i] = 0;
                f->svc_next[i] = g_host[0] ? now : 0;
            }
        }
    }
    for (int i = 0; i < n; i++) {
        int is_new = 1;
        for (int j = 0; j < g_nsvc; j++) is_new &= !(!strcmp(cur_file[i], g_svc_file[j]) && svc_same(&cur[i], &g_svc[j]));
        if (is_new) say("service %s %s on port %u", cur[i].type, cur[i].instance, cur[i].port);
    }
    memcpy(g_svc, cur, sizeof cur);
    memcpy(g_svc_file, cur_file, sizeof cur_file);
    g_nsvc = n;
}

/* 1 while a process that asked for the responder lives (tg_mdns_ensure's file); a dead one's file is removed */
static int holders(void) {
    char dir[300];
    DIR *d = svc_dir(dir, sizeof dir) == 0 ? opendir(dir) : NULL;
    int n = 0;
    for (struct dirent *e; d && (e = readdir(d));) {
        if (strncmp(e->d_name, ".hold-", 6) || !e->d_name[6] || e->d_name[6 + strspn(e->d_name + 6, "0123456789")]) continue;
        char path[600], text[256];
        snprintf(path, sizeof path, "%s/%s", dir, e->d_name);
        tg_status s;
        memset(&s, 0, sizeof s);
        if (tg_status_read(path, text, sizeof text) < 0) continue;
        tg_status_parse(text, &s);
        if (s.pid > 1 && tg_status_writer_alive(&s)) n++;
        else unlink(path);
    }
    if (d) closedir(d);
    return n > 0;
}

/* 1 when the last holder is gone. The state file goes first and the holders are looked at again: a process that holds
 * and still found the state file is seen here, one that did not asks for a start, which waits for the lock (kept until exit). */
static int let_go(void) {
    if (!g_held || holders()) return 0;
    char path[256];
    mdns_run_path(path, sizeof path, TG_MDNS_LOCK_FILE);
    int lock = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0644);
    if (lock < 0) return 0;
    if (flock(lock, LOCK_EX | LOCK_NB) < 0) { close(lock); return 0; }
    mdns_run_path(path, sizeof path, TG_MDNS_STATE_FILE);
    unlink(path);
    if (g_held && !holders()) return 1;
    g_state[0] = 0;
    state_publish();
    close(lock);
    return 0;
}

static iface_t *by_index(unsigned idx) {
    for (int i = 0; i < g_n; i++)
        if (g_if[i].idx == idx) return &g_if[i];
    return NULL;
}

/* A unicast reply goes out on the interface the query came in on (its IP_PKTINFO is still in m), at most unicast_per_s
 * a second; 1 when it was dropped for that. */
static int reply_unicast(struct msghdr *m, struct iovec *iov, const uint8_t *out, size_t len, long long now) {
    static long long window;
    static int unicasts;
    if (now - window >= 1000) { window = now; unicasts = 0; }
    if (++unicasts > TG_MDNS_UNICAST_PER_S) return 1;
    *iov = (struct iovec){ (void *)out, len };
    sendmsg(g_sock, m, 0);
    return 0;
}

/* Queries from the network. A reply goes to the group (each record at most once per reply_ms and interface), or to the
 * asker when it asked for that (QU) or does not speak mDNS on port 5353 (legacy; capped). Only askers on the
 * interface's own subnet are answered (RFC 6762 11): a spoofed off-link source gets nothing. */
static void serve(long long now) {
    for (int burst = 0; burst < 32; burst++) {
        uint8_t buf[PACKET_MAX], ctl[256], out[PACKET_MAX];
        struct sockaddr_in from;
        struct iovec iov = { buf, sizeof buf };
        struct msghdr m = { .msg_name = &from, .msg_namelen = sizeof from, .msg_iov = &iov, .msg_iovlen = 1, .msg_control = ctl, .msg_controllen = sizeof ctl };
        ssize_t n = recvmsg(g_sock, &m, 0);
        if (n < 0) return;
        if ((m.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) || !g_host[0]) continue;
        iface_t *f = NULL;
        for (struct cmsghdr *c = CMSG_FIRSTHDR(&m); c; c = CMSG_NXTHDR(&m, c))
            if (c->cmsg_level == IPPROTO_IP && c->cmsg_type == IP_PKTINFO) {
                struct in_pktinfo pi;
                memcpy(&pi, CMSG_DATA(c), sizeof pi);
                f = by_index((unsigned)pi.ipi_ifindex);
            }
        if (!f || (from.sin_addr.s_addr & f->mask) != (f->addr & f->mask)) continue;
        int legacy = ntohs(from.sin_port) != test_port();
        int unicast;
        unsigned records = 0;
        for (int i = 0; i < MDNS_RECORDS; i++)
            if (f->replied[i] && now - f->replied[i] < TG_MDNS_REPLY_MS) records |= 1u << i;
        size_t r = mdns_answer(buf, (size_t)n, g_host, g_id, f->addr, legacy, out, sizeof out, &unicast, &records);
        if (r) {
            if (unicast) {
                if (reply_unicast(&m, &iov, out, r, now)) continue;
            } else {
                for (int i = 0; i < MDNS_RECORDS; i++)
                    if (records >> i & 1) f->replied[i] = now;
                send_group(f, out, r);
            }
        }
        if (!g_nsvc) continue;
        uint8_t served[MDNS_SVC_MAX] = { 0 };
        for (int i = 0; i < g_nsvc; i++)
            for (int k = 0; k < SVC_KINDS; k++)
                if (f->svc_replied[i][k] && now - f->svc_replied[i][k] < TG_MDNS_REPLY_MS) served[i] |= (uint8_t)(1u << k);
        uint8_t before[MDNS_SVC_MAX];
        memcpy(before, served, sizeof before);
        r = mdns_answer_svc(buf, (size_t)n, g_host, f->addr, g_svc, g_nsvc, legacy, out, sizeof out, &unicast, served);
        if (!r) continue;
        if (unicast) {
            reply_unicast(&m, &iov, out, r, now);
        } else {
            for (int i = 0; i < g_nsvc; i++)
                for (int k = 0; k < SVC_KINDS; k++)
                    if (served[i] >> k & 1 && !(before[i] >> k & 1)) f->svc_replied[i][k] = now;
            send_group(f, out, r);
        }
    }
}

static void ready(int fd, const char *err) {
    if (fd < 0) return;
    if (err) {
        if (write(fd, err, strlen(err)) < 0) {}
    } else if (write(fd, "ok\n", 3) < 0) {}
    close(fd);
}

int mdns_daemon(int ready_fd, int foreground, int lock_fd, int held) {
    g_held = held;
    g_foreground = foreground;
    char path[256], err[160], h[TG_MDNS_HOSTNAME_MAX + 2];
    mdns_run_path(path, sizeof path, TG_MDNS_LOG_FILE);
    int lf = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0644);
    g_log = lf >= 0 ? fdopen(lf, "w") : NULL;
    if (pipe(g_sig) < 0 || fd_flags(g_sig[0]) < 0 || fd_flags(g_sig[1]) < 0) {
        snprintf(err, sizeof err, "cannot make a pipe: %s", strerror(errno));
        say("%s", err);
        ready(ready_fd, err);
        return 1;
    }
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sa.sa_handler = on_keep;
    sigaction(SIGUSR1, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    g_sock = sock_open(err, sizeof err);
    if (g_sock < 0) {
        say("%s", err);
        ready(ready_fd, err);
        return 1;
    }
    identify();
    g_nl = netlink_open();
    if (g_nl < 0) say("no netlink: interface changes are found by the %d ms scan only", TG_MDNS_TICK_MS);

    long long now = now_ms();
    if (read_hostname(h, sizeof h) == 0) apply_host(h, now);
    sync_ifaces(now);
    svc_load(now);
    /* without its state file nothing could find or stop this process */
    if (state_publish() < 0) {
        ready(ready_fd, "cannot write the state file");
        return 1;
    }
    announce_due(now);
    say("up, port %d", test_port());
    ready(ready_fd, NULL);
    if (lock_fd >= 0) close(lock_fd);

    long long tick = now + TG_MDNS_TICK_MS;
    int rescan = 0;
    while (!g_stop) {
        now = now_ms();
        long long wake = tick;
        for (int i = 0; i < g_n; i++) {
            if (g_host[0] && g_if[i].next && g_if[i].next < wake) wake = g_if[i].next;
            for (int j = 0; j < g_nsvc; j++)
                if (g_host[0] && g_if[i].svc_next[j] && g_if[i].svc_next[j] < wake) wake = g_if[i].svc_next[j];
        }
        struct pollfd fds[3] = { { g_sock, POLLIN, 0 }, { g_sig[0], POLLIN, 0 }, { g_nl, POLLIN, 0 } };
        int r = poll(fds, g_nl >= 0 ? 3 : 2, wake > now ? (int)(wake - now) : 0);
        if (r < 0 && errno != EINTR) {
            say("poll: %s", strerror(errno));
            break;
        }
        now = now_ms();
        if (r > 0) {
            if (fds[0].revents & POLLIN) serve(now);
            char keep[8];
            if (!g_stop && (fds[1].revents & POLLIN) && read(g_sig[0], keep, sizeof keep) > 0) rescan = 1;
            if (g_nl >= 0 && (fds[2].revents & POLLIN) && netlink_drain()) rescan = 1;
        }
        if (g_stop) break;
        if (rescan || now >= tick) {
            if (read_hostname(h, sizeof h) == 0) apply_host(h, now);
            sync_ifaces(now);
            svc_load(now);
            state_publish();
            if (let_go()) {
                say("no mod needs it any more");
                break;
            }
            tick = now + TG_MDNS_TICK_MS;
            rescan = 0;
        }
        announce_due(now);
    }

    say("stopping");
    for (int i = 0; i < g_n; i++) retire(&g_if[i]);
    mdns_run_path(path, sizeof path, TG_MDNS_STATE_FILE);
    unlink(path);
    return 0;
}
