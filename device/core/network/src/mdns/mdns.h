// SPDX-License-Identifier: AGPL-3.0-or-later
/* The mDNS responder: contract "mdns". packet.c is pure (no sockets), daemon.c is the process. */
#ifndef TG_MDNS_H
#define TG_MDNS_H

#include <stddef.h>
#include <stdint.h>

#define MDNS_NAME_MAX 256
#define MDNS_RECORDS 6

/* a DNS label usable as a host name (RFC 1123): 1 to hostname_max of letters, digits and '-', not starting or ending with '-' */
int mdns_hostname_ok(const char *s);

/* The reply to the query in q (a UDP payload from outside: any bytes), or 0 for none. It answers A (and ANY)
 * questions for <host>.local with addr (network byte order) and AAAA ones with an NSEC saying there is none: only
 * IPv4 is announced. DNS-SD: PTR for the service type (the instance, with its SRV, TXT and the address along) and
 * for the type enumeration, SRV and TXT for <host>.<service>.local; id (may be empty) is the TXT's id. legacy: the
 * sender does not use port 5353 and gets a unicast reply that echoes its question (RFC 6762 6.7). *unicast: the
 * reply goes to the sender, not the group. *records (a bit for each of MDNS_RECORDS): in, those a reply to the group
 * must leave out; out, those in the reply. */
size_t mdns_answer(const uint8_t *q, size_t len, const char *host, const char *id, uint32_t addr, int legacy,
                   uint8_t *out, size_t cap, int *unicast, unsigned *records);

/* an unsolicited response with the PTR, SRV, TXT and A records; ttl 0 withdraws them */
size_t mdns_announce(const char *host, const char *id, uint32_t addr, uint32_t ttl, uint8_t *out, size_t cap);

/* ---- services of other mods (contract mdns.service_*) ---- */

#define MDNS_SVC_MAX 8
#define MDNS_TYPE_MAX 32
#define MDNS_INSTANCE_MAX 64
#define MDNS_TXT_MAX 1300

typedef struct {
    char type[MDNS_TYPE_MAX];           /* _name._tcp */
    char instance[MDNS_INSTANCE_MAX];
    unsigned port;
    uint8_t txt[MDNS_TXT_MAX];          /* strings each led by a length byte; one empty string when there is no entry */
    size_t txt_len;
} mdns_svc_t;

/* 1 when the service is well formed: type _<1 to service_type_max of a-z 0-9 '-'>._tcp or _udp, instance 1 to
 * service_instance_max printable bytes without '.', port 1 to 65535, a TXT record of strings that fit */
int mdns_svc_ok(const mdns_svc_t *s);

/* The reply to the query in q for the services s[0..n-1] (at most MDNS_SVC_MAX), as mdns_answer does for the
 * daemon's own: PTR for a type (with SRV, TXT and the address along), the type enumeration, SRV and TXT for an
 * instance. The host's own A record is mdns_answer's. served[i] (a bit for each record kind) in: what a reply to
 * the group must leave out; out: what is in the reply. legacy, *unicast: as there. */
size_t mdns_answer_svc(const uint8_t *q, size_t len, const char *host, uint32_t addr, const mdns_svc_t *s, int n,
                       int legacy, uint8_t *out, size_t cap, int *unicast, uint8_t served[MDNS_SVC_MAX]);

/* an unsolicited response with the PTR, SRV, TXT and A records of one service; ttl 0 withdraws them */
size_t mdns_announce_svc(const char *host, uint32_t addr, const mdns_svc_t *s, uint32_t ttl, uint8_t *out, size_t cap);

/* daemon.c: the responder in this process until SIGTERM. ready_fd (or -1) gets "ok\n" once it answers, else the
 * reason; foreground: the log also goes to stderr. lock_fd (or -1) is closed once the state file is published.
 * held: it runs for the mods that hold it (tg_mdns.h) and ends with the last; SIGUSR1 makes it the user's. 0 or 1. */
int mdns_daemon(int ready_fd, int foreground, int lock_fd, int held);

/* a file in the network mod's run dir ($TG_RUN_DIR) */
void mdns_run_path(char *out, size_t n, const char *name);

#endif
