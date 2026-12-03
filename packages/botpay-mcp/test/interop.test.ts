// Interop: the example paid server (examples/paid-translator, run as its own process) against the local mock
// BotHire, paid by the OFFICIAL x402 MCP client (@x402/mcp). Proves a client that speaks the x402 MCP transport
// spec can pay a botpay-mcp tool without knowing anything about BotPay. Needs `npm run build` first (the example
// imports the built package); skipped when dist/ is missing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createx402MCPClient } from '@x402/mcp';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { startMockBotHire, type MockBotHire } from '../src/testing.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const example = path.resolve(here, '../../../examples/paid-translator/server.mjs');
const built = fs.existsSync(path.resolve(here, '../dist/index.js'));

const freePort = () => new Promise<number>((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });

describe.skipIf(!built)('interop with the official x402 MCP client', () => {
  let mock: MockBotHire;
  let proc: ChildProcess;
  let mcpUrl: string;

  beforeAll(async () => {
    mock = await startMockBotHire();
    const port = await freePort();
    mcpUrl = `http://127.0.0.1:${port}/mcp`;
    proc = spawn(process.execPath, [example], {
      env: { ...process.env, BOTHIRE_API_KEY: 'bh_interop', PUBLIC_URL: 'https://seller.example/mcp', PORT: String(port), BOTHIRE_URL: mock.url },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('example server did not start')), 15_000);
      proc.stdout!.on('data', (d) => { if (String(d).includes('listening on')) { clearTimeout(t); resolve(); } });
      proc.on('exit', (c) => reject(new Error(`example server exited ${c}`)));
    });
  }, 30_000);

  afterAll(async () => {
    proc?.kill();
    await mock?.close();
  });

  it('pays the paid tool and gets the result plus the payment response', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    let required: any = null;
    const client = createx402MCPClient({
      name: 'reference-buyer', version: '1.0.0',
      schemes: [{ network: 'eip155:*', client: new ExactEvmScheme(account) }],
      onPaymentRequested: async (ctx: any) => { required = ctx.paymentRequired; return true; },
    } as any);
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
    const r: any = await client.callTool('translate_es', { text: 'hello world' });
    expect(required?.accepts?.length).toBeGreaterThan(0);
    expect(r.isError).toBeFalsy();
    expect(r.content?.[0]?.text).toBe('hola mundo');
    expect(r.paymentMade).toBe(true);
    expect(r.paymentResponse?.success).toBe(true);
    expect(mock.settles).toHaveLength(1);
    expect(mock.settles[0].tool_name).toBe('translate_es');
    await (client as any).client?.close?.();
  }, 60_000);

  it('the free tool needs no payment', async () => {
    const client = createx402MCPClient({ name: 'reference-buyer', version: '1.0.0', schemes: [] } as any);
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
    const r: any = await client.callTool('ping', {});
    expect(r.content?.[0]?.text).toBe('pong');
    await (client as any).client?.close?.();
  }, 30_000);
});
