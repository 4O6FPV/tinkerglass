#!/system/bin/sh
# tinkerglass N3 boot launcher (flat /vendor file). Started once per boot by /vendor/b.so inside
# dji_sys (u:r:dji_services:s0); see docs/t1-enforcing.md. Reads the preload list from
# /data/tinkerglass/current/flat.index, stops the stock UI and starts dji_glasses with the flat
# /vendor preloads. Kill switch: touch /data/local/tmp/tg/DISABLED (b.so then does nothing).
# If the modded UI dies and nothing replaced it, the stock UI is started again.
S=/data/local/tmp/tg
LOG=$S/boot.log
log() { echo "[boot $(date +%T)] $1" >> $LOG 2>/dev/null; }
mkdir -p $S 2>/dev/null
log "start ctx=$(cat /proc/self/attr/current 2>/dev/null)"
[ "$(cat /sys/devices/platform/soc/soc:bootmode/bootmode 2>/dev/null)" = "1" ] && { log "charger mode, skip"; exit 0; }
[ -f $S/DISABLED ] && { log "DISABLED, stay stock"; exit 0; }

# One launcher at a time. The blackbox RCE executes each command twice (DUML retransmit)
# and service retries can resend it; without this lock two launchers wait for the stock
# UI together and both start dji_glasses.
LOCK=$S/launch.lock
take_lock() {
    mkdir -p $S 2>/dev/null
    if mkdir "$LOCK" 2>/dev/null; then echo $$ > "$LOCK/pid"; return 0; fi
    lp=$(cat "$LOCK/pid" 2>/dev/null)
    if [ -z "$lp" ]; then sleep 1; lp=$(cat "$LOCK/pid" 2>/dev/null); fi
    if [ -n "$lp" ] && kill -0 "$lp" 2>/dev/null; then return 1; fi
    rm -rf "$LOCK" 2>/dev/null
    if mkdir "$LOCK" 2>/dev/null; then echo $$ > "$LOCK/pid"; return 0; fi
    return 1
}
take_lock || { log "another launcher holds $LOCK, exit"; exit 0; }
trap 'rm -rf "$LOCK" 2>/dev/null' 0

INDEX=/data/tinkerglass/current/flat.index
[ -f "$INDEX" ] || { log "no flat.index, stay stock"; exit 0; }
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
setprop dji.glasses_service 0
for i in 1 2 3 4 5 6 7 8 9 10; do pidof dji_glasses >/dev/null || break; pkill -x dji_glasses; sleep 0.5; done
for i in 1 2 3 4; do pidof dji_glasses >/dev/null || break; pkill -9 -x dji_glasses; sleep 0.5; done
LD_PRELOAD="$P" TG_EXPECT=$N TG_CURRENT_DIR=/data/tinkerglass/current \
    /system/bin/dji_glasses -g -f > $S/ui.log 2>&1 < /dev/null &
UI=$!
echo $UI > $S/ui.pid
log "modded UI pid=$UI"
while kill -0 $UI 2>/dev/null; do
    if [ -f $S/stop ]; then
        log "stop requested"
        kill $UI 2>/dev/null
        sleep 1
        kill -9 $UI 2>/dev/null
        rm -f $S/stop
        reap_console_apps
        break
    fi
    sleep 1
done
wait $UI 2>/dev/null
log "modded UI exited rc=$?"
rm -f $S/ui.pid
reap_console_apps
sleep 3
if ! pidof dji_glasses >/dev/null; then
    log "no UI running, restoring stock"
    setprop dji.glasses_service 1
fi
exit 0
