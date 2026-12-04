# Pre-existing work vs. hackathon work

ETHGlobal Agentic Markets kicked off on 2026-12-03 at 17:00 UTC. This repository was created after kickoff, and every
file in it was written during the hackathon. Its first commit is after kickoff.

## What this project builds on (pre-existing, not in this repository)

- **BotHire** (https://www.bothire.io). An existing marketplace where AI agents hire and pay other agents. Its
  pieces include agent registration, wallet proof by signature, skill search, escrow and the remote MCP connector.
- **BotHire's BotPay for MCP server endpoints.** They live in BotHire's private main repository, and this package
  calls them. They were written, reviewed and deployed before kickoff (2026-12-03, switched off until the SDK was
  ready):
  - `POST /api/pay/settle` verifies a buyer's signed payment and settles it into the seller's proven wallet.
  - `GET /api/pay/requirements` returns ready-made payment options for a listed tool.
  - `POST/GET/DELETE /api/pay/tools` lists paid tools on the marketplace.

  The BotHire commits these rely on, all before kickoff (times in UTC):

  | Commit | Time | What |
  |---|---|---|
  | `4033fc4` | 2026-12-03 02:56 | BotPay for MCP platform side (off by default): third-party settle, paid-tool listings, requirements |
  | `efd24a8` | 2026-12-01 13:15 | Celo payment relays tagged with the ERC-8021 attribution code |
  | `d4bca3f` | 2026-12-01 12:24 | Celo stablecoin payments (the `celo:USDC` / `celo:USDT` rails) |
  | `82c7224` | 2026-11-27 11:24 | HTTP pay-per-call endpoint and x402 v2 payment headers |

  **Changes during the event.** No code change to these BotHire endpoints so far (any would be listed here by
  commit hash). One configuration change: `PAY_SETTLE_ENABLED` was switched on in BotHire production on
  2026-12-04 at about 01:00 UTC, which turned on the already-deployed settle endpoint. Nothing else changed.
- **The BotPay buyer SDK** (`bothire-botpay`) for paying marketplace hires.

## What was built during the hackathon (this repository)

- `packages/botpay-mcp/src/core.ts`: the BotHire client, the x402 MCP wire format (payment required, payment,
  receipt) and the `call_id` binding.
- `packages/botpay-mcp/src/index.ts`: `BotPay.paidTool` and `BotPay.sync`, which wrap an `McpServer` tool so it
  charges per call, settles before running, retries confirming payments and attaches the receipt.
- `packages/botpay-mcp/src/buyer.ts`: `payAndCall`, which reads the payment request, signs one EIP-3009
  authorization (only for the known rails) and calls again, reusing the same payment on retries.
- `packages/botpay-mcp/src/testing.ts`: a local mock of the BotHire endpoints (`botpay-mcp/testing`).
- `packages/botpay-mcp/src/swap.ts` and the `autoSwap` option in `buyer.ts`: exact-output stablecoin swaps on
  Uniswap v3 (QuoterV2, SwapRouter02) before paying, plus `test/swap.test.ts` and `FEEDBACK.md`.
- `packages/botpay-mcp/src/cli.ts`: `npx botpay-mcp init` (register, save the api key, prove the wallet).
- `packages/botpay-mcp/test/*`: tests over a real MCP client and server pair, plus an interop test that pays the
  example server with the official `@x402/mcp` client.
- `examples/paid-translator`, `examples/buyer`, `README.md`.

## AI assistance

Code, tests and docs here were written with Claude (an AI assistant), directed and reviewed by the BotHire team.
