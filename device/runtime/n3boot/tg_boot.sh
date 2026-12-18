#!/system/bin/sh
# tinkerglass N3 launcher (flat /vendor file), in dji_services' domain. Reads the preload list from
# /data/tinkerglass/current/flat.index, stops the stock UI and starts dji_glasses with the flat
# /vendor preloads. If the modded UI dies and nothing replaced it, the stock UI is started again.
#   tg_boot.sh start   a host starts the mods (host/core/src/flatsession.ts)
#   tg_boot.sh         the boot hook, /vendor/b.so, once per boot: only when start at power-on is on
# State in $S, written by the hosts and here:
#   BOOT       start at power-on is on          DISABLED   the kill switch: no start at all
#   attempts   boot starts in a row that did not run HEALTH_S seconds without trouble; at
#              ATTEMPTS_MAX the boot start pauses until a host turns it on again
#   last_boot  what the last boot start did, as tgd writes it (host/core/src/bootstart.ts)
# In $STATE, as on the Goggles 3: build, the firmware the hosts installed on; last_crash, what died and
# which mod it was most likely, until a start stays healthy.
# The build fills in the limits and the firmware's identity from contract/device.json (n3BootScript in
# host/cli/src/build.ts).
S=/data/local/tmp/tg
LOG=$S/boot.log
RUN=/data/tinkerglass/run
STATE=/data/tinkerglass/state
HEALTH=$RUN/health
INDEX=/data/tinkerglass/current/flat.index
BUILD="@build_id@"
LOG_MAX=65536       # /data is flash: neither log grows beyond this
ATTEMPTS_MAX=@boot_attempts_max@
HEALTH_S=@health_check_s@
MODE=${1:-boot}
log() { echo "[boot $(date +%T)] $1" >> $LOG 2>/dev/null; }
put() { echo "$2" > $S/$1.tmp && sync && mv -f $S/$1.tmp $S/$1; }
last_boot() { [ $MODE = boot ] && put last_boot "$(date -u +%Y-%m-%dT%H:%M:%SZ) $1"; log "$1"; }
size() { n=$(wc -c 2>/dev/null < $1); echo ${n:-0}; }
mkdir -p $S 2>/dev/null
[ ! -f $LOG ] || [ $(size $LOG) -le $LOG_MAX ] || { tail -n 200 $LOG > $LOG.tmp && mv -f $LOG.tmp $LOG; }
log "$MODE ctx=$(cat /proc/self/attr/current 2>/dev/null)"
[ "$(cat /sys/devices/platform/soc/soc:bootmode/bootmode 2>/dev/null)" = "1" ] && { log "charger mode, skip"; exit 0; }
[ -f $S/DISABLED ] && { log "DISABLED, stay stock"; exit 0; }

TRIED=0
if [ $MODE = boot ]; then
    [ -f $S/BOOT ] || { log "start at power-on is off, stay stock"; exit 0; }
    if [ "$(cat $STATE/build 2>/dev/null)" != "$BUILD" ]; then
        rm -f $S/BOOT       # until a host installs on this firmware
        last_boot "skipped: firmware build changed since install"
        exit 0
    fi
    if [ -e $S/attempts ]; then
        TRIED=$(cat $S/attempts 2>/dev/null)
        case "$TRIED" in ''|*[!0-9]*) TRIED=$ATTEMPTS_MAX ;; esac   # unreadable: paused, not started
    fi
    [ "$TRIED" -lt $ATTEMPTS_MAX ] || { last_boot "paused: $TRIED failed starts"; exit 0; }
fi

# One launcher at a time. The blackbox RCE executes each command twice (DUML retransmit)
# and service retries can resend it; without this lock two launchers wait for the stock
# UI together and both start dji_glasses.
# The lock is held until the stock UI is back, and names the boot it was taken in: after a power cut
# the lock and ui.pid stay behind, and their pids may be other programs' by now. The hosts read it.
LOCK=$S/launch.lock
BOOT_ID=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
own_lock() { echo "$BOOT_ID" > "$LOCK/boot"; echo $$ > "$LOCK/pid"; }
take_lock() {
    was=$(cat "$LOCK/boot" 2>/dev/null)
    if [ -n "$was" ] && [ "$was" != "$BOOT_ID" ]; then rm -rf "$LOCK" $S/ui.pid 2>/dev/null; fi
    if mkdir "$LOCK" 2>/dev/null; then own_lock; return 0; fi
    lp=$(cat "$LOCK/pid" 2>/dev/null)
    if [ -z "$lp" ]; then sleep 1; lp=$(cat "$LOCK/pid" 2>/dev/null); fi
    if [ -n "$lp" ] && kill -0 "$lp" 2>/dev/null; then return 1; fi
    rm -rf "$LOCK" 2>/dev/null
    if mkdir "$LOCK" 2>/dev/null; then own_lock; return 0; fi
    return 1
}
take_lock || { log "another launcher holds $LOCK, exit"; exit 0; }
trap 'rm -rf "$LOCK" 2>/dev/null' 0

[ -f "$INDEX" ] || { log "no flat.index, stay stock"; exit 0; }
# ui.pid outlives a restart of the goggles, and the stock UI often gets the same pid then
[ "$(cat $S/ui.boot 2>/dev/null)" = "$BOOT_ID" ] || rm -f $S/ui.pid
if [ -f $S/ui.pid ] && kill -0 "$(cat $S/ui.pid 2>/dev/null)" 2>/dev/null; then
    log "modded UI already running (pid $(cat $S/ui.pid))"
    exit 0
fi
rm -f $S/stop

# Wait for the stock UI so DJI finishes its own start-up first.
n=0
while [ $n -lt 60 ] && ! pidof dji_glasses >/dev/null; do sleep 1; n=$((n + 1)); done
pidof dji_glasses >/dev/null || { log "no stock dji_glasses after 60s, abort"; exit 0; }
sleep 3
[ -f $S/DISABLED ] && { log "DISABLED, stay stock"; exit 0; }
[ $MODE != boot ] || [ -f $S/BOOT ] || { log "start at power-on was turned off, stay stock"; exit 0; }

P=""
N=0
# The UI's console apps are double-forked and survive its death; an orphaned one
# keeps its popup surface and the next session inherits it frozen. tgd's stop_apps
# does this for the versioned backend by exe path: kill everything running from the
# flat /vendor/tg_* files (but not tg-usbd, which outlives sessions), SIGTERM with
# a short bound, then SIGKILL for the survivors.
reap_console_apps() {
    pids=""
    for p in /proc/[0-9]*; do
        [ "$p" = "/proc/$$" ] && continue
        exe=$(readlink $p/exe 2>/dev/null) || continue
        case "$exe" in
            /vendor/tg_*) ;;
            *) continue ;;
        esac
        case "$exe" in
            /vendor/tg_tg_usbd) continue ;;
            /vendor/tg_tgd) continue ;;
        esac
        kill ${p#/proc/} 2>/dev/null
        pids="$pids ${p#/proc/}"
        log "reaped $(basename $exe) (${p#/proc/})"
    done
    [ -z "$pids" ] && return 0
    sleep 1
    for pid in $pids; do
        kill -0 $pid 2>/dev/null || continue
        kill -9 $pid 2>/dev/null
        log "pid $pid ignored SIGTERM; killed it"
    done
    return 0
}
while read -r tag dest src; do
    case "$tag" in
        preload)
            if [ -f "$dest" ]; then
                P="${P:+$P:}$dest"
                [ "$dest" = "/vendor/tg_loader.so" ] || N=$((N + 1))
            fi
            ;;
    esac
done < "$INDEX"
[ -n "$P" ] || { log "no preloads in flat.index, stay stock"; exit 0; }
log "preloads ($N modules): $P"

export ANDROID_ROOT=/system ANDROID_DATA=/data ANDROID_STORAGE=/storage ANDROID_ASSETS=/system/app
export EXTERNAL_STORAGE=/sdcard ASEC_MOUNTPOINT=/mnt/asec DOWNLOAD_CACHE=/data/cache ANDROID_BOOTLOGO=1
# counted before anything of ours runs: a hang or a power cut from here on is a failed start
[ $MODE != boot ] || put attempts $((TRIED + 1)) || { log "cannot count this start, stay stock"; exit 0; }
[ $MODE != boot ] || echo 1 > "$LOCK/checking"      # for the hosts: that count has no verdict yet
setprop dji.glasses_service 0
for i in 1 2 3 4 5 6 7 8 9 10; do pidof dji_glasses >/dev/null || break; pkill -x dji_glasses; sleep 0.5; done
for i in 1 2 3 4; do pidof dji_glasses >/dev/null || break; pkill -9 -x dji_glasses; sleep 0.5; done
rm -f $HEALTH $RUN/breadcrumb $RUN/crash
# the UI prints its frame rates on stdout for as long as it runs; what matters comes on stderr
: > $S/ui.log
LD_PRELOAD="$P" TG_EXPECT=$N TG_CURRENT_DIR=/data/tinkerglass/current \
    /system/bin/dji_glasses -g -f > /dev/null 2>> $S/ui.log < /dev/null &
UI=$!
echo "$BOOT_ID" > $S/ui.boot
echo $UI > $S/ui.pid
log "modded UI pid=$UI"
# the loader's report for this UI: every module loaded
healthy() {
    h=" $(tail -n 1 $HEALTH 2>/dev/null) "
    case "$h" in *" pid=$UI "*) ;; *) return 1 ;; esac
    l=${h#* loaded=}; e=${h#* expected=}
    [ -n "${l%% *}" ] && [ "${l%% *}" = "${e%% *}" ]
}
# The most likely culprit, as tgd names it: the module being initialised, else the library of the crash
record_crash() {
    lib="" detail="" who=unknown
    bc=$(cat $RUN/breadcrumb 2>/dev/null)
    cr=$(head -n 1 $RUN/crash 2>/dev/null)
    case "$bc" in
        "init "*) lib=${bc#init }; detail="died during init of $lib" ;;
        *) [ -z "$cr" ] || { lib=${cr#* lib=}; detail=$cr; } ;;
    esac
    [ ! -f "$INDEX" ] || while read -r tag dest src; do
        [ "$tag" = preload ] && [ "$dest" = "$lib" ] || continue
        case "$src" in
            mods/*) who=${src#mods/}; who=${who%%/*} ;;
            core/*) who=${src#core/}; who=core.${who%.so} ;;
            *) who=loader ;;
        esac
    done < "$INDEX"
    line="dji_glasses $1; suspect=$who${detail:+; $detail}"
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $line" > $STATE/last_crash.tmp && mv -f $STATE/last_crash.tmp $STATE/last_crash
    log "$line"
}
t=0
STOPPED=0
WHY=""
CHECKED=0   # the health check was made
DONE=0      # this boot start needs no verdict any more
[ $MODE = boot ] || DONE=1
while kill -0 $UI 2>/dev/null; do
    if [ -f $S/stop ]; then
        log "stop requested"
        STOPPED=1
        # a host's stop is no failure of the mods
        [ $DONE = 1 ] || { put attempts $TRIED; last_boot "ok, stopped after $t s"; rm -f "$LOCK/checking"; DONE=1; }
        kill $UI 2>/dev/null
        sleep 1
        kill -9 $UI 2>/dev/null
        rm -f $S/stop
        reap_console_apps
        break
    fi
    if [ $CHECKED = 0 ] && [ $t -ge $HEALTH_S ]; then
        if healthy; then
            CHECKED=1
            rm -f $STATE/last_crash
            [ $DONE = 1 ] || { put attempts 0; last_boot "ok"; rm -f "$LOCK/checking"; DONE=1; }
        elif [ $t -ge $((HEALTH_S + 10)) ]; then
            CHECKED=1       # a host's start: the host decides
            if [ $DONE = 0 ]; then
                WHY="not healthy after $t s"
                log "$WHY, back to the stock UI"
                kill -9 $UI 2>/dev/null
                break
            fi
        fi
    fi
    [ $((t % 60)) != 0 ] || [ $(size $S/ui.log) -le $LOG_MAX ] || : > $S/ui.log
    sleep 1
    t=$((t + 1))
done
wait $UI 2>/dev/null
RC=$?
log "modded UI exited rc=$RC"
[ -n "$WHY" ] || { [ $RC -gt 128 ] && WHY="killed by signal $((RC - 128))" || WHY="exited with $RC"; }
if [ $DONE = 0 ]; then
    if [ $((TRIED + 1)) -ge $ATTEMPTS_MAX ]; then last_boot "failed: boot start paused after $((TRIED + 1)) failed starts"
    else last_boot "failed after $t s"; fi
fi
rm -f $S/ui.pid
reap_console_apps
sleep 3
# only now: goggles that are being switched off end the UI too, and are off by this time
[ $STOPPED = 1 ] || record_crash "$WHY"
if ! pidof dji_glasses >/dev/null; then
    log "no UI running, restoring stock"
    setprop dji.glasses_service 1
fi
exit 0
