FROM node:24-slim

WORKDIR /app

# Install production dependencies from package-lock.json cleanly
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy runtime source modules
COPY src ./src

# Run as unprivileged user with writable mount points
RUN mkdir -p /app/data /app/credentials && chown -R node:node /app
USER node

HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 \
  CMD node -e 'const fs=require("fs");const h=JSON.parse(fs.readFileSync("/app/data/health.json","utf8"));const now=Date.now();const updAge=now-Date.parse(h.updated_at||"");if(h.status!=="ok"||!Number.isFinite(updAge)||updAge>180000)process.exit(1);if(h.auto_connect!==false){if(!h.ws_connected){const discAge=now-Date.parse(h.ws_disconnected_since||"");if(!Number.isFinite(discAge)||discAge>180000||h.uptime_sec>=60&&!h.last_ws_heartbeat_at)process.exit(1);}else{const wsAge=now-Date.parse(h.last_ws_heartbeat_at||"");if(!Number.isFinite(wsAge)||wsAge>180000)process.exit(1);}}'

CMD ["node", "src/main.mjs"]
