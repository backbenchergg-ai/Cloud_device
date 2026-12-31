# Virtual RDP — full Linux desktop (Xvfb + fluxbox + Chromium) streamed via noVNC
# Tuned for the Render FREE plan (512 MB): light boot, 16-bit color, delayed Chromium.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    SCREEN_WIDTH=1024 \
    SCREEN_HEIGHT=576 \
    SCREEN_DEPTH=16 \
    DISPLAY=:0 \
    DATA_DIR=/data \
    NOVNC_DIR=/usr/share/novnc \
    PORT=10000 \
    NODE_ENV=production

RUN apt-get update && apt-get install -y --no-install-recommends \
        xvfb \
        x11vnc \
        fluxbox \
        chromium \
        xdotool \
        novnc \
        supervisor \
        nodejs \
        npm \
        ca-certificates \
        fonts-liberation \
        fonts-noto-core \
        fonts-noto-color-emoji \
        procps \
    && rm -rf /var/lib/apt/lists/*

# fbsetbg pops an xmessage dialog on the desktop at boot when no wallpaper app
# exists — remove it so the desktop starts clean.
RUN rm -f /usr/bin/fbsetbg

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY src ./src
COPY public ./public
COPY supervisord.conf /app/supervisord.conf
COPY vnc-proxy.js /app/vnc-proxy.js
COPY start-desktop.sh /app/start-desktop.sh
COPY start-chromium.sh /app/start-chromium.sh
RUN chmod +x /app/start-desktop.sh /app/start-chromium.sh

# Chromium profile lives here (mount a Render disk at /data to keep logins)
RUN mkdir -p /data/chrome-profile /data/chrome-home

EXPOSE 10000

CMD ["/usr/bin/supervisord", "-c", "/app/supervisord.conf"]
