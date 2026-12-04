// Call a paid MCP tool as an agent would. Dry run by default (shows the price); --pay signs and pays.
//
//   node buy.mjs <server-url | name.eth> <tool> '<json args>' [--pay] [--prefer celo:USDC,base:USDC] [--max 0.1] [--ens mainnet|sepolia]
//   BUYER_KEY_FILE=/path/outside/repo/buyer.json   (JSON with private_key; needed only with --pay)
//   With an ENS name, the server comes from the name's agent-endpoint[mcp] record and payment goes only to the
//   wallet the name publishes. Names resolve on Ethereum mainnet ENS; --ens sepolia uses Sepolia (testing only:
//   anyone can register a Sepolia name, so paying one needs --pay-testnet-name). ENS_RPC_URL overrides the RPC.
//   Only *.eth names are recognised here (the SDK also takes DNS names imported into ENS).
//   --auto-swap: if the wallet lacks the token the tool accepts, swap another stablecoin it holds on that chain into
//   exactly the missing amount on Uniswap v3 first (needs a little native gas there; --slippage-bps, default 50;
//   --max-gas caps the swap's gas in the chain's native token, e.g. 0.1 on Celo, 0.0005 on Base).
//   With --auto-swap the dry run also needs BUYER_KEY_FILE, to read the wallet's balances; nothing is sent without --pay.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { connectByName, payAndCall } from 'botpay-mcp/buyer';

const usage = "usage: node buy.mjs <server-url | name.eth> <tool> '<json args>' [--pay] [--prefer …] [--max 0.1] [--ens mainnet|sepolia] [--auto-swap [--slippage-bps 50] [--max-gas 0.1]]";
let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true, strict: true,
    options: { pay: { type: 'boolean' }, prefer: { type: 'string' }, max: { type: 'string' }, ens: { type: 'string' }, 'pay-testnet-name': { type: 'boolean' },
      'auto-swap': { type: 'boolean' }, 'slippage-bps': { type: 'string' }, 'max-gas': { type: 'string' } },
  });
} catch (e) { console.error(`${e.message}\n${usage}`); process.exit(1); }
const { values: o, positionals } = parsed;
const [url, tool, json = '{}'] = positionals;
if (!url || !tool || positionals.length > 3) { console.error(usage); process.exit(1); }
if (o.ens && o.ens !== 'mainnet' && o.ens !== 'sepolia') { console.error('--ens must be mainnet or sepolia'); process.exit(1); }
const pay = !!o.pay;
if (pay && o.ens === 'sepolia' && !o['pay-testnet-name']) {
  console.error('Refusing to pay real stablecoins to a name resolved on Sepolia ENS (anyone can register one). Check who owns it, then add --pay-testnet-name.');
  process.exit(1);
}

let privateKey;
if (pay || o['auto-swap']) {
  const file = process.env.BUYER_KEY_FILE;
  if (!file) { console.error('Set BUYER_KEY_FILE to a JSON file with private_key (kept outside the repo).'); process.exit(1); }
  let k = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(k)) k = k[0];
  privateKey = k.private_key || k.privateKey;
}

let client, agent;
if (/^[^/:]+\.eth$/i.test(url)) {
  const network = o.ens ?? 'mainnet';
  ({ client, agent } = await connectByName(url, { network, rpcUrl: process.env.ENS_RPC_URL, clientInfo: { name: 'botpay-buyer-example', version: '0.1.0' } }));
  console.log(`${agent.name} (ENS on ${network}) -> ${agent.mcp}`);
} else {
  client = new Client({ name: 'botpay-buyer-example', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
}
const out = await payAndCall(client, tool, JSON.parse(json), {
  pay, privateKey, prefer: o.prefer?.split(','), maxUsd: Number(o.max || 0.1),
  ...(o['auto-swap'] ? { autoSwap: { maxSlippageBps: Number(o['slippage-bps'] || 50), ...(o['max-gas'] ? { maxGasNative: Number(o['max-gas']) } : {}) } } : {}),
});
const s = out.swap;
const fmt = (v, d) => (Number(v) / 10 ** d).toString();
if (s) {
  console.log(`${s.swapTx ? 'swapped' : 'would swap'} up to ${fmt(s.amountInMaximum, s.from.decimals)} ${s.from.symbol} -> ${fmt(s.amountOut, s.to.decimals)} ${s.to.symbol} on Uniswap v3 (fee ${s.fee / 1e4}%, quote ${fmt(s.quotedIn, s.from.decimals)})`);
  if (s.swapTx) console.log('swap tx:', s.swapTx, s.approveTxs.length ? `approve: ${s.approveTxs.join(', ')}` : '', s.resetTx ? `reset: ${s.resetTx}` : '');
}
if (!out.paid && out.quote) {
  console.log(`dry run: ${tool} costs $${Number(out.quote.amount) / 1e6} on ${out.quote.rail} to ${out.quote.payTo}. Re-run with --pay.`);
} else {
  console.log('result:', JSON.stringify(out.result.content));
  if (out.receipt) console.log('receipt:', out.receipt);
}
await client.close();
