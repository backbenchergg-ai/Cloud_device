#!/bin/sh
# Chromium launcher — starts LAST so the VNC chain is fully up before the
# browser claims its RAM (Render free plan = 512 MB).
export DISPLAY=${DISPLAY:-:0}

i=0
while [ ! -e /tmp/.X11-unix/X0 ] && [ "$i" -lt 120 ]; do
  sleep 0.5
  i=$((i+1))
done
if [ ! -e /tmp/.X11-unix/X0 ]; then
  echo "[chromium] X display never appeared — giving up"
  exit 1
fi

# give x11vnc + node a moment to bind first
sleep 12

W=${SCREEN_WIDTH:-1024}
H=${SCREEN_HEIGHT:-576}
case "$W" in ''|*[!0-9]*) W=1024 ;; esac
case "$H" in ''|*[!0-9]*) H=576 ;; esac
if [ "${SCREEN_PROFILE:-free}" != "full" ]; then
  [ "$W" -gt 1024 ] && W=1024
  [ "$H" -gt 576 ] && H=576
fi

mkdir -p /data/chrome-profile /data/chrome-home
export HOME=/data/chrome-home
export XDG_CONFIG_HOME=/data/chrome-home/.config
export XDG_CACHE_HOME=/data/chrome-home/.cache

echo "[chromium] launching light-mode browser ${W}x${H}"
exec /usr/bin/chromium \
  --no-sandbox \
  --disable-dev-shm-usage \
  --disable-gpu \
  --disable-software-rasterizer \
  --disable-crash-reporter \
  --disable-session-crashed-bubble \
  --disable-infobars \
  --disable-notifications \
  --disable-extensions \
  --disable-background-networking \
  --disable-default-apps \
  --disable-sync \
  --disable-features=IsolateOrigins,site-per-process,Translate \
  --renderer-process-limit=1 \
  --js-flags=--max-old-space-size=128 \
  --disk-cache-size=1048576 \
  --media-cache-size=1048576 \
  --mute-audio \
  --no-first-run \
  --noerrdialogs \
  --start-maximized \
  --window-size=${W},${H} \
  --user-data-dir=/data/chrome-profile
