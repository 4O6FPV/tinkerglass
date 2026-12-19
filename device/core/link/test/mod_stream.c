/* A mod's side of a link stream through tg_stream.h, for link.test.ts (its own process: a mod
 * reads in its own time, not in the test's event loop).
 *   mod_stream <mod> timeout   accept with 200 ms to wait and nobody connecting: prints "timeout"
 *   mod_stream <mod> echo      one stream: sends back what arrives; prints "eof" at its end
 *   mod_stream <mod> flood     one stream: reads and drops what arrives, writes as fast as it can
 * Prints "listening" once core.link may connect. */
#include <pthread.h>
#include <signal.h>

#include "tg_stream.h"

static int g_c;

static void *drain(void *arg) {
    (void)arg;
    static char b[65536];
    while (read(g_c, b, sizeof b) > 0) {}
    return NULL;
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    signal(SIGPIPE, SIG_IGN);
    setvbuf(stdout, NULL, _IONBF, 0);
    int ls = tg_stream_listen(argv[1]);
    if (ls < 0) { perror("tg_stream_listen"); return 1; }
    printf("listening\n");
    if (!strcmp(argv[2], "timeout")) {
        int c = tg_stream_accept(ls, 200);
        printf(c < 0 && errno == ETIMEDOUT ? "timeout\n" : "connected\n");
        return 0;
    }
    g_c = tg_stream_accept(ls, -1);
    if (g_c < 0) { perror("tg_stream_accept"); return 1; }
    static char b[65536];
    if (!strcmp(argv[2], "echo")) {
        ssize_t n;
        while ((n = read(g_c, b, sizeof b)) > 0)
            for (ssize_t off = 0; off < n;) {
                ssize_t w = send(g_c, b + off, (size_t)(n - off), MSG_NOSIGNAL);
                if (w <= 0) return 1;
                off += w;
            }
        printf("eof\n");
        return 0;
    }
    pthread_t t;
    pthread_create(&t, NULL, drain, NULL);
    while (send(g_c, b, sizeof b, MSG_NOSIGNAL) > 0) {}
    return 0;
}
