// Call a paid MCP tool as an agent would. Dry run by default (shows the price); --pay signs and pays.
//
//   node buy.mjs <server-url> <tool> '<json args>' [--pay] [--prefer celo:USDC,base:USDC] [--max 0.1]
//   BUYER_KEY_FILE=/path/outside/repo/buyer.json   (JSON with private_key; needed only with --pay)
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { payAndCall } from 'botpay-mcp/buyer';

const [url, tool, json = '{}'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flag = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
if (!url || !tool) { console.error('usage: node buy.mjs <server-url> <tool> \'<json args>\' [--pay]'); process.exit(1); }
const pay = process.argv.includes('--pay');

let privateKey;
if (pay) {
  const file = process.env.BUYER_KEY_FILE;
  if (!file) { console.error('Set BUYER_KEY_FILE to a JSON file with private_key (kept outside the repo).'); process.exit(1); }
  let k = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(k)) k = k[0];
  privateKey = k.private_key || k.privateKey;
}

const client = new Client({ name: 'botpay-buyer-example', version: '0.1.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
const out = await payAndCall(client, tool, JSON.parse(json), {
  pay, privateKey, prefer: flag('--prefer')?.split(','), maxUsdc: Number(flag('--max') || 0.1),
});
if (!out.paid && out.quote) {
  console.log(`dry run: ${tool} costs ${Number(out.quote.amount ?? out.quote.maxAmountRequired) / 1e6} USDC on ${out.quote.rail || out.quote.network} to ${out.quote.payTo}. Re-run with --pay.`);
} else {
  console.log('result:', JSON.stringify(out.result.content));
  if (out.receipt) console.log('receipt:', out.receipt);
}
await client.close();
