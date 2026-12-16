FROM grafana/mcp-grafana:2.7.0 AS mcp

FROM tailscale/tailscale:v1.106.6 AS tailscale

FROM apify/actor-node:22

# Statically linked Go binaries (CGO_ENABLED=0), they run fine on the Alpine-based Apify image.
COPY --from=mcp /app/mcp-grafana /usr/local/bin/mcp-grafana
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/

COPY --chown=myuser:myuser package*.json ./
RUN npm --quiet set progress=false \
    && npm install --omit=dev --omit=optional \
    && rm -rf ~/.npm

COPY --chown=myuser:myuser . ./

CMD ["node", "src/main.js"]
