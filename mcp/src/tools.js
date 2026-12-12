/**
 * Tool catalogue for the beaconcha.in MCP server.
 *
 * Every tool maps to one documented endpoint of the beaconcha.in API, so the
 * model gets typed arguments and a description of what the data means instead of
 * having to construct raw HTTP requests. The three discovery tools at the top
 * cover the long tail of endpoints that do not have a dedicated tool.
 */

import { z } from 'zod'
import { pathMatches } from './spec.js'

const readOnly = { readOnlyHint: true, openWorldHint: true }

/** Keeps commas literal (the API uses them as list separators) but encodes everything else. */
function encodePath(value) {
  return String(value)
    .split(',')
    .map((part) => encodeURIComponent(part.trim()))
    .join(',')
}

const identifier = (description) => z.string().min(1).describe(description)
const epochNumber = (description) => z.number().int().nonnegative().describe(description)
const paging = {
  offset: z.number().int().nonnegative().optional().describe('Number of records to skip, default 0.'),
  limit: z.number().int().positive().max(100).optional().describe('Maximum number of records to return, default 100.'),
}

/**
 * Declarative factory for tools that read a single endpoint.
 * `path`, `query` and `body` receive the validated arguments.
 */
function readTool({ name, title, description, input = {}, path, method = 'GET', query, body }) {
  return {
    name,
    title,
    description,
    input,
    annotations: readOnly,
    async handler(args, ctx) {
      const target = typeof path === 'function' ? path(args) : path
      const envelope = await ctx.client.request(target, {
        method,
        query: query ? query(args) : undefined,
        body: body ? body(args) : undefined,
      })
      return envelope && typeof envelope === 'object' && 'data' in envelope ? envelope.data : envelope
    },
  }
}

export function createReadTools() {
  return [
    /* --------------------------------------------------------------------- */
    /* discovery                                                             */
    /* --------------------------------------------------------------------- */
    {
      name: 'get_api_overview',
      title: 'API overview',
      description:
        'Return the machine readable overview of the beaconcha.in API (the llms.txt index): base URLs, authentication, rate limits, response format and the list of endpoint areas. Call this first when you are new to the API or unsure which tool to use.',
      input: {},
      annotations: readOnly,
      async handler(_args, ctx) {
        const url = `${ctx.config.apiUrl}/llms.txt`
        try {
          const response = await fetch(url, {
            headers: { accept: 'text/plain', 'user-agent': ctx.config.userAgent },
            signal: AbortSignal.timeout(ctx.config.timeoutMs),
          })
          if (response.ok) {
            const text = await response.text()
            if (text.trim()) return text.trim()
          }
        } catch {
          // fall through to the spec derived summary below
        }
        const spec = await ctx.getSpec()
        const summary = spec.toJSON()
        return [
          `${summary.title} (version ${summary.apiVersion || 'unknown'}), ${summary.operationCount} operations.`,
          `Base url: ${ctx.config.apiUrl}`,
          'The API index /llms.txt could not be fetched; use search_api_endpoints to explore the spec instead.',
        ].join('\n')
      },
    },
    {
      name: 'search_api_endpoints',
      title: 'Search API endpoints',
      description:
        'Search the beaconcha.in OpenAPI specification with keywords or a natural language question, for example "validator balance history" or "execution layer deposits". Returns matching operations with method, path, summary and operationId. Use get_api_endpoint afterwards for parameters and response shapes.',
      input: {
        query: z.string().min(2).describe('Keywords or a natural language query, e.g. "attestations for a slot".'),
        limit: z.number().int().positive().max(25).optional().describe('Maximum number of results, default 10.'),
      },
      annotations: readOnly,
      async handler(args, ctx) {
        const spec = await ctx.getSpec()
        const results = spec.search(args.query, { limit: args.limit ?? 10 })
        if (!results.length) {
          return `No endpoint matched "${args.query}". Try a single keyword such as validator, slot, epoch, deposit, withdrawal, balance, reward, gas or ens.`
        }
        const lines = results.map(
          (operation) =>
            `- ${operation.method} ${operation.path} - ${operation.summary || '(no summary)'}${
              operation.operationId ? ` [operationId: ${operation.operationId}]` : ''
            }`
        )
        lines.push('', 'Call get_api_endpoint with an operationId (or method and path) for parameters and response shapes.')
        return lines.join('\n')
      },
    },
    {
      name: 'get_api_endpoint',
      title: 'Describe an API endpoint',
      description:
        'Describe one beaconcha.in endpoint in detail: parameters, request body, response codes and examples. Pass either an operationId (from search_api_endpoints) or a method and path.',
      input: {
        operationId: z.string().min(1).optional().describe('operationId from search_api_endpoints, e.g. listValidatorBalanceHistory.'),
        method: z.string().optional().describe('HTTP method, default GET. Used together with path.'),
        path: z.string().optional().describe('API path, e.g. /api/v1/validator/1/balancehistory. Path parameters may be concrete values.'),
      },
      annotations: readOnly,
      async handler(args, ctx) {
        const spec = await ctx.getSpec()
        let operation
        if (args.operationId) operation = spec.findByOperationId(args.operationId)
        if (!operation && args.path) operation = spec.findByMethodAndPath(args.method || 'GET', args.path)
        if (!operation) {
          const hint = args.operationId || args.path
          const suggestions = spec.search(String(hint || ''), { limit: 5 })
          const suffix = suggestions.length
            ? `\nClosest matches:\n${suggestions.map((s) => `- ${s.method} ${s.path} [operationId: ${s.operationId}]`).join('\n')}`
            : ''
          throw new Error(`No endpoint found for ${JSON.stringify({ operationId: args.operationId, method: args.method, path: args.path })}.${suffix}`)
        }
        return spec.describe(operation)
      },
    },
    {
      name: 'call_api_endpoint',
      title: 'Call any API endpoint',
      description:
        'Escape hatch for endpoints without a dedicated tool: call any path that exists in the beaconcha.in OpenAPI specification. The path is validated against the spec, so only documented endpoints can be reached. Prefer the dedicated tools when one exists.',
      input: {
        path: z.string().min(1).describe('API path including values, e.g. /api/v1/slot/1234/attestations.'),
        method: z.enum(['GET', 'POST']).optional().describe('HTTP method, default GET.'),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('Query string parameters, e.g. {"limit": 10}.'),
        body: z.record(z.string(), z.any()).optional().describe('JSON request body for POST endpoints.'),
      },
      annotations: readOnly,
      async handler(args, ctx) {
        const spec = await ctx.getSpec()
        const method = (args.method || 'GET').toUpperCase()
        if (!args.path.startsWith('/api/') || args.path.includes('..')) {
          throw new Error('path must start with /api/ and must not contain ".."')
        }
        const operation = spec.findByMethodAndPath(method, args.path)
        if (!operation) {
          const suggestions = spec.search(args.path, { limit: 5 })
          const suffix = suggestions.length
            ? `\nClosest matches:\n${suggestions.map((s) => `- ${s.method} ${s.path}`).join('\n')}`
            : ''
          throw new Error(`${method} ${args.path} is not a documented endpoint. Use search_api_endpoints to find one.${suffix}`)
        }
        const envelope = await ctx.client.request(args.path, {
          method,
          query: args.query,
          body: args.body,
        })
        return envelope && typeof envelope === 'object' && 'data' in envelope ? envelope.data : envelope
      },
    },

    /* --------------------------------------------------------------------- */
    /* chain state                                                           */
    /* --------------------------------------------------------------------- */
    readTool({
      name: 'get_latest_state',
      title: 'Latest chain state',
      description:
        'Current consensus and execution layer head: latest slot, epoch, finalized epoch, current gas price and ETH price. Use it to resolve "latest"/"now" before querying other endpoints.',
      path: '/api/v1/latestState',
    }),
    readTool({
      name: 'get_epoch',
      title: 'Epoch overview',
      description:
        'Aggregate metrics for one beacon chain epoch: finality, validator counts, attestation participation, deposit and withdrawal totals. Accepts an epoch number or the keywords "latest" and "finalized".',
      input: {
        epoch: z
          .union([epochNumber('Epoch number.'), z.enum(['latest', 'finalized'])])
          .describe('Epoch number, or "latest" / "finalized".'),
      },
      path: (args) => `/api/v1/epoch/${encodePath(args.epoch)}`,
    }),
    readTool({
      name: 'get_epoch_slots',
      title: 'Slots of an epoch',
      description:
        'All slots of an epoch with block status, proposer, attestation and deposit counts. Useful to find missed or orphaned slots.',
      input: {
        epoch: z
          .union([epochNumber('Epoch number.'), z.enum(['latest', 'finalized'])])
          .describe('Epoch number, or "latest" / "finalized".'),
      },
      path: (args) => `/api/v1/epoch/${encodePath(args.epoch)}/slots`,
    }),
    readTool({
      name: 'get_slot',
      title: 'Slot overview',
      description:
        'Details of one slot: status, proposer, block root/parent root, execution block number and hash, graffiti, attestation and slashings counts, sync aggregate participation and the execution payload summary.',
      input: {
        slotOrHash: identifier('Slot number, or a 0x-prefixed block root / block hash.'),
      },
      path: (args) => `/api/v1/slot/${encodePath(args.slotOrHash)}`,
    }),
    readTool({
      name: 'get_slot_attestations',
      title: 'Slot attestations',
      description:
        'All attestations included in the block of one slot, with committee index, aggregation bits, beacon block root and inclusion distance.',
      input: { slot: epochNumber('Slot number.') },
      path: (args) => `/api/v1/slot/${encodePath(args.slot)}/attestations`,
    }),
    readTool({
      name: 'get_slot_deposits',
      title: 'Slot deposits',
      description: 'Deposits included in the block of one slot.',
      input: {
        slot: epochNumber('Slot number.'),
        ...paging,
      },
      path: (args) => `/api/v1/slot/${encodePath(args.slot)}/deposits`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_slot_withdrawals',
      title: 'Slot withdrawals',
      description: 'Withdrawals included in the block of one slot (execution layer payouts).',
      input: { slot: epochNumber('Slot number.') },
      path: (args) => `/api/v1/slot/${encodePath(args.slot)}/withdrawals`,
    }),
    readTool({
      name: 'get_slot_consolidation_requests',
      title: 'Consolidation requests for a slot',
      description:
        'EIP-7251 consolidation requests processed in the block of one slot: the source validator whose balance moved, the target validator that received it, and the amount in gwei. Returns an empty array when the block contained no requests.',
      input: {
        slot: epochNumber('Slot number.'),
        ...paging,
      },
      path: (args) => `/api/v1/slot/${encodePath(args.slot)}/consolidation_requests`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_slot_deposit_requests',
      title: 'Deposit requests for a slot',
      description:
        'EIP-7251 execution layer deposit requests processed in the block of one slot, with pubkey, withdrawal credentials, amount, and signature. Use this to follow deposits that have not produced a validator yet.',
      input: {
        slot: epochNumber('Slot number.'),
        ...paging,
      },
      path: (args) => `/api/v1/slot/${encodePath(args.slot)}/deposit_requests`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_slot_switch_to_compounding_requests',
      title: 'Switch to compounding requests for a slot',
      description:
        'EIP-7251 switch-to-compounding requests processed in the block of one slot, which lift the 32 ETH cap by converting 0x01 credentials to 0x02.',
      input: {
        slot: epochNumber('Slot number.'),
        ...paging,
      },
      path: (args) => `/api/v1/slot/${encodePath(args.slot)}/switch_to_compounding_requests`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),

    /* --------------------------------------------------------------------- */
    /* validators                                                            */
    /* --------------------------------------------------------------------- */
    {
      name: 'get_validators',
      title: 'Validators by index or pubkey',
      description:
        'Full state of one or more validators: status, activation and exit epochs, balance, effective balance, slashed flag, withdrawal credentials and the last attestation. Pass validator indices and/or 0x-prefixed BLS pubkeys. Up to 100 identifiers per call; longer lists are sent as a POST automatically.',
      input: {
        identifiers: z
          .array(z.string().min(1))
          .min(1)
          .describe('Validator indices and/or 0x-prefixed BLS public keys, e.g. ["1", "0xabc..."] (maximum 100).'),
      },
      annotations: readOnly,
      async handler(args, ctx) {
        const identifiers = args.identifiers.map((value) => value.trim()).filter(Boolean)
        if (!identifiers.length) throw new Error('provide at least one validator index or public key')
        if (identifiers.length > 100) {
          throw new Error(
            `the API accepts up to 100 identifiers per request; split the ${identifiers.length} identifiers into batches`
          )
        }
        const joined = identifiers.join(',')
        const usePost = joined.length > 1500
        const request = usePost
          ? ctx.client.request('/api/v1/validator', { method: 'POST', body: { indicesOrPubkey: joined } })
          : ctx.client.request(`/api/v1/validator/${encodePath(joined)}`)
        const envelope = await request
        return envelope && typeof envelope === 'object' && 'data' in envelope ? envelope.data : envelope
      },
    },
    readTool({
      name: 'get_validators_queue',
      title: 'Activation and exit queue',
      description:
        'Current validator entry and exit queues: number of validators waiting to activate or exit, the effective balance queued in each direction and the total validator count.',
      path: '/api/v1/validators/queue',
    }),
    readTool({
      name: 'get_validator_leaderboard',
      title: 'Validator performance leaderboard',
      description: 'Top 100 validators by 7-day consensus layer rewards.',
      path: '/api/v1/validator/leaderboard',
    }),
    readTool({
      name: 'get_validators_by_deposit_address',
      title: 'Validators by deposit address',
      description:
        'All validators deposited from one execution layer (eth1) address, with deposit credits and validator status.',
      input: {
        eth1address: identifier('Execution layer address that sent the deposits, 0x-prefixed.'),
        ...paging,
      },
      path: (args) => `/api/v1/validator/eth1/${encodePath(args.eth1address)}`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_validators_by_withdrawal_credentials',
      title: 'Validators by withdrawal credentials',
      description:
        'All validators that share one withdrawal credential, either as a 0x020000000000000000000000... address credential or as a plain execution layer address.',
      input: {
        withdrawalCredentialsOrEth1address: identifier(
          'Withdrawal credentials (0x0200...) or the execution layer address controlling them.'
        ),
        ...paging,
      },
      path: (args) => `/api/v1/validator/withdrawalCredentials/${encodePath(args.withdrawalCredentialsOrEth1address)}`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_validator_performance',
      title: 'Validator consensus rewards',
      description:
        'Consensus layer income per day for one validator: attestation, proposal, sync committee and total rewards. Supports comma separated lists of indices or pubkeys.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey, comma separated for several validators.'),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/performance`,
    }),
    readTool({
      name: 'get_validator_balance_history',
      title: 'Validator balance history',
      description:
        'Historical balances for one validator, per epoch, including effective balance and finalised status. Paginate with offset and limit; balances are in gwei.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey.'),
        latest_epoch: epochNumber('Return history up to this epoch, default the latest epoch.').optional(),
        ...paging,
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/balancehistory`,
      query: (args) => ({ latest_epoch: args.latest_epoch, offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_validator_attestations',
      title: 'Validator attestations',
      description:
        'Attestation history of one validator within an epoch range: assigned slot, committee index, inclusion time, inclusion distance and the reward. Use slim=true for a compact list.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey.'),
        startEpoch: epochNumber('First epoch of the range.').optional(),
        endEpoch: epochNumber('Last epoch of the range.').optional(),
        slim: z.boolean().optional().describe('Return a reduced payload with fewer fields.'),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/attestations`,
      query: (args) => ({ startEpoch: args.startEpoch, endEpoch: args.endEpoch, slim: args.slim }),
    }),
    readTool({
      name: 'get_validator_proposals',
      title: 'Validator proposed blocks',
      description: 'Blocks proposed by one validator, optionally limited to a single epoch.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey.'),
        epoch: epochNumber('Only return proposals from this epoch.').optional(),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/proposals`,
      query: (args) => ({ epoch: args.epoch }),
    }),
    readTool({
      name: 'get_validator_withdrawals',
      title: 'Validator withdrawals',
      description:
        'Withdrawal history of one validator: slot, execution layer recipient address, amount in gwei and the associated block.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey.'),
        epoch: epochNumber('Only return withdrawals from this epoch.').optional(),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/withdrawals`,
      query: (args) => ({ epoch: args.epoch }),
    }),
    readTool({
      name: 'get_validator_deposits',
      title: 'Validator deposits',
      description: 'Execution layer deposits that funded one validator, with transaction hash, block and amount.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey.'),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/deposits`,
    }),
    readTool({
      name: 'get_validator_income_detail',
      title: 'Validator income detail',
      description:
        'Detailed per-epoch income breakdown for one validator: attestation head/source/target rewards, sync committee rewards, proposals, MEV and penalties.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey.'),
        latest_epoch: epochNumber('Return history up to this epoch.').optional(),
        ...paging,
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/incomedetailhistory`,
      query: (args) => ({ latest_epoch: args.latest_epoch, offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_validator_daily_stats',
      title: 'Validator daily statistics',
      description:
        'Daily aggregates for one validator index: balance, rewards, attestation performance and missed duties between two days.',
      input: {
        index: epochNumber('Validator index.'),
        start_day: z.string().optional().describe('First day, YYYY-MM-DD.'),
        end_day: z.string().optional().describe('Last day, YYYY-MM-DD.'),
      },
      path: (args) => `/api/v1/validator/stats/${encodePath(args.index)}`,
      query: (args) => ({ start_day: args.start_day, end_day: args.end_day }),
    }),
    readTool({
      name: 'get_validator_consolidation_requests',
      title: 'Consolidation requests of a validator',
      description:
        'Consolidation requests a validator took part in, either as the source or as the target, newest first.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey, comma separated for several validators.'),
        ...paging,
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/consolidation_requests`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_validator_switch_to_compounding_requests',
      title: 'Switch to compounding requests of a validator',
      description:
        'Switch-to-compounding requests of one or more validators, with the slot, block root and the execution layer address that submitted each request.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey, comma separated for several validators.'),
        ...paging,
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/switch_to_compounding_requests`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_validator_attestation_effectiveness',
      title: 'Attestation effectiveness',
      description:
        'Normalized attestation inclusion effectiveness (0 to 1) of one or more validators for the most recently completed epoch. 1 means every attestation earned the maximum available reward. Use attestationefficiency for the per-epoch history instead.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey, comma separated for several validators.'),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/attestationeffectiveness`,
    }),
    readTool({
      name: 'get_validator_attestation_efficiency',
      title: 'Attestation efficiency',
      description:
        'Per-epoch attestation efficiency history of one or more validators, normalized to the maximum possible attestation reward.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey, comma separated for several validators.'),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/attestationefficiency`,
    }),
    readTool({
      name: 'get_validator_bls_changes',
      title: 'BLS to execution credential changes',
      description:
        'BLS-to-execution credential change messages of one or more validators (the 0x00 to 0x01 change introduced by Capella), with the target execution address.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey, comma separated for several validators.'),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/blsChange`,
    }),
    readTool({
      name: 'get_validator_execution_rewards',
      title: 'Validator execution layer rewards',
      description:
        'Execution layer rewards of one or more validators: block proposal MEV, transaction fees and the relay that delivered the payload, per day.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey, comma separated for several validators.'),
      },
      path: (args) => `/api/v1/validator/${encodePath(args.indexOrPubkey)}/execution/performance`,
    }),
    readTool({
      name: 'get_proposal_luck',
      title: 'Proposal luck',
      description:
        'Compare the blocks a set of validators proposed with the number they were statistically expected to propose, as a luck ratio.',
      input: {
        validators: z
          .array(z.string().min(1))
          .min(1)
          .describe('Validator indices and/or 0x-prefixed pubkeys, e.g. ["1", "2"].'),
      },
      path: '/api/v1/validators/proposalLuck',
      query: (args) => ({ validators: args.validators.join(',') }),
    }),

    /* --------------------------------------------------------------------- */
    /* execution layer and other                                             */
    /* --------------------------------------------------------------------- */
    readTool({
      name: 'get_eth1_deposit',
      title: 'Deposits of a transaction',
      description:
        'Validator deposits contained in one execution layer transaction hash, including the deposit data, validator pubkey and signature.',
      input: {
        txhash: identifier('0x-prefixed execution layer transaction hash.'),
      },
      path: (args) => `/api/v1/eth1deposit/${encodePath(args.txhash)}`,
    }),
    readTool({
      name: 'get_execution_address',
      title: 'Execution address balances',
      description:
        'ETH and token balances for one execution layer address. Pass token to look up a single token instead of every token the address holds.',
      input: {
        address: identifier('0x-prefixed execution layer address.'),
        token: z.string().optional().describe('Token contract address to restrict the result to one token.'),
      },
      path: (args) => `/api/v1/execution/address/${encodePath(args.address)}`,
      query: (args) => ({ token: args.token }),
    }),
    readTool({
      name: 'get_execution_address_tokens',
      title: 'ERC-20 balances of an address',
      description: 'ERC-20 token balances held by an execution layer address, paginated.',
      input: {
        address: identifier('0x-prefixed execution layer address.'),
        ...paging,
      },
      path: (args) => `/api/v1/execution/address/${encodePath(args.address)}/erc20tokens`,
      query: (args) => ({ offset: args.offset, limit: args.limit }),
    }),
    readTool({
      name: 'get_execution_block',
      title: 'Execution block',
      description: 'Execution layer block by number: hash, miner, gas usage, base fee, transaction and withdrawal counts.',
      input: {
        blockNumber: z.number().int().nonnegative().describe('Execution layer block number.'),
      },
      path: (args) => `/api/v1/execution/block/${encodePath(args.blockNumber)}`,
    }),
    readTool({
      name: 'get_gas_now',
      title: 'Current gas prices',
      description: 'Current execution layer gas prices: suggested base, low, medium and high priority fees in gwei.',
      path: '/api/v1/execution/gasnow',
    }),
    readTool({
      name: 'get_sync_committee',
      title: 'Sync committee',
      description: 'The sync committee for one period: period boundaries and the 512 committee pubkeys.',
      input: {
        period: epochNumber('Sync committee period, an epoch divided by 256.'),
      },
      path: (args) => `/api/v1/sync_committee/${encodePath(args.period)}`,
    }),
    readTool({
      name: 'get_ethstore',
      title: 'ETH.Store daily aggregates',
      description: 'ETH.Store metric for one day: supply, staked ETH, staking ratio and related figures.',
      input: {
        day: z.string().min(1).describe('Day to query, YYYY-MM-DD.'),
      },
      path: (args) => `/api/v1/ethstore/${encodePath(args.day)}`,
    }),
    readTool({
      name: 'lookup_ens',
      title: 'ENS lookup',
      description: 'Resolve an ENS name to an address, or an address to its primary ENS name.',
      input: {
        domain: identifier('ENS name (vitalik.eth) or 0x-prefixed address.'),
      },
      path: (args) => `/api/v1/ens/lookup/${encodePath(args.domain)}`,
    }),
    readTool({
      name: 'get_rocketpool_stats',
      title: 'Rocket Pool network statistics',
      description: 'Rocket Pool network statistics: total ETH staked, node and minipool counts and the rETH exchange rate.',
      path: '/api/v1/rocketpool/stats',
    }),
    readTool({
      name: 'get_rocketpool_validator',
      title: 'Rocket Pool validator',
      description: 'Rocket Pool metadata for one validator: owning node, minipool address and the node fee it pays.',
      input: {
        indexOrPubkey: identifier('Validator index or 0x-prefixed pubkey.'),
      },
      path: (args) => `/api/v1/rocketpool/validator/${encodePath(args.indexOrPubkey)}`,
    }),
    readTool({
      name: 'get_chart',
      title: 'Network chart data',
      description:
        'Time series behind the explorer charts: blocks, validators, staked ether, participation rate, balance distributions, deposits, withdrawals, gas usage and more. Returns the chart series with unix timestamps.',
      input: {
        chart: z
          .enum([
            'blocks',
            'validators',
            'staked_ether',
            'average_balance',
            'network_liveness',
            'participation_rate',
            'stake_effectiveness',
            'balance_distribution',
            'effective_balance_distribution',
            'performance_distribution_365d',
            'deposits',
            'withdrawals',
            'graffiti_wordcloud',
            'pools_distribution',
            'historic_pool_performance',
            'avg_gas_used_chart_data',
            'execution_burned_fees',
            'block_gas_used',
            'block_count_chart_data',
            'block_time_avg_chart_data',
            'avg_gas_limit_chart_data',
            'avg_block_util_chart_data',
            'tx_count_chart_data',
          ])
          .describe('Chart identifier, as used by the explorer charts.'),
      },
      path: (args) => `/api/v1/chart/${encodePath(args.chart)}`,
    }),
  ]
}

export { pathMatches }
