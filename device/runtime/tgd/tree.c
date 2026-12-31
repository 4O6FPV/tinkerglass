/*
 * The on-device directory tree. Every directory tinkerglass uses is created and
 * repaired here, with the mode and SELinux label the contract gives its class
 * (TG_TREE_*), so a unit ends up the same whether the directory came from an
 * install, an older version, a shell with umask 000 or init with
 * umask 077. Called by commit (all dirs), every session start (data dirs) and
 * status (check only).
 *
 * Files directly in a data directory get its label as well (only where it differs).
 *
 * Symlinks are never followed: a symlink where a directory belongs is an
 * error, not something to write through.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dirent.h>
#include <errno.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "tgd.h"

/* Make `real` a directory with `mode` and `label`.
 * create: mkdir it if missing (the parent must exist).
 * check_only: change nothing, only report.
 * Returns 0 when it is right afterwards, 1 when only mode/label could not be
 * fixed (logged), -1 when it is missing or not a directory. */
int tree_dir(const char *real, mode_t mode, const char *label, int create, int check_only, char *why, size_t n) {
    struct stat st;
    if (lstat(real, &st) < 0) {
        if (errno != ENOENT) {
            snprintf(why, n, "cannot stat %s: %s", real, strerror(errno));
            return -1;
        }
        if (!create || check_only) {
            snprintf(why, n, "%s missing", real);
            return -1;
        }
        if (mkdir(real, mode) < 0 && errno != EEXIST) {
            snprintf(why, n, "cannot create %s: %s", real, strerror(errno));
            return -1;
        }
        if (lstat(real, &st) < 0) { snprintf(why, n, "%s missing", real); return -1; }
    }
    if (!S_ISDIR(st.st_mode)) {
        snprintf(why, n, "%s is not a directory%s", real, S_ISLNK(st.st_mode) ? " (symlink)" : "");
        return -1;
    }
    int soft = 0;
    if ((st.st_mode & 07777) != mode) {
        if (check_only) { snprintf(why, n, "%s has mode %o, not %o", real, st.st_mode & 07777, mode); return 1; }
        if (chmod(real, mode) < 0) {
            tgc_log('W', "tgd", "chmod %o %s: %s", mode, real, strerror(errno));
            snprintf(why, n, "cannot chmod %s", real);
            soft = 1;
        }
    }
    /* label: only written when it differs (or can't be read), so a session in
     * a domain without relabel permission never needs to relabel a good tree */
    char have[128];
    int known = plat_get_label(real, have, sizeof have) >= 0;
    if (known && !strcmp(have, label)) return soft;
    if (check_only) {
        if (known) { snprintf(why, n, "%s is labeled %s, not %s", real, have, label); return 1; }
        return soft;
    }
    if (plat_set_label(real, label) < 0) { snprintf(why, n, "cannot label %s", real); soft = 1; }
    return soft;
}

/* The regular files directly in `dir` get `label` too (a tree from an older contract keeps
 * its files' old label, e.g. a log only the session's domain may read). Not recursive,
 * never through symlinks. Returns 1 with `why` for the first file that is (check_only) or
 * stays wrong. */
static int tree_files(const char *dir, const char *label, int check_only, char *why, size_t n) {
    DIR *d = opendir(dir);
    if (!d) return 0;
    struct dirent *e;
    int soft = 0;
    char p[TGC_PATH_MAX], have[128];
    while ((e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        tgc_join(p, sizeof p, dir, e->d_name);
        struct stat st;
        if (lstat(p, &st) < 0 || !S_ISREG(st.st_mode)) continue;
        int known = plat_get_label(p, have, sizeof have) >= 0;
        if (known && !strcmp(have, label)) continue;
        if (!check_only && plat_set_label(p, label) == 0) continue;
        if (!soft && known) { snprintf(why, n, "%s is labeled %s, not %s", p, have, label); soft = 1; }
    }
    closedir(d);
    return soft;
}

/* One data directory and its files. -1 with `err` when it is unusable; a mode or label that stays wrong only sets
 * *soft (a boot session must not fail on a relabel the domain may not be allowed), the first one said in `err`. */
static int data_dir(const char *p, int check_only, int *soft, char *err, int n) {
    char why[300];
    int r = tree_dir(p, TG_TREE_DATA_MODE, TG_TREE_DATA_LABEL, 1, check_only, why, sizeof why);
    if (r < 0) { snprintf(err, (size_t)n, "%s", why); return -1; }
    if (r == 0) r = tree_files(p, TG_TREE_DATA_LABEL, check_only, why, sizeof why);
    if (r > 0 && !*soft) { snprintf(err, (size_t)n, "%s", why); *soft = 1; }
    return 0;
}

static int has_dir(const idx_t *x, const char *name, size_t len) {
    for (int m = 0; x && m < x->ndirs; m++)
        if (strlen(x->dirs[m]) == len && !strncmp(x->dirs[m], name, len)) return 1;
    return 0;
}

/* Data tree: the fixed dirs (parent first), run/<dir> and data/<dir> per mod, and the shared folders in them. */
static int data_tree(const idx_t *x, int check_only, char *err, int n) {
    static const char *dirs[] = TG_TREE_DATA_DIRS;
    static const char *under[] = TG_TREE_MOD_DIRS;
    static const char *shared[] = TG_TREE_SHARED_DIRS;
    char p[TGC_PATH_MAX], why[300];
    int soft = 0;
    for (int i = 0; i < TG_TREE_DATA_DIRS_COUNT; i++) {
        tgc_path(p, sizeof p, dirs[i]);
        if (data_dir(p, check_only, &soft, err, n) < 0) return -1;
    }
    for (int m = 0; x && m < x->ndirs; m++)
        for (int i = 0; i < TG_TREE_MOD_DIRS_COUNT; i++) {
            tgc_join(p, sizeof p, under[i], x->dirs[m]);
            if (data_dir(p, check_only, &soft, err, n) < 0) return -1;
        }
    for (int i = 0; i < TG_TREE_SHARED_DIRS_COUNT; i++) {
        if (!has_dir(x, shared[i], strcspn(shared[i], "/"))) continue;
        tgc_join(p, sizeof p, TG_PATH_RUN, shared[i]);
        if (data_dir(p, check_only, &soft, err, n) < 0) return -1;
    }
    tgc_path(p, sizeof p, TG_PATH_TMP);
    int r = tree_dir(p, TG_TREE_TMP_MODE, TG_TREE_TMP_LABEL, 1, check_only, why, sizeof why);
    if (r < 0) { snprintf(err, (size_t)n, "%s", why); return -1; }
    if (r > 0 && !soft) { snprintf(err, (size_t)n, "%s", why); soft = 1; }
    if (!soft) err[0] = 0;
    return soft;
}

int tgd_tree_ensure(const idx_t *x, char *err, int n) {
    umask(022);
    return data_tree(x, 0, err, n);
}

int tgd_tree_check(const idx_t *x, char *err, int n) {
    return data_tree(x, 1, err, n);
}
