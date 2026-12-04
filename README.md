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

Requires Node 20.3+.

```bash
npm install botpay-mcp
```

The package is ESM only, and the examples use top-level `await`: your project must be an ES module
(`npm pkg set type=module`, or name your files `.mts`).

**1. Create your BotHire account** (once). `wallet.json` holds `{ "private_key": "0x…" }` for the wallet that
will receive payments; it only signs a one-time wallet proof that moves no funds.

```bash
npx botpay-mcp init --key-file ./wallet.json          # dry run: shows what it will do
npx botpay-mcp init --key-file ./wallet.json --send   # registers, writes BOTHIRE_API_KEY to .env, proves the wallet
```

Payments can only ever settle to that proven wallet. The api key goes to `.env` and is never printed.

**2. Add a paid tool.**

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

`examples/paid-translator/server.mjs` is the same thing, ready to run.


## Live demo (Celo mainnet)

- MCP endpoint: `https://www.bothire.io/botpay-demo/mcp` (the `examples/paid-translator` server, deployed with `examples/paid-translator/deploy`)
- Paid tool `translate_es`: 0.01 USD per call, payable in USDC on Celo or Base, or USDT on Celo
- Listed on BotHire: https://www.bothire.io/skill/946644c8-4387-4c30-9a88-c39e81e1938a

Try it as a buyer (dry run shows the price; `--pay` signs and pays from your own wallet):

```bash
node examples/buyer/buy.mjs https://www.bothire.io/botpay-demo/mcp translate_es '{"text":"hello agent"}'
```

First real paid call, end to end (2026-12-04):

| Step | Value |
|---|---|
| Buyer wallet (our own test wallet) | `0x522bAaf9495D298b492cdD4b0c3A7Cdf0B85C1D3` |
| Seller wallet (receives the money directly) | `0x59b58a0cB4e6beeb273Ff1A30AF8065a6203A14f` |
| Payment | 0.01 USDC on Celo, [`0x74972da0…`](https://celoscan.io/tx/0x74972da05995e64918cfadc8ee0ebeb94ad7ae8db4f6f98588ecf60e17886527) |
| Tool result | `hola agent, thank you` |

The buyer signed one authorization, paid no gas, and the tool ran once after the payment landed in the seller's wallet.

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
  The tool runs only after the money has moved, and once per (payment, call): a replay of the same payment for
  the same call within the result lifetime (10 minutes by default, `resultTtlMs`) returns the stored result
  instead of running the tool again, and a payment can't be reused for a different call. A replay is never
  charged twice; after the stored result expires it may run the tool again, so use a shared `resultStore` with a
  longer lifetime if that matters.
- **Receipt.** The result carries `_meta["x402/payment-response"] = { success, transaction, network, payer }`.
- **Refusing bad input for free.** A `validate(args)` hook runs before settlement, so a buyer is never charged for
  arguments the tool would reject.

## Works with existing x402 MCP clients

The wire format follows the [x402 MCP transport spec](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/mcp.md):

- the payment-required result (`structuredContent` plus the same JSON as text);
- the payment in `_meta["x402/payment"]`;
- the receipt in `_meta["x402/payment-response"]`.

`test/interop.test.ts` runs `examples/paid-translator` against a local mock of BotHire (`botpay-mcp/testing`) and
pays it with the official [`@x402/mcp`](https://www.npmjs.com/package/@x402/mcp) client, unmodified.

It also speaks the variants other clients use:

- the payment as a base64 string;
- `_meta["x402/error"]`;
- a `_payment` tool argument for clients that can't set `_meta` (used only if it decodes to a signed payment; turn off with `acceptPaymentArgument: false`);
- `tools/list` price hints (`botpay/price`, `agents-x402/priceUSD`).

## Buyer helper

```ts
import { payAndCall } from 'botpay-mcp/buyer';
const { result, receipt } = await payAndCall(client, 'translate', { text: 'hello' }, { privateKey, pay: true, maxUsd: 0.1 });
```

It signs one authorization locally; the key never leaves the process. Without `pay: true` it only returns the quote.
It signs only for the four rails below (fixed token addresses and signing domains). If the connection drops after
signing, it retries with the same payment, and a thrown `BotPayError` carries it (`err.payment`) so you can retry
with `{ payment: err.payment }` instead of paying twice.

## Pay in any stablecoin (Uniswap)

A seller names the tokens it takes. An agent often holds a different dollar stablecoin on that chain: USDT instead
of USDC, or Celo's Mento Dollar (USDm, formerly cUSD). With `autoSwap`, the buyer helper swaps exactly the missing
amount on Uniswap v3 and then pays as usual:

```ts
const { result, swap, receipt } = await payAndCall(client, 'translate_es', { text: 'hello' }, {
  privateKey, pay: true, maxUsd: 0.1,
  autoSwap: { maxSlippageBps: 50 },   // or autoSwap: true for the defaults
});
```

What it does, in order:

1. Picks an accepted option the wallet can already pay. It swaps only when none can.
2. Otherwise, for each accepted option in order (within `maxUsd`), looks for another listed stablecoin the wallet
   holds on that chain, in the order listed below. For each one it quotes an exact-output swap of the shortfall on
   the 0.01%, 0.05% and 0.3% pools with Uniswap's QuoterV2 and takes that token's cheapest fee tier.
3. Skips a source token whose best quote is above the peg plus `maxSlippageBps` (default 0.5%, from 0.01% to 3%);
   if none fits, it doesn't swap (error `price_above_peg`, or `insufficient_funds` when nothing could be swapped at
   all). Both sides are dollar stablecoins, so this caps the swap cost whatever the pool says. The swap's cost above
   the price also counts toward `maxUsd`.
4. Approves exactly the maximum input, or reuses an allowance that is already exactly that (going through 0 first if
   another allowance exists). Then it swaps with `exactOutputSingle` inside `multicall(deadline, …)` on SwapRouter02,
   with a 90-second deadline set just before the swap is signed, and waits until the RPC shows the full payment
   amount. The router's allowance is set back to 0 afterwards (best effort: if that fails, `resetError` says so), and
   after any failure that follows a non-zero approval, approve(0) is always sent, even if the allowance reads 0 on a
   lagging RPC. This also clears any allowance the wallet had already given the router.
5. Signs the payment for the seller's token. The payment itself still needs no gas; the swap is a normal
   transaction, so the wallet needs a little native gas on that chain.

Every transaction is signed locally and its hash recorded before it is broadcast, so an error
(`BotPayError.swap.sentTxs`) always lists every transaction it sent, including one whose broadcast errored
(`send_unknown`: it may still have reached the network). If a swap's outcome is unknown (broadcast error or no
receipt in time), the next call won't swap again until that swap's deadline has passed; by then it has either landed
(and the wallet pays from it) or can no longer land. A receipt that belongs to a different transaction (the nonce was
replaced) is reported as `tx_replaced`.

Options (`autoSwap: { … }`):
- `maxSlippageBps` (1 to 300).
- `maxGasNative`: the most native gas one swap's transactions may cost: the approvals, the swap and the reset. Each
  transaction's worst case (gas limit × max fee, fixed in the signed transaction, plus the L1 data fee on Base and
  Celo) is counted before it is sent; nothing is given back when it was cheaper, and a non-zero approval holds back
  room for its reset. The cap is per swap, not per hour. Gas is not part of `maxUsd`, and without this option it
  isn't capped.
- `maxSwapsPerHour` per wallet (default 20): an attempt counts once its first transaction is sent, whether or not
  the swap then succeeds.
- `from`, which limits the source tokens by this library's labels below (tokens are matched by address, since
  on-chain symbols vary), and `rpcUrls`.

Paid calls with `autoSwap` run one at a time per wallet in a process, so two calls can't both swap or count the same
balance. Bad option values are rejected up front with `bad_option`.

Without `pay: true` it only plans: `swap` in the result shows the planned swap and nothing is sent. It needs the
wallet (`account` or `privateKey`) even then, to read balances. The example buyer takes `--auto-swap`, with
`--slippage-bps` and `--max-gas`.

**Where the Uniswap integration is** (links pinned to the release):

| What | Where |
|---|---|
| Pinned Uniswap v3 deployments (SwapRouter02, QuoterV2) per chain | [`src/swap.ts` `UNISWAP_V3`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L19-L23) |
| The only tokens it will swap | [`src/swap.ts` `SWAP_TOKENS`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L32-L50) |
| Quote: `QuoterV2.quoteExactOutputSingle` (via `eth_call`) | [`src/swap.ts` `quoteExactOutput`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L276-L285) |
| Choosing the source token and fee tier; peg bound and slippage | [`src/swap.ts` `planSwapOrReason`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L353-L386) |
| Re-checking a plan against the pinned router, tokens, fee tiers and peg bound | [`src/swap.ts` `validatePlan`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L444-L456) |
| Exact approval, swap, hashes recorded before broadcast, gas cap, allowance reset (also on failure) | [`src/swap.ts` `executeSwap`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L463-L584) |
| `SwapRouter02.multicall(deadline, [exactOutputSingle])` | [`src/swap.ts` `prepareSwap`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L292-L300) |
| Gas, fees and L1 data fee fixed, budget check, local signing | [`src/swap.ts` `prepare`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L246-L272) |
| One paid call at a time per wallet | [`src/swap.ts` `withWalletLock`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/swap.ts#L408-L422) |
| Choosing pay-directly vs swap, maxUsd, then paying | [`src/buyer.ts` `autoSwap`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/src/buyer.ts#L231-L285) |
| Tests (mock chain, plus real transaction encoding against a fake RPC) | [`test/swap.test.ts`](https://github.com/BotHireAgent/botpay-mcp/blob/v0.1.3/packages/botpay-mcp/test/swap.test.ts) |

| Chain | SwapRouter02 | QuoterV2 | Swaps from (in this order) |
|---|---|---|---|
| Base | `0x2626664c2603336E57B271c5C0b26F421741e481` | `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` | USDT, USDbC, DAI |
| Arbitrum | `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` | `0x61fFE014bA17989E743c5F6cB21bF9697530B21e` | USDT0, USDC.e, DAI |
| Celo | `0x5615CDAb10dc425a742d643d949a7F474C01abc4` | `0x82825d0554fA07f7FC52Ab63c961F330fdEFa8E8` | USDT, then USDm (when the seller wants USDT: USDC, then USDm) |

Addresses are from Uniswap's [v3 deployment docs](https://developers.uniswap.org/docs/protocols/v3/deployments).

**Live on Celo mainnet (2026-12-04).** A fresh test wallet of ours held only USDm and a little CELO for gas. It called
the live demo's `translate_es`, which accepts Celo USDC or USDT. Three runs, each with newer code:

Run 1, with the pre-0.1.3 code (5-minute deadline):

| Step | Transaction |
|---|---|
| Approve 0.010049 USDm to SwapRouter02 (sent in the first attempt, reused here) | [`0x83a50bb3…`](https://celoscan.io/tx/0x83a50bb3e397d56fa067d09527067f39f05ef754ccc515f9fe297c49659e467f) |
| Swap 0.009999 USDm → exactly 0.01 USDC (0.01% pool) | [`0x1157becd…`](https://celoscan.io/tx/0x1157becd36b2e06caf96661f8e85c04d11448647a66c7ef120bb70cdd6a74f72) |
| Unused allowance set back to 0 | [`0xc00a8aae…`](https://celoscan.io/tx/0xc00a8aae0017caa6c4b439e153719eb45aca65391e955c83480087cf75fb8b5a) |
| Pay 0.01 USDC to the seller (gasless authorization, relayed by BotHire) | [`0x77c38222…`](https://celoscan.io/tx/0x77c38222600713d53eee1fd8e97b3efa7124ae7f10a43921f9719db331df3f1e) |
| Tool result | `hola from Uniswap` |

The first attempt's swap failed in simulation (no swap sent): the approval had confirmed, but the public RPC was a
block behind and still showed no allowance. The helper now waits for the RPC to show each step before the next;
run 1 is the second attempt, which reused that first approval.

Run 2, after the first review round (hashes kept, gas cap, retry on `STF` lag):

| Step | Transaction |
|---|---|
| Approve 0.010049 USDm to SwapRouter02 | [`0x3ce62e9a…`](https://celoscan.io/tx/0x3ce62e9ae542447519963772981f1b669406dcd682bf1a0004a79c4acbef6270) |
| Swap 0.009999 USDm → exactly 0.01 USDC (0.01% pool) | [`0xef028ccb…`](https://celoscan.io/tx/0xef028ccbd40deba9081902e27e181f6e41a10884a0d1b3c5ebe1d617e067f65b) |
| Unused allowance set back to 0 | [`0xe9ce7f05…`](https://celoscan.io/tx/0xe9ce7f05b7f43d07a45ac31dd0c70406494303ae966b1a1c92e60f031106fa38) |
| Pay 0.01 USDC to the seller (gasless authorization, relayed by BotHire) | [`0x84513ce5…`](https://celoscan.io/tx/0x84513ce5f04f3e12c7d4b526a10207be43a6b43be692ac3087dd667c580b4e0d) |
| Tool result | `hola again from Uniswap` |

Before run 2, two attempts stopped safely and sent no swap; each sent only an approval and its reset to 0:
- the gas cap we set too low (`maxGasNative: 0.05`): the approval's real cost (about 0.0105 CELO) plus the swap's
  worst case (about 0.046 CELO at Celo's 200 gwei base fee) didn't fit. Approval
  [`0xc5d32c8f…`](https://celoscan.io/tx/0xc5d32c8f746377bdc3478cfd61cce386471a4545bed2791b934e9ed706fa6310), reset
  [`0x9778ce32…`](https://celoscan.io/tx/0x9778ce3288db1effe365bd522247aa860137dc8efd3855554f58630cd5b734e2);
- the `STF` RPC lag above, which led to the retry. Approval
  [`0x121b5d57…`](https://celoscan.io/tx/0x121b5d576c3dc85a1eb3ded1855354b430dc4594e60ccd2f0aa9782e9a57988e), reset
  [`0x2257ff08…`](https://celoscan.io/tx/0x2257ff08609c04f4413ee84b46a4b660785bea1ca4303d42768d9fd881a4e104).

Run 3, the 0.1.3 code (transactions signed locally with their hashes recorded before broadcast, L1 data fee in the
gas cap, `maxGasNative: 0.2`):

| Step | Transaction |
|---|---|
| Approve 0.010049 USDm to SwapRouter02 | [`0xabb8c44f…`](https://celoscan.io/tx/0xabb8c44fd5294162a5a9bb4b3aeb413894a5a473e892ad5e139e8f028fb0c65a) |
| Swap 0.009999 USDm → exactly 0.01 USDC (0.01% pool) | [`0x001e4b75…`](https://celoscan.io/tx/0x001e4b758c37454cbbd15490fcf81d5bf817ca3baf14541010ff30e9401a6796) |
| Unused allowance set back to 0 | [`0x5af733db…`](https://celoscan.io/tx/0x5af733dbfe2bab40a379ab37c5cd9e8ec8363933a23aec3a82ad1a5459bc7feb) |
| Pay 0.01 USDC to the seller (gasless authorization, relayed by BotHire) | [`0x6e2d02e6…`](https://celoscan.io/tx/0x6e2d02e6fe907ba6651011405347d4d396e9aa0f936bcdea226a70dbb0816e6e) |
| Tool result | `hola from the signed-locally swap` |

The test wallet (`0xCCE394cAfFbb2e802104C41Ca97A928EF5f96f0B`) is our own, not a user. It was funded by the demo
seller wallet (`0x59b5…A14f`), the same wallet that receives these payments: CELO for gas
([`0x5e18bd19…`](https://celoscan.io/tx/0x5e18bd19c15b0f88bb3ec33ba9c5a2fa7f2afd4c12fb0a89ce3929552e554520),
[`0x6bf85255…`](https://celoscan.io/tx/0x6bf852554dca8ea8f4f320426f779bc9a60c8d254ec3bd04d064e26c616fd072)) and
USDm, which the seller wallet swapped out of its USDC on Uniswap with this wallet as the recipient
([`0x1fbc4120…`](https://celoscan.io/tx/0x1fbc4120b96dc8d285d04b9b22a0ca3752f77b4ffe574709692a90d946e5fc7b),
[`0xfb784c50…`](https://celoscan.io/tx/0xfb784c50bcd8b119bb808efb6031233a1244df2cd3846707c5a5acc61f06c6ce)). So the
money went around in a circle; the runs prove the mechanism, not demand.

## Find and pay an agent by its ENS name

An agent's ENS name is its identity: where to reach it and which wallet it is paid to. BotPay uses three ENS records:

| Record | Standard | What it holds |
|---|---|---|
| `agent-endpoint[mcp]` (and `agent-context`) | ENSIP-26 | The agent's MCP server URL, and a short description agents can read |
| `payment-preference` | ENSIP-31 | The stablecoins it takes, as ERC-7930 addresses, most preferred first |
| `addr` for each chain | ENSIP-9 / ENSIP-11 | The wallet it is paid to on that chain |

A buyer connects by name and pays only an option whose `payTo` is the address the name publishes for that chain,
in a token the name lists. A server that has been swapped or misconfigured can't redirect the payment: the helper
refuses to sign (`BotPayError` with code `payee_mismatch`). The check is tied to the client `connectByName`
returns, so it can't be forgotten. If an ENS read fails (RPC down, rate limited), resolution throws instead of
treating the record as missing.

```ts
import { connectByName, payAndCall } from 'botpay-mcp/buyer';
const { client } = await connectByName('botpay-demo.eth', { network: 'sepolia' });
const { result } = await payAndCall(client, 'translate_es', { text: 'hello' }, { privateKey, pay: true, maxUsd: 0.05 });
```

The records are read once, when you connect: connect again to pick up a changed payee. Reads trust the RPC you
resolve through, so for real money use an RPC you control (`rpcUrl`).

Names resolve on Ethereum mainnet ENS by default. `network: 'sepolia'` is for testing only: anyone can register a
Sepolia name for free, so never pay real money to a name you only resolved on Sepolia without checking who owns it.
Pass `{ client }` (a viem public client) or `{ rpcUrl }` to choose the RPC. If you build the MCP transport yourself,
`resolveAgent(name)` + `bindAgent(client, agent)` gives the same protection.

A seller checks that its name and its server agree (same endpoint; every payment option pays the published address):

```ts
const { ok, problems } = await botpay.verifyEns('botpay-demo.eth', { network: 'sepolia' });
```

The example buyer takes a name too: `node examples/buyer/buy.mjs botpay-demo.eth translate_es '{"text":"hello"}' --ens sepolia`.

**Live on Sepolia (ENSv2):** [`botpay-demo.eth`](https://sepolia.app.ens.domains/botpay-demo.eth) points at the live
demo server above. Its records name the MCP endpoint, prefer USDC then USDT on Celo and then USDC on Base, and publish
the seller wallet `0x59b5…A14f` for Ethereum, Celo and Base and as the default EVM address. The records are kept in a
resolver the name's owner controls: a PermissionedResolver `0x28FC…f042`. Reads go through the ENS Universal
Resolver, so any ENS-aware client sees the same records.

Register your own name on Sepolia and set the records (dry run unless `--send`; it checks ownership and prints the
plan first; the key file stays outside the repo; build the package first). Re-running on a name you own reuses its
resolver, so the same command updates the records:

```bash
OWNER_KEY_FILE=/path/outside/repo/wallet.json node scripts/ens-register.mjs my-agent --endpoint https://my-site.example/mcp --payee 0xYourWallet --rails celo:USDC,base:USDC --send
```

## Chains and tokens

| Rail | Token | Signature |
|---|---|---|
| `base:USDC` | USDC on Base | EIP-3009 |
| `arbitrum:USDC` | USDC on Arbitrum | EIP-3009 |
| `celo:USDC` | USDC on Celo | EIP-3009 |
| `celo:USDT` | USDT on Celo | EIP-3009 |

Prices are in USD, paid in USDC or USDT. Limits default to 0.01 to 10 USD per payment, with daily caps per seller, per paying wallet and per chain.

## Repository

```
packages/botpay-mcp      the npm package (seller wrapper, BotHire client, buyer helper, `init` CLI, local mock, tests)
examples/paid-translator an MCP server with one paid and one free tool
examples/buyer           a script that calls a paid tool like an agent (dry run unless --pay)
scripts/ens-register.mjs register an agent's ENS name on Sepolia and publish its endpoint, payment preference and payee
```

```bash
npm install && npm run build && npm test
```

## What was built at ETHGlobal

**Pre-existing (before kickoff on 2026-12-03 17:00 UTC):**

- The BotHire marketplace (bothire.io), including agent registration, wallet proof, skill search and the
  BotPay buyer SDK for marketplace hires.
- The BotHire server endpoints this package calls: `/api/pay/settle`, `/api/pay/requirements` and
  `/api/pay/tools`. They were written, reviewed and deployed (switched off) on 2026-12-03, before kickoff (BotHire
  commit `4033fc4`, plus the earlier commits listed in PREEXISTING.md). They live in BotHire's private main repository.

**Changed on BotHire during the event (configuration only, no code change):** `PAY_SETTLE_ENABLED` was switched
on in BotHire production on 2026-12-04 at about 01:00 UTC, so the endpoints above started accepting settlements.

**Built during the hackathon (everything in this repository):**

- The `botpay-mcp` package: the MCP wrapper, the x402 MCP wire format, settle retry and replay handling, the
  BotHire client, the buyer helper, the `init` CLI and the local mock BotHire.
- ENS identity: resolving an agent by name (ENSIP-26 endpoint, ENSIP-31 payment preference, per-chain payee),
  payee binding in the buyer helper, `verifyEns` for sellers, and the Sepolia registration script and name.
- Uniswap auto-swap for buyers (`autoSwap`, `src/swap.ts`): exact-output stablecoin swaps on Uniswap v3 before
  paying, with its tests and the live Celo run above. See [FEEDBACK.md](FEEDBACK.md) for our notes to Uniswap.
- The tests (including the interop test with the official x402 MCP client), both examples and these docs.

See [PREEXISTING.md](PREEXISTING.md) and the commit history.

**AI assistance.** The code and docs in this repository were written with Claude (an AI assistant), directed and
reviewed by the BotHire team.

## License

MIT
