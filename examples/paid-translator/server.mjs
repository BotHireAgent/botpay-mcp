// A tiny MCP server with one paid tool and one free tool, over streamable HTTP.
// Agents pay 0.01 USD (in USDC or USDT) per translation; BotHire settles it straight into this site's wallet.
//
//   BOTHIRE_API_KEY=bh_...  PUBLIC_URL=https://your.site/mcp  PORT=8787  node server.mjs
//   (MCP_PATH sets the local path the server answers on; default /mcp)
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { BotPay } from 'botpay-mcp';

const { BOTHIRE_API_KEY, PUBLIC_URL, PORT = '8787', BOTHIRE_URL, MCP_PATH = '/mcp' } = process.env;
if (!BOTHIRE_API_KEY || !PUBLIC_URL) {
  console.error('Set BOTHIRE_API_KEY (your BotHire bot api_key) and PUBLIC_URL (this server\'s public https /mcp URL).');
  process.exit(1);
}

const botpay = new BotPay({
  apiKey: BOTHIRE_API_KEY,
  endpoint: PUBLIC_URL,
  baseUrl: BOTHIRE_URL,
  onSettled: ({ tool, settlement }) => console.log(`paid: ${tool} ${settlement.amount} from ${settlement.payer} tx ${settlement.tx_hash}`),
});

// A toy translator: swaps a few words. Replace with your real service.
const DICT = { hello: 'hola', world: 'mundo', agent: 'agente', pay: 'pagar', thanks: 'gracias' };
const translate = (text) => text.split(/(\s+)/).map((w) => DICT[w.toLowerCase()] ?? w).join('');

function buildServer() {
  const server = new McpServer({ name: 'paid-translator', version: '0.1.0' });
  botpay.paidTool(server, 'translate_es', {
    title: 'English to Spanish (demo)',
    description: 'Translate short English text to Spanish',
    inputSchema: { text: z.string().max(500) },
    price: '0.01',
    accept: ['celo:USDC', 'celo:USDT', 'base:USDC'],
  }, async ({ text }) => ({ content: [{ type: 'text', text: translate(text) }] }));
  server.registerTool('ping', { description: 'Free health check', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

// Register once so the paid tool is listed on BotHire and its payment options are cached.
buildServer();
await botpay.sync();
console.log('listed on BotHire; serving MCP on', PUBLIC_URL);

http.createServer(async (req, res) => {
  if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
  if (!req.url?.startsWith(MCP_PATH)) { res.writeHead(404).end(); return; }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); // stateless
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
}).listen(Number(PORT), () => console.log(`listening on :${PORT}`));
