# Uniswap developer feedback

From building BotPay for MCP's `autoSwap` at ETHGlobal Agentic Markets (December 2026). Before a paid MCP tool
call, an AI agent swaps the exact amount of the stablecoin the seller accepts from another stablecoin it holds,
then pays. The integration uses the Uniswap v3 contracts directly (QuoterV2 + SwapRouter02) on Base, Arbitrum and
Celo. The code is in [`packages/botpay-mcp/src/swap.ts`](packages/botpay-mcp/src/swap.ts), and a live run on Celo
mainnet is in the README.

## What worked well

- **The deployment docs.** The per-chain v3 deployment pages list SwapRouter02, QuoterV2 and the factory for every
  chain we needed, Celo included, and the addresses matched what is on chain. Pinning addresses from one official
  page per chain was quick.
- **`quoteExactOutputSingle` plus `exactOutputSingle`.** This fits "pay exactly X" perfectly: quote the input for an
  exact output, add a slippage bound as `amountInMaximum`, and the router refunds nothing because it pulls only what
  it needs. For agent payments exact-output is the natural mode, and it worked first time.
- **Stablecoin liquidity.** The 0.01% pools are deep enough that a $1 exact-output swap costs at most about 0.3% on
  every pair we tried: USDT/USDbC/DAI→USDC on Base, USDT0/USDC.e/DAI→USDC on Arbitrum, USDm/USDT→USDC on Celo.
- **`multicall(uint256 deadline, bytes[])` on SwapRouter02.** It is a clean way to add a deadline to the
  deadline-less `IV3SwapRouter` structs, once you find it.

## What was confusing, or cost us time

1. **SwapRouter02 has no `deadline` field, and the docs don't say how to get one.** The v3 guides and the original
   SwapRouter's `ExactOutputSingleParams` have a `deadline`; SwapRouter02's `IV3SwapRouter` structs don't. We only
   found `multicall(uint256 deadline, bytes[] data)` by reading `PeripheryValidationExtended` / `MulticallExtended`
   in swap-router-contracts. A one-line note on the deployment page ("SwapRouter02 structs have no deadline: wrap
   the call in `multicall(deadline, [data])`") would have saved us real time. For agents a deadline is not
   optional: they retry, and a stale swap landing minutes later is a real risk.
2. **QuoterV2 is a `nonpayable` function you must simulate.** It works with `eth_call` / viem `simulateContract`,
   but the ABI says state-changing, so typed clients steer you toward `writeContract`. A short "call it with
   eth_call, never send it" warning at the top of the QuoterV2 reference would help newcomers.
3. **Which router should a new integration use?** The deployment page says UniversalRouter is "the current
   preferred entrypoint … replacing SwapRouter02", while many v3 guides and examples still use SwapRouter / SwapRouter02. For a single
   exact-output v3 swap, SwapRouter02 needs one ERC-20 approval and one call. UniversalRouter needs Permit2 (an
   approval to Permit2, then a permit) and command encoding. We chose SwapRouter02 for simplicity and the smallest
   approval surface. A short decision guide ("one swap from a script or agent: use X; a wallet UI: use Y") would
   remove the doubt.
4. **The Trading API needs a key, and we didn't have one for this build.** An agent-first SDK is a great fit
   for the Trading API (routing across v2/v3/v4 and UniswapX), but a keyless or low-rate "agent sandbox" tier would
   let open-source libraries ship a working default. Every user of a library like ours would otherwise have to sign
   up before the first swap.
5. **Token naming drift.** Celo's `cUSD` now returns `symbol() = "USDm"` ("Mento Dollar"). Explorers and our own
   lists disagreed for a while. This isn't Uniswap's fault, but token lists that track renames (with the old name as
   an alias) would help integrators who match on symbols.

## A bug class worth documenting (not a Uniswap bug)

**Approve, then swap, against a load-balanced public RPC.** On Celo mainnet our approval confirmed (we had the
receipt), and the swap's pre-send simulation immediately reverted with `STF`. The RPC node that served the
simulation was a block behind and still saw zero allowance. Any "approve then swap" agent on public RPCs will hit
this. The fix is to poll `allowance()` until it reflects the approval before simulating the swap, and to poll the
output balance before using it. It would be worth a sentence in the "executing a swap" guides, because `STF` gives
no hint that the cause is RPC lag rather than a missing approval.

## Missing pieces we would use

- **An official minimal ABI bundle per contract** (for example `@uniswap/v3-periphery-abis` with just QuoterV2 and
  SwapRouter02 as `as const` TypeScript arrays). We hand-wrote both ABIs to avoid pulling the full SDK into a small
  library.
- **A machine-readable deployments file** (JSON per chain id) linked from the docs. We copied addresses from
  markdown tables; agents and libraries would rather fetch and verify a JSON with a checksum.
- **A "safe stable-to-stable swap" recipe**: exact-output, an amount-in cap derived from the peg rather than only
  from the quote, an exact approval and allowance reset, and a deadline. It is what every payments integration
  needs, and each team re-derives it.
