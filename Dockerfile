# Telegram Hub gateway: one small process, state in one SQLite file under /data.
FROM node:26-slim AS build
WORKDIR /app
COPY . .
RUN npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45 AS tailscale

FROM node:26-slim
ENV NODE_ENV=production \
    HUB_DB_PATH=/data/hub.sqlite \
    HUB_CONFIG=/config/hub.config.json \
    HUB_PORT=8080
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/sdk/package.json ./packages/sdk/package.json
COPY --from=build /app/packages/sdk/dist ./packages/sdk/dist
COPY --from=build /app/packages/gateway/package.json ./packages/gateway/package.json
COPY --from=build /app/packages/gateway/dist ./packages/gateway/dist
COPY --from=build /app/packages/cli/package.json ./packages/cli/package.json
COPY --from=build /app/packages/cli/dist ./packages/cli/dist
COPY --from=build /app/hub-start.sh ./hub-start.sh
# Used only when TS_AUTHKEY is set, to deliver events to tailnet addresses.
COPY --from=tailscale /usr/local/bin/tailscaled /usr/local/bin/tailscale /usr/local/bin/
# node:*-slim has no CA bundle: Node carries its own roots, Go's tailscale CLI does not (it fails
# to verify api.tailscale.com when it exchanges the OAuth secret for an auth key).
COPY --from=tailscale /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN mkdir -p /data /config && chown node:node /data
USER node
# No VOLUME instruction: Railway refuses to build a Dockerfile that declares one. Mount /data
# at run time instead (docker run -v, or a Railway volume).
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.HUB_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["/app/hub-start.sh"]
