# WebWatch — self-hosted store monitor
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    WEBWATCH_HOST=0.0.0.0 \
    WEBWATCH_PORT=8000 \
    WEBWATCH_DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# Set to "false" for a smaller image without the headless browser (no screenshots / JS rendering).
ARG WITH_BROWSER=true
COPY --from=build /app /app
RUN mkdir -p /data && chown node:node /data
RUN if [ "$WITH_BROWSER" = "true" ]; then npx -w server playwright install --with-deps chromium && rm -rf /var/lib/apt/lists/*; fi
USER node
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WEBWATCH_PORT||8000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server/dist/main.js"]
