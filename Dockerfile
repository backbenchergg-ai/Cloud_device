# Real Chromium with all system dependencies (matches the installed playwright version)
FROM node:20-bookworm-slim

WORKDIR /app

# Skip the npm postinstall browser download (we install chromium explicitly below)
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV NODE_ENV=production

COPY package.json ./
RUN npm install --omit=dev

# Install the Chromium build matching the installed playwright package + system deps
RUN npx playwright install --with-deps chromium

COPY . .

ENV PORT=10000
ENV PROFILE_DIR=/app/data/profiles
EXPOSE 10000

CMD ["npm", "start"]
