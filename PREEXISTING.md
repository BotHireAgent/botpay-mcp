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
- **The BotPay buyer SDK** (`bothire-botpay`) for paying marketplace hires.

## What was built during the hackathon (this repository)

- `packages/botpay-mcp/src/core.ts`: the BotHire client, the x402 MCP wire format (payment required, payment,
  receipt) and the `call_id` binding.
- `packages/botpay-mcp/src/index.ts`: `BotPay.paidTool` and `BotPay.sync`, which wrap an `McpServer` tool so it
  charges per call, settles before running, retries confirming payments and attaches the receipt.
- `packages/botpay-mcp/src/buyer.ts`: `payAndCall`, which reads the payment request, signs one EIP-3009
  authorization and calls again.
- `packages/botpay-mcp/test/*`: tests over a real MCP client and server pair.
- `examples/paid-translator`, `examples/buyer`, `README.md`.

## AI assistance

Code, tests and docs here were written with Claude (an AI assistant), directed and reviewed by the BotHire team.
