// SPDX-License-Identifier: AGPL-3.0-or-later
/* core.link: core.network's state for Status.network. Read from the module's run folder as its programs write
 * it (device/core/network/README.md: the state file, the mDNS responder's state and the Home status), trusting a
 * file only while the process it names still runs that program with that start time. Without the module the
 * folder is empty and the answer says the link is down. */
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>

#include "link_internal.h"
#include "tg_status.h"

typedef tinkerglass_control_v1_NetworkStatus net_status;

static void run_path(char *out, size_t n, const char *name) {
    char dir[TGC_PATH_MAX];
    tgc_join(dir, sizeof dir, TG_PATH_RUN, TG_NETWORK_MOD);
    snprintf(out, n, "%s/%s", dir, name);
}

/* "key=value" lines: the value of the first `key`, "" for none */
static const char *field(const char *text, const char *key, char *out, size_t n) {
    size_t k = strlen(key);
    out[0] = 0;
    for (const char *l = text; l && *l; l = strchr(l, '\n') ? strchr(l, '\n') + 1 : NULL) {
        if (strncmp(l, key, k) || l[k] != '=') continue;
        size_t len = strcspn(l + k + 1, "\r\n");
        if (len >= n) len = n - 1;
        memcpy(out, l + k + 1, len);
        out[len] = 0;
        break;
    }
    return out;
}

/* Whether pid is the process the file named: its comm is `comm` and it started at `start` (field 22 of its stat),
 * which a reused pid does not match, and it is no zombie. */
static int holds(long pid, const char *start_text, const char *comm) {
    char p[64], b[512];
    unsigned long long start = strtoull(start_text, NULL, 10);
    if (pid < 2 || !start) return 0;
    snprintf(p, sizeof p, "/proc/%ld/comm", pid);
    if (tg_status_read(p, b, sizeof b) < 0) return 0;
    b[strcspn(b, "\r\n")] = 0;
    if (strcmp(b, comm)) return 0;
    snprintf(p, sizeof p, "/proc/%ld/stat", pid);
    if (tg_status_read(p, b, sizeof b) < 0) return 0;
    const char *rp = strrchr(b, ')');
    if (!rp || rp[1] != ' ' || rp[2] == 'Z') return 0;
    const char *f = rp + 2;
    for (int i = 3; i < 22 && f; i++) f = strchr(f, ' ') ? strchr(f, ' ') + 1 : NULL;
    return f && strtoull(f, NULL, 10) == start;
}

static const char *base(const char *path) {
    const char *s = strrchr(path, '/');
    return s ? s + 1 : path;
}

static int read_run(const char *name, char *buf, size_t n) {
    char p[TGC_PATH_MAX];
    run_path(p, sizeof p, name);
    return tg_status_read(p, buf, n);
}

static void copy(char *dst, size_t cap, const char *src) { snprintf(dst, cap, "%s", src); }

static void fill_wifi(tinkerglass_control_v1_WifiStatus *w, const char *text) {
    char v[96], pid[24], start[24];
    field(text, "state", v, sizeof v);
    int k = !strcmp(v, "up") ? tinkerglass_control_v1_LinkState_LINK_STATE_UP
        : !strcmp(v, "starting") ? tinkerglass_control_v1_LinkState_LINK_STATE_STARTING
        : !strcmp(v, "stopping") ? tinkerglass_control_v1_LinkState_LINK_STATE_STOPPING
        : tinkerglass_control_v1_LinkState_LINK_STATE_DOWN;
    field(text, "pid", pid, sizeof pid);
    field(text, "start", start, sizeof start);
    if (k != tinkerglass_control_v1_LinkState_LINK_STATE_DOWN && !holds(strtol(pid, NULL, 10), start, TG_NETWORK_MOD))
        k = tinkerglass_control_v1_LinkState_LINK_STATE_DOWN;
    w->state = k;
    if (k == tinkerglass_control_v1_LinkState_LINK_STATE_DOWN) return;
    field(text, "mode", v, sizeof v);
    w->mode = !strcmp(v, "hotspot") ? tinkerglass_control_v1_WifiMode_WIFI_MODE_HOTSPOT
        : !strcmp(v, "join") ? tinkerglass_control_v1_WifiMode_WIFI_MODE_JOIN : tinkerglass_control_v1_WifiMode_WIFI_MODE_UNSPECIFIED;
    field(text, "ssid", w->ssid, sizeof w->ssid);
    field(text, "interface", w->interface, sizeof w->interface);
    field(text, "address", w->address, sizeof w->address);
    field(text, "since", v, sizeof v);
    w->since = strtoll(v, NULL, 10);
    field(text, "band", w->band, sizeof w->band);
}

/* the status file's reason= line, as core.network's net_cli.c writes it; the order is NetworkFailureReason's */
static int failure_reason(const char *word) {
    static const char *const words[] = { "", "start", "no_network", "settings", "dji_wifi", "join" };
    for (int i = 1; i < (int)(sizeof words / sizeof words[0]); i++)
        if (!strcmp(word, words[i])) return i;
    return tinkerglass_control_v1_NetworkFailureReason_NETWORK_FAILURE_REASON_UNSPECIFIED;
}

static void fill_addresses(net_status *n) {
    struct ifaddrs *all, *a;
    if (getifaddrs(&all) < 0) return;
    for (a = all; a && n->addresses_count < sizeof n->addresses / sizeof n->addresses[0]; a = a->ifa_next) {
        if (!a->ifa_addr || a->ifa_addr->sa_family != AF_INET) continue;
        if ((a->ifa_flags & (IFF_UP | IFF_RUNNING | IFF_LOOPBACK)) != (IFF_UP | IFF_RUNNING)) continue;
        tinkerglass_control_v1_NetworkAddress *x = &n->addresses[n->addresses_count];
        if (!inet_ntop(AF_INET, &((struct sockaddr_in *)a->ifa_addr)->sin_addr, x->address, sizeof x->address)) continue;
        copy(x->interface, sizeof x->interface, a->ifa_name);
        n->addresses_count++;
    }
    freeifaddrs(all);
}

void net_status_fill(net_status *n) {
    char text[1024];
    n->has_wifi = n->has_mdns = true;
    n->wifi.state = tinkerglass_control_v1_LinkState_LINK_STATE_DOWN;
    if (read_run(TG_NETWORK_STATE, text, sizeof text) == 0) fill_wifi(&n->wifi, text);

    if (read_run(TG_NETWORK_MDNS_STATE, text, sizeof text) == 0) {
        char pid[24], start[24];
        field(text, "pid", pid, sizeof pid);
        field(text, "start", start, sizeof start);
        const char *comm = base(TG_NETWORK_MDNS_BIN);
        if (holds(strtol(pid, NULL, 10), start, comm)) {
            n->mdns.running = true;
            field(text, "hostname", n->mdns.hostname, sizeof n->mdns.hostname);
        }
    }
    fill_addresses(n);

    /* the Home status: the hotspot's devices, or why the last press failed */
    static __thread char status[TG_HOME_STATUS_MAX + 1];
    static __thread tg_status s;
    char reason[24];
    if (read_run(TG_HOME_STATUS, status, sizeof status) < 0) return;
    tg_status_parse(status, &s);
    if (!tg_status_writer_alive(&s)) return;
    if (n->wifi.state == tinkerglass_control_v1_LinkState_LINK_STATE_UP &&
        n->wifi.mode == tinkerglass_control_v1_WifiMode_WIFI_MODE_HOTSPOT) {
        for (int i = 0; i < s.npeer && n->devices_count < sizeof n->devices / sizeof n->devices[0]; i++) {
            if (s.peer[i].viewer) continue;
            tinkerglass_control_v1_NetworkDevice *d = &n->devices[n->devices_count++];
            copy(d->address, sizeof d->address, s.peer[i].addr);
            copy(d->name, sizeof d->name, s.peer[i].name);
        }
    } else if (n->wifi.state == tinkerglass_control_v1_LinkState_LINK_STATE_DOWN && *field(status, "reason", reason, sizeof reason)) {
        n->has_failure = true;
        n->failure.reason = failure_reason(reason);
        copy(n->failure.detail, sizeof n->failure.detail, s.detail);
    }
}

/* What identifies the files' state: a rename, a write or a removal changes it. Interfaces and a dead holder
 * are not in it: the next poll sees them, the event is for what the programs publish. */
long long net_status_stamp(void) {
    static const char *const names[] = { TG_NETWORK_STATE, TG_NETWORK_MDNS_STATE, TG_HOME_STATUS };
    long long s = 0;
    for (size_t i = 0; i < sizeof names / sizeof names[0]; i++) {
        char p[TGC_PATH_MAX];
        struct stat st;
        run_path(p, sizeof p, names[i]);
        long long x = stat(p, &st) < 0 ? 0 : (long long)st.st_ino * 1000003LL + (long long)st.st_size * 7919LL +
            (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
        s = s * 31 + x;
    }
    return s;
}
