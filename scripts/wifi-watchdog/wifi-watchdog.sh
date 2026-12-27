#!/system/bin/sh
# Wi-Fi watchdog for the ARZOPA P156W frame.
#
# Problem: while the screen sleeps (night mode), Android 8.1 looks for known
# networks only with PNO (hardware scheduled scans). This frame's Realtek RTW
# driver does not support PNO (wificond logs "NL80211_CMD_START_SCHED_SCAN
# failed: Operation not supported" every 5 s), so after any Wi-Fi drop at
# night the frame stays offline for about 20 minutes. Seen
# after a router reboot.
#
# Tested and rejected: "svc wifi disable/enable" and a direct
# IWifiManager.startScan ("service call wifi 18 ...") do nothing while the
# screen sleeps - Android drops the scan request. Only a screen wake works:
# the frame reconnects about 2 s after KEYCODE_WAKEUP.
#
# So: if the gateway has been unreachable for about 60 s while the screen
# sleeps, wake the screen with the backlight off, wait for Wi-Fi, and put the
# screen back to sleep. Started by wifi-watchdog.rc as an init service.

GATEWAY=192.168.1.1               # CHANGE: your router IP (the frame should use a static IP or a reservation)
CHECK_INTERVAL=30                # s between gateway pings
FAILS_BEFORE_ACTION=2            # 2 x 30 s = about 60 s offline
COOLDOWN=270                     # s to wait after a dark wake that failed (retry about every 5 min)
WAKE_TIMEOUT=30                  # s to wait for Wi-Fi during a dark wake
# The file paths can be set from the environment so a test can use temp files;
# the init service sets none of them.
NIGHT_MODE_FILE=${NIGHT_MODE_FILE:-/data/data/dev.aoframe/files/night-mode.json}
BACKLIGHT=${BACKLIGHT:-/sys/class/backlight/backlight/brightness}
STATE=${STATE:-/data/local/tmp/wifi-watchdog.brightness}
LOG=${LOG:-/data/local/tmp/wifi-watchdog.log}
AWAKE_STALL_SECONDS=180          # s of failed pings with the screen awake before a Wi-Fi restart
MAX_RESTARTS_PER_HOUR=3          # limit, so a real outage (router off) causes no restart loop
RESTARTS=${RESTARTS:-/data/local/tmp/wifi-watchdog.restarts}
PREFERRED_BSSID=""                            # OPTIONAL: BSSID of the access point the frame should stay on, e.g. 00:11:22:33:44:55. Empty = feature off.
MAX_WRONG_UNIT_RESTARTS_PER_HOUR=2           # if the preferred access point is down, do not loop
WRONG_UNIT_RESTARTS=${WRONG_UNIT_RESTARTS:-/data/local/tmp/wifi-watchdog.wrongunit}
MAX_LOCKOUT_CLEARS_PER_HOUR=6                # Android network lockouts cleared per hour (see clear_lockout)
LOCKOUT_CLEARS=${LOCKOUT_CLEARS:-/data/local/tmp/wifi-watchdog.lockouts}
LOCKOUT_WAKE_TIMEOUT=60                      # s to wait for Wi-Fi during the dark wake after a lockout clear

log() {
    # Keep the log small: start a new one at 64 KB.
    [ -f $LOG ] && [ $(wc -c < $LOG) -gt 65536 ] && mv $LOG $LOG.old
    echo "$(date '+%m-%d %H:%M:%S') $*" >> $LOG
}

gateway_ok() { ping -c1 -W2 $GATEWAY >/dev/null 2>&1; }
screen_asleep() { dumpsys power | grep -q 'mWakefulness=Asleep'; }

# Minutes since midnight for "HH:MM".
to_minutes() { echo $(( 10#${1%%:*} * 60 + 10#${1##*:} )); }

# True if the night-mode wake time is near (3 min before to 2 min after).
# Then the app's own wake trigger can fire during our dark wake, and our
# KEYCODE_SLEEP would leave the frame dark for the whole day.
near_scheduled_wake() {
    wake=$(sed -n 's/.*"wakeTime":"\([0-9]*:[0-9]*\)".*/\1/p' $NIGHT_MODE_FILE 2>/dev/null)
    [ -z "$wake" ] && return 1
    now=$(to_minutes $(date +%H:%M))
    diff=$(( now - $(to_minutes $wake) ))
    [ $diff -lt -720 ] && diff=$(( diff + 1440 ))
    [ $diff -gt 720 ] && diff=$(( diff - 1440 ))
    [ $diff -ge -3 ] && [ $diff -le 2 ]
}

# Undo a dark wake that did not finish (crash or reboot in the middle).
restore_brightness() {
    if [ -f $STATE ]; then
        settings put system screen_brightness $(cat $STATE)
        rm -f $STATE
        log "restored screen_brightness from $STATE"
    fi
}

# $1 = "restart": also restart Wi-Fi while the screen is woken (it counts as
# awake then, so svc wifi disable/enable works), and wait LOCKOUT_WAKE_TIMEOUT.
# Used after a lockout clear: without the restart, Android reconnects only at
# its next scan, which can take longer than the wake (seen on the reference
# frame: a clear, then two 30 s wakes without a link, back after 8 minutes).
dark_wake() {
    wake_ok=0
    timeout=$WAKE_TIMEOUT
    [ "$1" = restart ] && timeout=$LOCKOUT_WAKE_TIMEOUT
    settings get system screen_brightness > $STATE
    settings put system screen_brightness 1
    input keyevent KEYCODE_WAKEUP
    log "dark wake: screen woken, backlight minimum"
    i=0
    while [ $i -lt $timeout ]; do
        # Android applies screen_brightness about 1.5 s after the wake.
        # Turn the backlight fully off each time it comes on.
        [ "$(cat $BACKLIGHT)" != "0" ] && echo 0 > $BACKLIGHT
        # Restart mode: disable at 2 s (the wake is done), enable at 5 s.
        # No ping in between: Wi-Fi is off then.
        if [ "$1" = restart ]; then
            [ $i -eq 2 ] && log "dark wake: svc wifi disable/enable" && svc wifi disable
            [ $i -eq 5 ] && svc wifi enable
        fi
        if { [ "$1" != restart ] || [ $i -lt 2 ] || [ $i -ge 5 ]; } && gateway_ok; then
            log "dark wake: gateway reachable after ${i}s"
            wake_ok=1
            break
        fi
        sleep 1
        i=$((i + 1))
    done
    [ $i -ge $timeout ] && log "dark wake: gateway still unreachable after ${timeout}s (BSSID now: $(current_bssid))"
    # Sleep again only if the screen is still awake (nobody turned it off).
    screen_asleep || input keyevent KEYCODE_SLEEP
    sleep 1
    restore_brightness
}

# Current BSSID, or "none". Used to log roams.
current_bssid() {
    b=$(dumpsys wifi | sed -n 's/.*mWifiInfo.*BSSID: \([0-9a-fA-F:]*\).*/\1/p' | head -n 1)
    # All zeros means no link: it is not an access point.
    [ "$b" = "00:00:00:00:00:00" ] && b=""
    echo "${b:-none}"
}

# Number of the times in file $1 that are less than one hour old. Rewrites
# the file with only those times.
recent_count() {
    now=$(date +%s)
    kept=""
    count=0
    for t in $(cat $1 2>/dev/null); do
        if [ $((now - t)) -lt 3600 ]; then
            kept="$kept $t"
            count=$((count + 1))
        fi
    done
    echo $kept > $1
    echo $count
}

# Hourly limit for an action. $1 = reason for the log, $2 = file with the
# action times, $3 = limit per hour. Records the time and returns 0 when the
# action may run; logs and returns 1 when the limit is reached.
under_limit() {
    n=$(recent_count $2)
    if [ $n -ge $3 ]; then
        log "$1, restart limit reached ($n in the last hour): no action"
        return 1
    fi
    echo "$(cat $2) $(date +%s)" > $2
}

# svc wifi disable/enable, then wait up to WAKE_TIMEOUT s for the gateway.
# Screen awake only: it does nothing while the screen sleeps. $1 = reason.
restart_wifi() {
    log "$1, screen awake: svc wifi disable/enable (BSSID before: $(current_bssid))"
    svc wifi disable
    sleep 3
    svc wifi enable
    i=0
    while [ $i -lt $WAKE_TIMEOUT ]; do
        gateway_ok && break
        sleep 1
        i=$((i + 1))
    done
    if [ $i -ge $WAKE_TIMEOUT ]; then
        log "wifi restart: gateway still unreachable after ${WAKE_TIMEOUT}s (BSSID now: $(current_bssid))"
    else
        log "wifi restart: gateway reachable after ${i}s (BSSID after: $(current_bssid))"
    fi
}

# Restart Wi-Fi within an hourly limit. $1 = reason for the log, $2 = file
# with the restart times, $3 = limit per hour. Returns 1 (and does nothing)
# when the limit is reached.
wifi_restart() {
    under_limit "$1" $2 $3 || return 1
    restart_wifi "$1"
}

# Android lockout: after about 5 association rejections in a row, Android 8.1
# marks the saved network TEMPORARY_DISABLED and does not connect to it for
# 5 minutes. svc wifi disable/enable and a screen wake do not clear this.
# On the reference frame, a roam to a mesh node that rejects the frame starts
# it. Prints the network ID of a locked-out saved network, or nothing.
# (The ID line starts with "* " for the current network and "- " for a
# disabled one.)
locked_out_network() {
    dumpsys wifi 2>/dev/null | sed -n '/^[-* ]*ID: [0-9]/h; /NetworkSelectionStatus NETWORK_SELECTION_TEMPORARY_DISABLED/{x;s/^[-* ]*ID: \([0-9]*\).*/\1/p;q;}'
}

# Clear the lockout of network $1 with IWifiManager.enableNetwork(netId,
# disableOthers=false): transaction 16 on Android 8.1 (AOSP IWifiManager.aidl,
# android-8.1.0_r1; 15 is removeNetwork, so do not change the number without
# checking the AIDL of your build). It runs as the system user (uid 1000):
# Android refuses root (uid 0), because root did not create the network.
clear_lockout() {
    r=$(su 1000 -c "service call wifi 16 i32 $1 i32 0" 2>&1)
    case "$r" in
        *"00000000 00000001"*) log "android lockout of network $1 cleared (enableNetwork)" ;;
        *) log "android lockout of network $1: enableNetwork failed: $r" ;;
    esac
}

# True when a lockout exists and the hourly limit still allows clearing it.
lockout_clearable() {
    [ -n "$(locked_out_network)" ] && [ $(recent_count $LOCKOUT_CLEARS) -lt $MAX_LOCKOUT_CLEARS_PER_HOUR ]
}

# One check, run every CHECK_INTERVAL seconds by the loop at the end.
# State between checks: fails, awake_fails, last_bssid.
check_once() {
    # Log each roam: the BSSID changed since the last check.
    b=$(current_bssid)
    if [ "$b" != "$last_bssid" ] && [ "$b" != "none" ] && [ "$last_bssid" != "none" ]; then
        log "roam: BSSID $last_bssid -> $b"
    fi
    [ "$b" != "none" ] && last_bssid=$b
    # Frame on the wrong access point: on the reference frame the stalls
    # began on a second mesh node, about 50 minutes after a roam to it. Restart
    # Wi-Fi so the frame reconnects to the preferred node. Own hourly limit,
    # so these restarts never use up the stall budget. Screen awake only:
    # svc wifi disable/enable does nothing while the screen sleeps. When the
    # limit is reached, the normal stall checks below still run.
    if [ -n "$PREFERRED_BSSID" ] && [ "$b" != "none" ] && [ "$b" != "$PREFERRED_BSSID" ] && [ "$(settings get global wifi_on)" = "1" ] && ! screen_asleep; then
        if wifi_restart "frame on wrong unit ($b)" $WRONG_UNIT_RESTARTS $MAX_WRONG_UNIT_RESTARTS_PER_HOUR; then
            last_bssid=$(current_bssid)
            return
        fi
    fi
    if [ "$(settings get global wifi_on)" != "1" ] || gateway_ok; then
        fails=0
        awake_fails=0
        return
    fi
    # Android lockout of the saved network: clear it and reconnect at once,
    # instead of waiting up to 5 minutes. Own hourly limit.
    net=$(locked_out_network)
    if [ -n "$net" ] && under_limit "android lockout of network $net" $LOCKOUT_CLEARS $MAX_LOCKOUT_CLEARS_PER_HOUR; then
        clear_lockout $net
        fails=0
        awake_fails=0
        if ! screen_asleep; then
            restart_wifi "android lockout cleared"
        elif near_scheduled_wake; then
            log "android lockout cleared, scheduled wake is near: no dark wake"
        else
            dark_wake restart
        fi
        return
    fi
    # Long stall with the screen awake: restart Wi-Fi.
    if ! screen_asleep; then
        awake_fails=$((awake_fails + 1))
        if [ $((awake_fails * CHECK_INTERVAL)) -ge $AWAKE_STALL_SECONDS ]; then
            awake_fails=0
            fails=0
            wifi_restart "wifi stall for ${AWAKE_STALL_SECONDS}s" $RESTARTS $MAX_RESTARTS_PER_HOUR
        fi
        return
    fi
    awake_fails=0
    fails=$((fails + 1))
    [ $fails -lt $FAILS_BEFORE_ACTION ] && return
    fails=0
    if near_scheduled_wake; then
        log "gateway unreachable, scheduled wake is near: no action"
        return
    fi
    dark_wake
    # The cool-down is for a long outage only. After a wake that got the gateway
    # back, the next drop can come within seconds: handle it like the first one.
    [ $wake_ok = 1 ] && return
    # A lockout that started during the wake is cleared at the next check,
    # not after the cool-down.
    lockout_clearable || sleep $COOLDOWN
}

# A test sources this file with WATCHDOG_SOURCE_ONLY=1 and calls the functions.
[ -n "$WATCHDOG_SOURCE_ONLY" ] && return 0

log "started"
restore_brightness
sleep 120                        # let Wi-Fi connect after boot
fails=0
awake_fails=0
last_bssid=$(current_bssid)
while true; do
    sleep $CHECK_INTERVAL
    check_once
done
