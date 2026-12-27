# CloudDevice

A self-hosted **cloud browser workspace** for opening public websites, interacting with pages, manually signing in to Google, and running a simple auto-clicker. Built with Node.js, Express, Playwright, and packaged Chromium.

## What is included

- Isolated browser contexts for each cloud session
- Live screenshot preview and URL navigation
- Back, forward, and reload controls
- Detection of visible page elements for clicking and typing
- Manual Google sign-in inside the cloud browser
- Configurable auto-clicker with a 1–60 second interval
- Session and activity dashboard
- Optional production access password with an HttpOnly session cookie
- Render Blueprint configuration in `render.yaml`

> Google credentials and other text entered through the workspace are sent to the current browser page once. They are not saved in session state, activity logs, or application logs. Closing a session discards its browser context.

## Run locally

Requirements: Node.js 20.11 or newer.

```bash
npm ci
npm run dev
```

Open `http://localhost:10000`. The first browser launch extracts the npm-packaged Chromium binary; no separate Playwright browser download is required.

To use an existing Playwright browser installation instead:

```bash
npm run setup:browser
CLOUD_DEVICE_CHROMIUM=playwright npm run dev
```

You can also provide `CHROMIUM_EXECUTABLE_PATH=/path/to/chrome` to use an existing Chrome/Chromium executable.

## Use the browser

1. Select **New browser** and enter a name and an optional public HTTP/HTTPS URL.
2. Use **Google** in the browser toolbar, or enter `https://accounts.google.com/`, to open Google sign-in.
3. Wait for the page to load, then select an element in **Elements**.
4. Use the click icon to interact with it, or select it and use **Type into selected element**.
5. Open **Auto clicker**, choose an element (or provide a CSS selector), set an interval, and select **Start**.

The auto-clicker stops when the page navigates or the session closes. Some websites, Google challenges, CAPTCHAs, and two-factor flows may require manual interaction or may block datacenter/cloud IP addresses.

## Render deployment

The repository includes a Render Blueprint in `render.yaml`.

1. Push this repository to GitHub.
2. In Render, choose **New → Blueprint** and connect `backbenchergg-ai/Cloud_device`.
3. Select the branch containing this `render.yaml` and create the Blueprint.
4. When Render asks for `CLOUD_DEVICE_PASSWORD`, enter a strong, unique password. It is intentionally not committed to Git.
5. Deploy and open the generated service URL.

The service binds to `0.0.0.0:$PORT`, uses `npm ci` for the build, and runs `npm start`. `NODE_ENV=production` makes the access password mandatory; the server will not start without it.

For a manual Web Service deployment, use:

- **Build command:** `npm ci`
- **Start command:** `npm start`
- **Environment:** `NODE_ENV=production`, `CLOUD_DEVICE_PASSWORD=<your-password>`, `CLOUD_DEVICE_CHROMIUM=packaged`

Render free instances are ephemeral and may sleep. Browser sessions and activity are held in memory, so they disappear after a restart. Use a paid/more capable plan for multiple simultaneous browser sessions or production workloads.

## Security and limits

- Production API routes and screenshots require the workspace password.
- Only public HTTP/HTTPS URLs are allowed by default. Local/private addresses are blocked unless `ALLOW_LOCAL_BROWSER=true` is explicitly set for local development; never enable that on a public deployment.
- Browser contexts are isolated, but this is a small self-hosted app, not an enterprise-grade isolation or compliance solution. Do not use it with sensitive accounts on an untrusted deployment.
- “Every website” means any reachable public HTTP/HTTPS site; individual sites can still block automation, require interaction, or be unavailable.

## Project structure

```text
server/index.js       Express API and browser session manager
public/index.html     Workspace shell and dialogs
public/styles.css     Responsive dashboard and browser UI
public/app.js         Dashboard and browser interactions
render.yaml           Render Blueprint
```
