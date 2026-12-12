# beaconcha.in MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server that exposes the
beaconcha.in Ethereum beacon chain API as tools, so chat agents and coding assistants
can query slots, epochs, validators, rewards, deposits, withdrawals and execution layer
data without hand writing HTTP requests.

It ships three discovery tools on top of 29 data tools. The discovery tools read the same
OpenAPI document the explorer serves on `/api/v1/docs` (`static/openapi/bundled.yaml`), so
an agent can find and call every documented endpoint, including ones without a dedicated
tool.

## Quick start

Requires Node.js 20 or newer.

```bash
cd mcp
npm install
```

Register the server with your MCP host. Claude Desktop (`claude_desktop_config.json`),
Cursor (`~/.cursor/mcp.json`), VS Code and most other hosts share this format; point
`args` at the absolute path of `src/index.js`:

```json
{
  "mcpServers": {
    "beaconchain": {
      "command": "node",
      "args": ["/absolute/path/to/eth2-beaconchain-explorer/mcp/src/index.js"],
      "env": {
        "BEACONCHAIN_API_KEY": "your_api_key"
      }
    }
  }
}
```

With Claude Code:

```bash
claude mcp add beaconchain -- node /absolute/path/to/eth2-beaconchain-explorer/mcp/src/index.js
```

Run it by hand to check it starts (it speaks JSON-RPC on stdout, so it waits for input):

```bash
npm start
```

## Configuration

| Variable                        | Default                 | Purpose                                                                       |
| ------------------------------- | ----------------------- | ----------------------------------------------------------------------------- |
| `BEACONCHAIN_API_URL`           | `https://beaconcha.in`  | API base url, e.g. `https://hoodi.beaconcha.in` for Hoodi testnet data.        |
| `BEACONCHAIN_API_KEY`           | none                    | Optional API key, sent as the `apikey` header. The free tier works without it. |
| `BEACONCHAIN_TIMEOUT_MS`        | `30000`                 | Per request timeout.                                                          |
| `BEACONCHAIN_MAX_RESPONSE_CHARS`| `60000`                 | Output budget per tool call. Larger payloads are trimmed with paging metadata. |
| `BEACONCHAIN_OPENAPI_FILE`      | fetched from the API    | Local OpenAPI file for the discovery tools (useful offline).                   |

The free tier allows 10 requests per minute per IP and caches responses for one minute.
Tool errors explain when a rate limit or a missing API key is the cause.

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

### Validators

`get_validators`, `get_validators_queue`, `get_validator_leaderboard`,
`get_validators_by_deposit_address`, `get_validators_by_withdrawal_credentials`,
`get_validator_performance`, `get_validator_balance_history`, `get_validator_attestations`,
`get_validator_proposals`, `get_validator_withdrawals`, `get_validator_deposits`,
`get_validator_income_detail`, `get_validator_daily_stats`.

### Execution layer and other

`get_eth1_deposit`, `get_execution_address`, `get_execution_address_tokens`,
`get_execution_block`, `get_gas_now`, `get_sync_committee`, `get_ethstore`, `lookup_ens`.

`get_validators` accepts up to 100 indices or 0x-prefixed BLS pubkeys and switches from
the GET path variant to the POST body variant when the identifier list is too long for a
URL.

## Example prompts

- "How many validators are waiting in the activation queue, and how much ETH is queued?"
- "What did validator 12345 earn over the last 50 epochs, broken down by reward type?"
- "Show the withdrawals of slot 12345678 and their recipient addresses."
- "Which validators deposited from address 0x… and are not active yet?"
- "Compare the attestation efficiency of these ten pubkeys: …"

## Development

```bash
npm test          # unit + stdio end to end tests (no network access needed)
```

Layout:

```
src/index.js   stdio entry point
src/server.js  MCP server, tool registration, result shaping
src/tools.js   tool catalogue
src/client.js  beaconcha.in API client (auth, errors, timeouts)
src/spec.js    OpenAPI loading, search and path matching
test/          node:test suites, including a spawned stdio server
```

## Related

- `/llms.txt` and `/llms-full.txt` on the explorer: machine readable API docs,
  generated from the OpenAPI spec by `scripts/generate-llms-txt.mjs`.
- `/build-with-ai` on the explorer: the same guidance as a web page.
