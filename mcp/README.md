# beaconcha.in MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server that exposes the
beaconcha.in Ethereum beacon chain API as tools, so chat agents and coding assistants
can query slots, epochs, validators, rewards, execution requests, deposits,
withdrawals and execution layer data without hand writing HTTP requests.

It ships four discovery tools on top of 41 data tools. The discovery tools read the
same OpenAPI document the explorer serves on `/api/v1/docs`
(`static/openapi/bundled.yaml`), so an agent can find and call every documented
endpoint, including ones without a dedicated tool.

Two transports are included: **stdio** for desktop hosts, and **Streamable HTTP**
for web connectors and shared deployments.

## Quick start

Requires Node.js 20 or newer.

```bash
npx -y @beaconchain/mcp-server      # run directly from npm
```

or from a checkout of this repository:

```bash
cd mcp
npm install
npm start
```

Register the server with your MCP host. Claude Desktop
(`claude_desktop_config.json`), Cursor (`~/.cursor/mcp.json`), VS Code and most other
hosts share this format:

```json
{
  "mcpServers": {
    "beaconchain": {
      "command": "npx",
      "args": ["-y", "@beaconchain/mcp-server"],
      "env": {
        "BEACONCHAIN_API_KEY": "your_api_key"
      }
    }
  }
}
```

With Claude Code:

```bash
claude mcp add beaconchain -- npx -y @beaconchain/mcp-server
```

Running from a local checkout instead: use `"command": "node"` and the absolute path
of `src/index.js`.

## HTTP transport

For hosts that cannot spawn a process (web connectors, ChatGPT, a shared team
endpoint), run the server over Streamable HTTP:

```bash
npm run start:http                       # POST http://localhost:3000/mcp
```

or in a container:

```bash
docker build -f mcp/Dockerfile -t beaconchain-mcp .
docker run --rm -p 3000:3000 -e BEACONCHAIN_API_KEY=your_api_key beaconchain-mcp
```

Endpoints:

| Path       | Purpose                                                     |
| ---------- | ----------------------------------------------------------- |
| `POST /mcp`| MCP JSON-RPC requests (stateless, one server per request)    |
| `GET /healthz` | Liveness probe with version and config                 |

The HTTP transport runs stateless, so it scales horizontally without sticky
sessions. Callers can bring their own key with `Authorization: Bearer <key>` or
`x-beaconchain-apikey: <key>`; otherwise the server's `BEACONCHAIN_API_KEY` is used.
CORS is permissive by default (configurable), and each client IP gets a request
budget.

## Configuration

| Variable                              | Default                | Purpose                                                                       |
| ------------------------------------- | ---------------------- | ----------------------------------------------------------------------------- |
| `BEACONCHAIN_API_URL`                 | `https://beaconcha.in` | API base url, e.g. `https://hoodi.beaconcha.in` for Hoodi testnet data.        |
| `BEACONCHAIN_API_KEY`                 | none                   | Optional API key, sent as the `apikey` header. The free tier works without it. |
| `BEACONCHAIN_TIMEOUT_MS`              | `30000`                | Per request timeout.                                                          |
| `BEACONCHAIN_MAX_RESPONSE_CHARS`      | `60000`                | Output budget per tool call. Larger payloads are trimmed with paging metadata. |
| `BEACONCHAIN_OPENAPI_FILE`            | fetched from the API   | Local OpenAPI file for the discovery tools (useful offline).                   |
| `BEACONCHAIN_CACHE_TTL_MS`            | `60000`                | Cache identical GETs for this long, `0` disables the cache.                    |
| `BEACONCHAIN_RATE_LIMIT_PER_MINUTE`   | `10`                   | Client side throttle (free tier budget), `0` disables it.                      |
| `BEACONCHAIN_MAX_RETRIES`             | `2`                    | Retries for 429/5xx/network errors, honouring `Retry-After`.                   |
| `BEACONCHAIN_HTTP_PORT` / `_HOST`     | `3000` / `0.0.0.0`     | Listen address of the HTTP entry point.                                       |
| `BEACONCHAIN_HTTP_RATE_LIMIT_PER_MINUTE` | `60`                | Per IP budget on the HTTP endpoint, `0` disables it.                          |
| `BEACONCHAIN_HTTP_ALLOWED_ORIGINS`    | `*`                    | Comma separated CORS origin allowlist.                                        |

The free tier allows 10 requests per minute per IP and caches responses for one
minute. Identical queries are served from the local cache, calls are throttled
before they reach the API, and a 429 carries the server's `Retry-After` back into
the retry delay, so an eager agent does not burn its budget.

## Tools

### Discovery

| Tool                   | Description                                                                 |
| ---------------------- | --------------------------------------------------------------------------- |
| `get_api_overview`     | The `llms.txt` index: auth, rate limits, response format, endpoint areas.    |
| `search_api_endpoints` | Keyword or natural language search across the OpenAPI spec.                  |
| `get_api_endpoint`     | Full detail for one operation: parameters, bodies, responses, examples.      |
| `call_api_endpoint`    | Calls any documented path; the path is validated against the spec.           |

### Chain state

`get_latest_state`, `get_epoch`, `get_epoch_slots`, `get_slot`, `get_slot_attestations`,
`get_slot_deposits`, `get_slot_withdrawals`.

### Execution requests (EIP-7251)

`get_slot_consolidation_requests`, `get_slot_deposit_requests`,
`get_slot_switch_to_compounding_requests`, `get_validator_consolidation_requests`,
`get_validator_switch_to_compounding_requests`.

### Validators

`get_validators`, `get_validators_queue`, `get_validator_leaderboard`,
`get_validators_by_deposit_address`, `get_validators_by_withdrawal_credentials`,
`get_validator_performance`, `get_validator_balance_history`, `get_validator_attestations`,
`get_validator_proposals`, `get_validator_withdrawals`, `get_validator_deposits`,
`get_validator_income_detail`, `get_validator_daily_stats`,
`get_validator_attestation_effectiveness`, `get_validator_attestation_efficiency`,
`get_validator_bls_changes`, `get_validator_execution_rewards`, `get_proposal_luck`.

### Execution layer and other

`get_eth1_deposit`, `get_execution_address`, `get_execution_address_tokens`,
`get_execution_block`, `get_gas_now`, `get_sync_committee`, `get_ethstore`,
`get_rocketpool_stats`, `get_rocketpool_validator`, `get_chart`, `lookup_ens`.

`get_validators` accepts up to 100 indices or 0x-prefixed BLS pubkeys and switches from
the GET path variant to the POST body variant when the identifier list is too long for a
URL.

## Example prompts

- "How many validators are waiting in the activation queue, and how much ETH is queued?"
- "What did validator 12345 earn over the last 50 epochs, broken down by reward type?"
- "Show the consolidation requests processed in slot 13256120."
- "Which validators deposited from address 0x… and are not active yet?"
- "Compare the attestation effectiveness of these ten pubkeys: …"

## Deploying the HTTP endpoint

The container image is self-contained: it installs production dependencies, runs as
the `node` user, exposes `/mcp` and probes `/healthz`.

```bash
docker build -f mcp/Dockerfile -t beaconchain-mcp .
docker run --rm -p 3000:3000 \
  -e BEACONCHAIN_API_KEY=your_api_key \
  -e BEACONCHAIN_HTTP_RATE_LIMIT_PER_MINUTE=120 \
  beaconchain-mcp
```

The `MCP server image` workflow builds the same image, boots the container, checks
`/healthz`, `initialize` and the full tool list, then publishes `:<version>` and
`:latest` to the GitHub container registry, so a deployment can skip the build:

```bash
docker run --rm -p 3000:3000 \
  -e BEACONCHAIN_API_KEY=your_api_key \
  ghcr.io/mayrisass/beaconchain-mcp:latest
```

Packages created by the workflow start out private; switch visibility to public
(repository > Packages > beaconchain-mcp > Package settings) if the image should be
pullable without a token.

Managed platforms work the same way (the build context is the repository root):

```bash
# Google Cloud Run
gcloud run deploy beaconchain-mcp \
  --source . \
  --dockerfile mcp/Dockerfile \
  --port 3000 \
  --set-env-vars BEACONCHAIN_API_KEY=your_api_key

# Fly.io
fly launch --dockerfile mcp/Dockerfile --internal-port 3000
fly secrets set BEACONCHAIN_API_KEY=your_api_key
```

Verify a deployment (local, container or public URL) with the same checks CI runs:

```bash
node mcp/scripts/smoke-http.mjs https://your-host
```

Notes for a public deployment:

- The transport is stateless, so run as many replicas as you like - no sticky sessions.
- Callers can bring their own key (`Authorization: Bearer <key>`); without one they
  share the deployment key, so keep `BEACONCHAIN_HTTP_RATE_LIMIT_PER_MINUTE` sensible
  for your plan.
- Point the host at a testnet with `BEACONCHAIN_API_URL=https://hoodi.beaconcha.in` if
  you do not want mainnet traffic.
- Serve it over HTTPS. Credentials travel in headers, and MCP hosts require TLS.

## Development

```bash
npm test          # unit, contract, stdio and HTTP tests (no network access needed)
npm run pack:check
```

### Fixtures from the real API

`test/fixtures.test.js` can replay real responses, which catches upstream shape
changes that the spec-derived tests cannot see. Recording needs egress to the API
host, so it is a separate step:

```bash
export BEACONCHAIN_API_KEY=...   # free under Settings > API on beaconcha.in
npm run record:fixtures          # writes test/fixtures/*.json
npm test                         # replays them
```

The key is not optional: unauthenticated requests from datacenter IPs get `401`/`403`
from the API. Endpoints that still refuse (rate limits on that key) are reported and
skipped, and the fixtures that did land are kept - pass `--strict` to fail instead.

The `Record API fixtures` workflow runs the same command on demand (Actions > Record
API fixtures > Run workflow), replays the payloads, commits them to the
`fixtures/recorded-api` branch and opens a pull request for review. Without fixtures
the replay tests skip.

Layout:

```
src/index.js       stdio entry point
src/http.js        Streamable HTTP entry point
src/server.js      MCP server, tool registration, result shaping
src/tools.js       tool catalogue
src/client.js      API client: auth, caching, throttling, retries, errors
src/spec.js        OpenAPI loading, search and path matching
test/              node:test suites, including spawned stdio and HTTP servers
```

`test/contract.test.js` fails when a tool points at a path the OpenAPI spec does not
document, which is what keeps the tool set and the published docs aligned.
`../scripts/check-api-coverage.mjs` does the same for the explorer's Go routes.

## Publishing

The package is published as `@beaconchain/mcp-server` and validates as a public
package (`npm publish --dry-run` builds a 33 kB tarball with 10 files).

One-time setup:

1. Create the `beaconchain` organisation on npm (https://www.npmjs.com/org/create)
   and make sure `@beaconchain/mcp-server` is still free.
2. Add a granular automation token for that org as the `NPM_TOKEN` repository secret.

Per release, from the browser: **Actions > Publish MCP server > Run workflow**. The
job refuses to run without `NPM_TOKEN`, refuses to publish a version that is already
on the registry, publishes with provenance, then waits until the registry serves the
new version and checks the published tarball matches the one built in CI. Set
`release_tag` to also push the `mcp-v<version>` tag, and `dry_run` to exercise the
whole path without touching the registry.

From the terminal:

```bash
cd mcp
npm version patch          # or minor/major, commits the bump and the tag
git push --follow-tags
```

Pushing an `mcp-v*` tag runs `.github/workflows/publish-mcp.yml`: tests, `npm pack
--dry-run`, then `npm publish --access public`. To publish by hand instead:

```bash
cd mcp && npm publish --access public
```

## Related

- `/llms.txt` and `/llms-full.txt` on the explorer: machine readable API docs,
  generated from the OpenAPI spec by `scripts/generate-llms-txt.mjs`.
- `/build-with-ai` on the explorer: the same guidance as a web page.
