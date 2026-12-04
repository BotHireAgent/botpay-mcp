# botpay-mcp

Charge AI agents per MCP tool call. Prices are in USD, paid in USDC or USDT. BotHire verifies each payment and
settles it into **your own wallet**; it pays the network fee and never holds the money.

Requires Node 20.3+.

```bash
npm install botpay-mcp
```

The package is ESM only, and the examples use top-level `await`: your project must be an ES module
(`npm pkg set type=module`, or name your files `.mts`).

## 1. Create your BotHire account

```bash
npx botpay-mcp init --key-file ./wallet.json          # dry run: shows what it will do
npx botpay-mcp init --key-file ./wallet.json --send   # registers, writes BOTHIRE_API_KEY to .env, proves the wallet
```

`wallet.json` holds `{ "private_key": "0x…" }` for the wallet that receives payments. It is used only to sign the
one-time wallet proof (an offchain signature that moves no funds). The api key is written to `.env`, never printed.

## 2. Add a paid tool

```bash
npm install botpay-mcp @modelcontextprotocol/sdk zod
```

```ts
// server.ts  (run with: node --env-file=.env server.js, after compiling; or tsx --env-file=.env server.ts)
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { BotPay } from 'botpay-mcp';

// Your real work goes here.
async function translate(text: string): Promise<string> {
  return `(es) ${text}`;
}

const botpay = new BotPay({ apiKey: process.env.BOTHIRE_API_KEY!, endpoint: 'https://your.site/mcp' });

function buildServer() {
  const server = new McpServer({ name: 'my-tools', version: '1.0.0' });
  botpay.paidTool(server, 'translate', {
    description: 'Translate text to Spanish',
    inputSchema: { text: z.string().max(500) },
    price: '0.05', // USD per call (paid in USDC or USDT), 0.01 to 10
  }, async ({ text }) => ({ content: [{ type: 'text', text: await translate(text) }] }));
  server.registerTool('ping', { description: 'Free tools stay as they are' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

buildServer();        // register the tools once...
await botpay.sync();  // ...then list them on BotHire and cache their payment options

http.createServer(async (req, res) => {
  // One server + transport per request (stateless), closed when the response ends.
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}).listen(8787);
```

A call without a payment gets a standard x402 "payment required" result. A call with a payment is settled first;
the tool runs once per (payment, call), and a replay of the same payment for the same call returns the stored
result. The result carries the receipt in `_meta["x402/payment-response"]`.

Options worth knowing: `validate(args)` refuses bad arguments before any money moves, `onSettled` and `onError`
hooks, and `resultStore` for a shared replay cache when you run several instances.

Stored results are kept 10 minutes by default (`resultTtlMs`) and are bound to the MCP session when the transport
has one. On a server without sessions (like the stateless example above), someone who copies a buyer's full signed
payment from the chain and sends the exact same arguments within that window can read the same result; BotHire
still re-checks the payment first. Within that window the tool never runs twice for one payment and call; after
the stored result expires, a replay is still never charged again but may run the tool again. Keep the TTL short
if results are sensitive.

`viem` is a dependency for signature checks; it lists the `ws` package, which has had advisories, but botpay-mcp
never creates a websocket transport, so that code is not loaded.

## Paying as an agent

Any client that speaks the x402 MCP transport works (tested against `@x402/mcp`). Or use the helper:

```ts
import { payAndCall } from 'botpay-mcp/buyer';
const { result, receipt } = await payAndCall(client, 'translate', { text: 'hello' }, { privateKey, pay: true, maxUsd: 0.1 });
```

It only signs for BotHire's rails (USDC on Base, Arbitrum and Celo; USDT on Celo).

If the wallet holds a different dollar stablecoin on that chain (for example USDT, DAI or Celo's USDm), add
`autoSwap: true`. The helper then swaps exactly the missing amount on Uniswap v3 before paying, within the peg plus
0.5% (`autoSwap: { maxSlippageBps }`), with an exact approval that is set back to 0 afterwards (also on failure). The
swap is a normal transaction, so the wallet needs a little native gas on that chain; gas is not part of `maxUsd`, so
cap it with `autoSwap: { maxGasNative }` (per swap, including the L1 data fee on Base and Celo). Paid calls with
`autoSwap` run one at a time per wallet. Each transaction is signed locally and its hash recorded before it is
broadcast, so the result or the error lists every transaction it sent (`swap.sentTxs`). Without `pay: true` it only returns the planned
`swap` (it still needs the wallet, to read balances). Details: the
[repository README](https://github.com/BotHireAgent/botpay-mcp#pay-in-any-stablecoin-uniswap).

## ENS: find and pay an agent by name

An agent can publish its MCP endpoint (ENSIP-26 `agent-endpoint[mcp]`), the stablecoins it takes (ENSIP-31
`payment-preference`) and its wallet per chain (`addr`) on its ENS name. A buyer that connects by name pays only the
address the name publishes for that chain, in a token the name lists; otherwise it refuses with `payee_mismatch`.

```ts
import { connectByName, payAndCall } from 'botpay-mcp/buyer';
const { client } = await connectByName('my-agent.eth');            // mainnet ENS; { network: 'sepolia' } for testing
await payAndCall(client, 'translate', { text: 'hi' }, { privateKey, pay: true, maxUsd: 0.1 });
```

Sellers check their name against their server with `await botpay.verifyEns('my-agent.eth')` (returns
`{ ok, problems }`). Lower-level helpers (`resolveAgent`, `parsePaymentPreference`, `encodePaymentPreference`,
`payeeMismatch`) are in `botpay-mcp/ens`. ENS reads fail closed: an RPC error throws instead of counting as
"no record". Use an RPC you control (`rpcUrl`) when real money depends on the answer.

## Local testing

```ts
import { startMockBotHire } from 'botpay-mcp/testing';
const mock = await startMockBotHire();   // point BotPay's baseUrl at mock.url
```

More: https://github.com/BotHireAgent/botpay-mcp

MIT
