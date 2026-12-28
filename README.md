# Cloud Device — Cloud Browser + Auto Clicker

A **cloud browser** you control like a remote desktop (RDP-style): a real Chromium browser runs on the server, its screen is streamed to your browser tab, and your mouse/keyboard control it — from any device.

- **All websites** supported (type any URL or search term)
- **Google login supported** — sign in once inside the cloud browser; the session is saved in the server-side browser profile
- **Android-style multi-point Auto Clicker** (Auto Clicker 4 style): click / double-click / long-press / swipe steps, per-step delay, button and jitter, endless or fixed cycles
- **Render-ready** — Dockerfile + Blueprint included

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/backbenchergg-ai/Cloud_device)

## Deploy on Render

### Option A — Blueprint (easiest)
1. Click the **Deploy to Render** button above (or: Render Dashboard → **New +** → **Blueprint** → select this repo).
2. Confirm the plan (**free**) and click **Apply**.
3. First build takes 5–10 minutes (Chromium + system deps are downloaded during the build).
4. Open your service URL — the cloud browser loads with Google on screen.

### Option B — Manual Web Service
1. Render Dashboard → **New +** → **Web Service** → connect this repo.
2. **Runtime:** Docker. **Plan:** Free (or higher).
3. Click **Create Web Service**.

### Environment variables (Render → Environment)
| Key | Default | What it does |
|---|---|---|
| `VIEWPORT_WIDTH` | `1920` | Cloud browser screen width |
| `VIEWPORT_HEIGHT` | `1080` | Cloud browser screen height |
| `MAX_SESSIONS` | `1` | Max parallel browser sessions (keep 1 on the free plan) |
| `JPEG_QUALITY` | `65` | Stream quality (30–90). Lower = smoother on slow networks |
| `IDLE_SESSION_MS` | `900000` | Close an idle browser after this many ms (frees RAM) |
| `BASIC_AUTH_USER` / `BASIC_AUTH_PASS` | *(off)* | Set both to password-protect the app |

## Google login
1. Open the app → click **Google Login** (or type `accounts.google.com`).
2. Sign in inside the streamed screen — keyboard capture is on by default.
3. If Google shows a captcha / "unusual traffic", solve it right on the streamed screen — it is a real browser, so this works. Cloud IPs sometimes trigger this; it is normal for every cloud browser.
4. Your login stays in the browser profile for the session. **Note:** on the **free** plan the disk is ephemeral — after a redeploy/restart you may need to sign in again. For a permanent login session, upgrade to a paid plan and uncomment the `disk:` block in `render.yaml` (profile is stored at `/app/data/profiles`).

## Auto Clicker (Auto Clicker 4 style)
1. Set the default **delay after each step**, then click **Pick point on screen** and click any place on the streamed screen — a step is added. Repeat to build a multi-point sequence.
2. Each step can be **click / double / longpress / swipe** (for swipe fill X2, Y2 and duration), each with its own delay, mouse button (left/right/middle) and random **jitter** in pixels.
3. Set **Cycles** (0 = endless) and press **Start Auto Clicker**. The sequence runs **on the server** — you can close your browser tab and it keeps clicking until you press Stop (or the service restarts).
4. **Stop** ends it anytime.

## Text & keyboard
- Keyboard capture is on by default: what you type goes to the cloud browser. Typing in the address bar targets the address bar, as usual.
- The **Text helper** box sends any text (Bangla/Unicode works) into the focused field of the remote page — handy for Bangla typing or long pastes.

## Honest limitations (please read)
- **Render runs Linux containers only.** A full **Windows RDP** (a real Windows desktop) is **not possible on Render** — that needs a Windows VPS (Azure, AWS, Contabo, etc.). This app gives you the closest thing Render allows: full remote control of a real desktop-class browser, RDP-style, streamed to you.
- **Free plan = 512 MB RAM.** Chromium runs, but heavy sites can be slow. For stability use `JPEG_QUALITY=50` and keep `MAX_SESSIONS=1`; upgrade the plan for daily heavy use.
- The auto clicker clicks inside the same browser session you see — it cannot click outside the browser.

## Local development (optional)
```bash
npm install
npx playwright install chromium   # one time
npm start                         # http://localhost:10000
```

## Tech
Node.js + Express + Playwright (Chromium) + ws.
Screen streaming via Chrome DevTools Protocol screencast; mouse/keyboard via Playwright input APIs; auto clicker runs server-side.
