# Virtual RDP — full Linux desktop (Xvfb + fluxbox + Chromium) streamed via noVNC
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    SCREEN_WIDTH=1280 \
    SCREEN_HEIGHT=720 \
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

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY src ./src
COPY public ./public
COPY supervisord.conf /app/supervisord.conf

# Chromium profile lives here (mount a Render disk at /data to keep logins)
RUN mkdir -p /data/chrome-profile /data/chrome-home

EXPOSE 10000

CMD ["/usr/bin/supervisord", "-c", "/app/supervisord.conf"]
