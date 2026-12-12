# Hosted (Streamable HTTP) deployment of the beaconcha.in MCP server.
#
#   docker build -t beaconchain-mcp mcp/
#   docker run --rm -p 3000:3000 -e BEACONCHAIN_API_KEY=<key> beaconchain-mcp
#
# The endpoint is then available at http://localhost:3000/mcp and
# http://localhost:3000/healthz. Build from the repository root so the LICENSE
# and lockfile are in context: docker build -f mcp/Dockerfile .
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV BEACONCHAIN_HTTP_PORT=3000
ENV BEACONCHAIN_HTTP_HOST=0.0.0.0

COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY mcp/src ./src
COPY mcp/README.md mcp/LICENSE ./

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${BEACONCHAIN_HTTP_PORT}/healthz" || exit 1

CMD ["node", "src/http.js"]
