# Cloud Device — Virtual RDP

একটা সম্পূর্ণ **ভার্চুয়াল RDP** — তোমার ফোন বা ল্যাপটপের ব্রাউজারেই একটা ফুল ডেস্কটপ চলবে, সেখানে সত্যিকারের Chromium ব্রাউজার খোলা থাকবে। স্ক্রিনের **যেকোনো জায়গায় টাচ/ক্লিক/টাইপ/স্ক্রল** কাজ করবে — ঠিক RDP-র মতো। Google লগইন একবার করলে সেভ থাকে, আর সাথে অটো ক্লিকারও আছে।

A full Linux desktop (Xvfb + fluxbox + **real Chromium**) streamed to any browser via **noVNC** — like RDP in a tab. Deployable to **Render** in a few clicks.

- **Everything is touchable** — the whole desktop framebuffer is streamed; taps, drags, scroll and the on-screen keyboard work everywhere (this fixes the old version where only the URL bar worked).
- **Google login that sticks** — Chromium's profile lives on the persistent disk; sign in once, stay signed in.
- **Settable auto clicker** — desktop-level clicking at any screen position, on a schedule, with stop limits.
- **One password** for the whole desktop (`ACCESS_PASSWORD`).

## Deploy to Render — step by step

### Option A — Blueprint (easiest)

1. Go to [dashboard.render.com](https://dashboard.render.com) → **New +** → **Blueprint**.
2. Pick this repository (`Cloud_device`). Render reads `render.yaml` automatically.
3. Render generates a random **`ACCESS_PASSWORD`** when the variable is missing. Review it in **Render → Environment**, or replace it with your own strong password before deploying.
4. Click **Apply**. First build takes ~4–6 minutes (installs the desktop stack).
5. Open your service URL → sign in with the password → the desktop appears with Chromium already open.

### Option B — Manual

1. Render Dashboard → **New +** → **Web Service**.
2. Connect GitHub and pick this repository.
3. **Runtime:** Docker (the Dockerfile is detected automatically).
4. **Instance type:** Free works for testing; **Starter** is smoother and is required for the persistent disk (Google login across redeploys).
5. Add environment variables (at minimum `ACCESS_PASSWORD`).
6. **Create Web Service** and wait for the build.

### Option C — Render CLI

```bash
npm i -g @renderinc/cli
render login
render blueprint launch
```

### Environment variables

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `10000` | Set by Render automatically. |
| `ACCESS_PASSWORD` | Generated when missing | Password gate for the desktop + panel. Review or replace the generated value in Render. |
| `SCREEN_WIDTH` / `SCREEN_HEIGHT` | `1024` / `576` | Virtual desktop resolution. The free-plan profile caps at 1024×576. |
| `DATA_DIR` | `/data` | Where the Chromium profile lives. Keep it on the disk mount. |

## How to use

1. **Open the service URL** → desktop loads full-screen, Chromium already open. Tap anything — it just works.
2. **Type / search**: tap Chromium's address bar directly, or use noVNC's on-screen keyboard (left toolbar button on mobile). Physical keyboards work too.
3. **Google login**: go to `accounts.google.com` inside the desktop, sign in once — the session persists on disk (`/data/chrome-profile`).
4. **Control panel** at `/panel` (open it in a second tab):
   - *Go to URL* — type an address, it opens in the desktop browser for you.
   - *Auto Clicker* — set X/Y position, interval, single/double, left/right, optional "stop after N clicks" (0 = run forever). Up to 3 clickers at once.
   - *Restart Chromium* — one tap if the browser ever freezes.
5. noVNC side menu (left edge) has: clipboard, fullscreen, on-screen keyboard, quality settings.

## Google login persistence

- **Paid plan + disk** (`render.yaml` has the commented `disk:` block): profile persists on `/data` → logins survive restarts **and** deploys. Uncomment the disk block and switch `plan` to `starter`.
- **Free plan**: no disk — every restart/redeploy resets the profile, so you log in again.

Cloud-IP tips for Google sign-in: the browser here is a real headful Chromium on a desktop (not headless automation), which avoids most "browser not secure" blocks. If Google shows "unusual traffic", wait a bit and retry; complete sign-in once and it stays.

## Auto clicker details

- Clicks are sent at the **desktop level** (xdotool), so they work on any app — browser, dialogs, anywhere.
- Screen coordinates are 1280×720 by default (matches `SCREEN_WIDTH`/`SCREEN_HEIGHT`).
- Interval minimum 100 ms; unlimited runs are stopped manually from the panel.
- Multiple clickers (up to 3) can run simultaneously — set different X/Y targets for multi-point clicking.

## Running locally

```bash
docker build -t cloud-device .
docker run -p 10000:10000 -v "$PWD/data:/data" -e ACCESS_PASSWORD=secret123 cloud-device
# open http://localhost:10000
```

## Architecture

```
Your browser ──► Node control server (port 10000, password-gated)
                  ├── noVNC viewer (static) ──── WebSocket /websockify ──┐
                  ├── panel (URL bar, auto clicker API)                 │ TCP
                  └── xdotool clicks / URL typing                       ▼
                                                        x11vnc (:5900, localhost only)
                                                              ▼
                              Xvfb virtual display :0  ◄── fluxbox ◄── Chromium (profile on /data)
```

- Render exposes only **one port** — the Node server terminates the browser's WebSocket and forwards raw RFB bytes to the internal VNC server, so everything runs through `https://your-app.onrender.com`.
- The bridge sends the RFB client version immediately on connection. This avoids libvncserver's silent-connection probe error and the noVNC "Connecting..."/reconnect loop.
- `supervisord` keeps all five processes (Xvfb, fluxbox, Chromium, x11vnc, Node) alive; Chromium restarts itself if it crashes.

## Security notes

- **Always set `ACCESS_PASSWORD`** — production startup now refuses to run without it. Anyone with the URL could otherwise use your desktop and its logged-in sessions.
- x11vnc listens on localhost only; the only way in is through the password-checked Node server and WebSocket bridge.
- The password cookie is HMAC-derived and `HttpOnly`.

## Troubleshooting

### noVNC says "Failed to connect to server" / "noVNC encountered an error"
The noVNC page can load while the WebSocket/RFB connection is still failing. Check **Render → your service → Logs** and `/api/diag`:

- `webSocketsHandshake: unknown connection error` → the bridge/probe connected silently. The current bridge sends `RFB 003.008` immediately and the status probe does the same; redeploy this version rather than the older raw-relay version.
- `x11vnc` restart-looping or marked **FATAL** → the X display was not ready when it started (boot race) or memory ran out. `supervisord.conf` makes x11vnc / fluxbox / Chromium wait for the X display socket and retry.
- Processes dying randomly / "Out of memory" → the free plan (512 MB) is maxed out. Set `SCREEN_WIDTH=1024` and `SCREEN_HEIGHT=576` (Render → Environment) and/or upgrade to Starter. Chromium also starts with low-memory flags.
- After every change: **Manual Deploy → Deploy latest commit**, then check that `/healthz` returns `{"ok":true}` and `/api/status` reports `vnc:true` before opening the desktop again.

Run the bridge regression tests with `npm test`.

### `/api/status` returns 500
Fixed — a variable-shadowing bug in `server.js` crashed that endpoint. Redeploy with the updated file.

### The desktop opens without asking for a password
Production now refuses to start when `ACCESS_PASSWORD` is missing. The Blueprint uses `generateValue: true` to create a random value when needed; for an existing manually configured Web Service, set it in **Render → Environment → `ACCESS_PASSWORD`**, then manually redeploy. Do not deploy an unprotected desktop.

## Free plan notes

- 512 MB RAM: fine for one Chromium with a few tabs; heavy sites may feel slow.
- Free services sleep after ~15 min idle — opening the URL wakes them (~30 s).
- For 24/7 + persistent Google login: **Starter plan + 1 GB disk**.
