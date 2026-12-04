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

1. **SwapRouter02 has no `deadline` field, and we couldn't find in the docs how to add one.** The original
   SwapRouter's `ExactOutputSingleParams` has a `deadline`; SwapRouter02's
   [`IV3SwapRouter`](https://github.com/Uniswap/swap-router-contracts/blob/main/contracts/interfaces/IV3SwapRouter.sol)
   structs don't. We couldn't find the answer in the v3 guides or the deployment pages, and only found
   `multicall(uint256 deadline, bytes[] data)` by reading
   [`MulticallExtended.sol`](https://github.com/Uniswap/swap-router-contracts/blob/main/contracts/base/MulticallExtended.sol)
   (its `checkDeadline`) in swap-router-contracts. A one-line note on the deployment page ("SwapRouter02 structs
   have no deadline: wrap the call in `multicall(deadline, [data])`") would have saved us real time. For agents a
   deadline is not optional: they retry, and a stale swap landing minutes later is a real risk.
2. **Calling QuoterV2 from a typed client.** The source is clear about why the quote functions aren't `view`
   ([`IQuoterV2.sol`](https://github.com/Uniswap/v3-periphery/blob/main/contracts/interfaces/IQuoterV2.sol): "not
   marked view because they rely on calling non-view functions and reverting to compute the result … should not be
   called on-chain"). The catch is on the client side: viem's typed `readContract` only accepts `view`/`pure`
   functions, so you have to know to use `simulateContract` (an `eth_call`) instead. A three-line client snippet
   next to the QuoterV2 reference (viem and ethers) would save newcomers the detour.
3. **Which router should a new integration use?** The deployment page says "The UniversalRouter contract is the
   current preferred entrypoint for ERC20 and NFT swaps, replacing, among other contracts, SwapRouter02", while many
   v3 guides and examples still use SwapRouter / SwapRouter02. For a single
   exact-output v3 swap, SwapRouter02 needs one ERC-20 approval and one call. UniversalRouter needs Permit2 (an
   approval to Permit2, then a permit) and command encoding. We chose SwapRouter02 for simplicity and the smallest
   approval surface. A short decision guide ("one swap from a script or agent: use X; a wallet UI: use Y") would
   remove the doubt.
4. **The Trading API needs a key, and we didn't have one for this build.** An agent-first SDK is a great fit
   for the Trading API (routing across v2/v3/v4 and UniswapX), but a keyless or low-rate "agent sandbox" tier would
   let open-source libraries ship a working default. Every user of a library like ours would otherwise have to sign
   up before the first swap.
5. **On-chain symbols are unreliable labels.** What `symbol()` returns today (2026-12-04) on the tokens we swap:
   Celo's former cUSD (`0x765D…`) returns `"USDm"` / name `"Mento Dollar"` while Blockscout displays `USDM`; Celo
   USDT returns `"USD₮"`; Arbitrum USDT0 returns `"USD₮0"`; and Arbitrum's bridged USDC.e (`0xFF97…`) returns
   `"USDC"`, the same as native USDC. So we match tokens by address only and keep our own labels. This isn't
   Uniswap's fault, but token lists that carry a stable display label plus aliases (old names, ASCII forms) would
   help every integrator that shows or accepts token names.

## A bug class worth documenting (not a Uniswap bug)

**Approve, then swap, against a load-balanced public RPC.** On Celo mainnet our approval confirmed (we had the
receipt), and the swap's pre-send simulation immediately reverted with `STF`. It was most likely served by a node a
block behind: the allowance read back as 0 right after the receipt. It happened again later even after we polled
`allowance()` until it showed the approval: one read reached a node that had the approval, and the simulation a
node that didn't. Any "approve then swap" agent on public RPCs will hit this. What works for us: poll `allowance()`
until it reflects the approval, retry the swap's simulation on `STF` for a bounded time (nothing is sent until a
simulation passes), and poll the output balance before using it. It would be worth a sentence in the "executing a
swap" guides, because `STF` gives no hint that the cause is RPC lag rather than a missing approval.

## Missing pieces we would use

- **An official minimal ABI bundle per contract** (for example `@uniswap/v3-periphery-abis` with just QuoterV2 and
  SwapRouter02 as `as const` TypeScript arrays). We hand-wrote both ABIs to avoid pulling the full SDK into a small
  library.
- **A machine-readable deployments file** (JSON per chain id) linked from the docs. We copied addresses from
  markdown tables; agents and libraries would rather fetch and verify a JSON with a checksum.
- **A "safe stable-to-stable swap" recipe**: exact-output, an amount-in cap derived from the peg rather than only
  from the quote, an exact approval and allowance reset, and a deadline. It is what every payments integration
  needs, and each team re-derives it.
