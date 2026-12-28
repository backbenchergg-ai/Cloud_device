#!/bin/sh
# Virtual display launcher — sized for the Render FREE plan (512 MB RAM).
# Env overrides: SCREEN_WIDTH, SCREEN_HEIGHT, SCREEN_DEPTH, SCREEN_PROFILE.
W=${SCREEN_WIDTH:-1024}
H=${SCREEN_HEIGHT:-576}
D=${SCREEN_DEPTH:-16}

# sane numeric values only (never crash on a missing/odd env var)
case "$W" in ''|*[!0-9]*) W=1024 ;; esac
case "$H" in ''|*[!0-9]*) H=576 ;; esac
case "$D" in ''|*[!0-9]*) D=16 ;; esac

# free-plan memory cap (set SCREEN_PROFILE=full on a paid plan to unlock bigger screens)
if [ "${SCREEN_PROFILE:-free}" != "full" ]; then
  [ "$W" -gt 1024 ] && W=1024
  [ "$H" -gt 576 ] && H=576
fi

mkdir -p /tmp/.X11-unix
echo "[xvfb] starting ${W}x${H}x${D} on :0"
exec /usr/bin/Xvfb :0 -screen 0 "${W}x${H}x${D}" -ac -render -noreset -nolisten tcp
