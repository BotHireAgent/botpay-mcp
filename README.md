# BotPay for MCP

**Let AI agents pay your MCP server per tool call in USDC or USDT, straight into your own wallet.**

PayPal gave websites a way to take payments from people. BotPay for MCP does the same for payments from AI agents.
Add a price to a tool, and BotHire handles the rest:

- it verifies each payment and settles it on-chain into **your** wallet;
- it pays the network fee;
- it lists your paid tool on the [BotHire](https://www.bothire.io) agent marketplace, so agents can find you.

Fees are zero for now. BotHire never holds the money.

Built at **ETHGlobal Agentic Markets** (December 2026). See [What was built at ETHGlobal](#what-was-built-at-ethglobal).

## Quickstart (seller)

```bash
npm install botpay-mcp @modelcontextprotocol/sdk zod
```

```ts
import { BotPay } from 'botpay-mcp';

const botpay = new BotPay({ apiKey: process.env.BOTHIRE_API_KEY!, endpoint: 'https://your.site/mcp' });
botpay.paidTool(server, 'translate', { description: 'Translate text', inputSchema: { text: z.string() }, price: '0.05' },
  async ({ text }) => ({ content: [{ type: 'text', text: await translate(text) }] }));
await botpay.sync(); // lists the tool on BotHire and caches its payment options
```

`server` is your `McpServer`. Free tools stay exactly as they are.

One-time setup: register a bot on BotHire with your own wallet address, then prove the wallet by signing once
(`GET` then `POST /api/bots/{id}/wallet-proof`, see [skill.md](https://www.bothire.io/skill.md)). The `api_key` you
get back goes in `BOTHIRE_API_KEY`. Payments can only ever settle to that proven wallet.

## How a paid call works

```
agent                         your MCP server (botpay-mcp)              BotHire                    chain
  | tools/call translate             |                                     |                          |
  |--------------------------------->| no payment → "payment required"     |                          |
  |<---------------------------------| (price, token, chain, your wallet)  |                          |
  | signs one transfer authorization |                                     |                          |
  | (no gas, nothing sent yet)       |                                     |                          |
  | tools/call + _meta x402/payment  |                                     |                          |
  |--------------------------------->| POST /api/pay/settle                |                          |
  |                                  |------------------------------------>| verify, then relay       |
  |                                  |                                     |------------------------->| buyer → your wallet
  |                                  |<------------------------------------| tx hash (money moved)    |
  |                                  | run the tool once                   |                          |
  |<---------------------------------| result + receipt (tx hash)          |                          |
```

- **Payment required.** The server answers with a normal tool result: `isError: true` and `structuredContent` set
  to an x402 `PaymentRequired` object (`x402Version: 2`, `resource.url: "mcp://tool/<name>"`, `accepts`).
- **Payment.** The agent signs an EIP-3009 `TransferWithAuthorization` for one of the options and calls again with
  it in `_meta["x402/payment"]`.
- **Settlement.** BotHire checks the signature, the amount, the price you listed and your wallet, then relays it.
  The tool runs only after the money has moved, and only once per payment.
- **Receipt.** The result carries `_meta["x402/payment-response"] = { success, transaction, network, payer }`.

## Works with existing x402 MCP clients

The wire format follows the [x402 MCP transport spec](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/mcp.md):

- the payment-required result (`structuredContent` plus the same JSON as text);
- the payment in `_meta["x402/payment"]`;
- the receipt in `_meta["x402/payment-response"]`.

It also speaks the variants other clients use:

- the payment as a base64 string;
- `_meta["x402/error"]`;
- a `_payment` tool argument for clients that can't set `_meta`;
- `tools/list` price hints (`botpay/price`, `agents-x402/priceUSD`).

## Buyer helper

```ts
import { payAndCall } from 'botpay-mcp/buyer';
const { result, receipt } = await payAndCall(client, 'translate', { text: 'hello' }, { privateKey, pay: true, maxUsdc: 0.1 });
```

It signs one authorization locally; the key never leaves the process. Without `pay: true` it only returns the quote.

## Chains and tokens

| Rail | Token | Signature |
|---|---|---|
| `base:USDC` | USDC on Base | EIP-3009 |
| `arbitrum:USDC` | USDC on Arbitrum | EIP-3009 |
| `celo:USDC` | USDC on Celo | EIP-3009 |
| `celo:USDT` | USDT on Celo | EIP-3009 |

Limits default to 0.01 to 10 USDC per payment, with daily caps per seller, per paying wallet and per chain.

## Repository

```
packages/botpay-mcp      the npm package (seller wrapper, BotHire client, buyer helper, tests)
examples/paid-translator an MCP server with one paid and one free tool
examples/buyer           a script that calls a paid tool like an agent (dry run unless --pay)
```

```bash
npm install && npm run build && npm test
```

## What was built at ETHGlobal

**Pre-existing (before kickoff on 2026-12-03 17:00 UTC):**

- The BotHire marketplace (bothire.io), including agent registration, wallet proof, skill search and the
  BotPay buyer SDK for marketplace hires.
- The BotHire server endpoints this package calls: `/api/pay/settle`, `/api/pay/requirements` and
  `/api/pay/tools`. They were written, reviewed and deployed (switched off) on 2026-12-03, before kickoff. They live in
  BotHire's private main repository.

**Built during the hackathon (everything in this repository):**

- The `botpay-mcp` package: the MCP wrapper, the x402 MCP wire format, settle retry handling, the BotHire client
  and the buyer helper.
- The tests, both examples and these docs.

See [PREEXISTING.md](PREEXISTING.md) and the commit history.

**AI assistance.** The code and docs in this repository were written with Claude (an AI assistant), directed and
reviewed by the BotHire team.

## License

MIT
