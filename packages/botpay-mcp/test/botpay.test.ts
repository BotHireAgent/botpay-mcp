import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData } from 'viem';
import { BotPay, callId, canonicalJson } from '../src/index.js';
import { payAndCall, readPaymentRequired } from '../src/buyer.js';

const SELLER = '0x1111111111111111111111111111111111111111';
const ACCEPTS = [
  {
    scheme: 'exact', network: 'eip155:42220', asset: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', payTo: SELLER,
    maxAmountRequired: '50000', maxTimeoutSeconds: 600, resource: 'https://seller.example/mcp#translate',
    description: 'Translate', mimeType: 'application/json', extra: { name: 'USDC', version: '2' }, rail: 'celo:USDC',
  },
  {
    scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: SELLER,
    maxAmountRequired: '50000', maxTimeoutSeconds: 600, extra: { name: 'USD Coin', version: '2' }, rail: 'base:USDC',
  },
];
const OK = { ok: true, tx_hash: '0x' + 'ab'.repeat(32), network: 'eip155:42220', payer: '0x2222222222222222222222222222222222222222', pay_to: SELLER, asset: ACCEPTS[0].asset, amount: '50000', settled_at: '2026-12-04T00:00:00Z' };

type Reply = { status: number; body: any };
function mockBotHire(settleReplies: Reply[]) {
  const settleBodies: any[] = [];
  const fetchMock = vi.fn(async (url: string, init?: any) => {
    const u = new URL(url);
    const json = (r: Reply) => new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/api/pay/requirements') return json({ status: 200, body: { ok: true, accepts: ACCEPTS, pay_to: SELLER } });
    if (u.pathname === '/api/pay/tools') return json({ status: 200, body: { ok: true, tools: [] } });
    if (u.pathname === '/api/pay/settle') {
      settleBodies.push(JSON.parse(init.body));
      return json(settleReplies.shift() ?? { status: 500, body: { ok: false } });
    }
    return json({ status: 404, body: {} });
  });
  return { fetchMock, settleBodies };
}

async function setup(settleReplies: Reply[]) {
  const { fetchMock, settleBodies } = mockBotHire(settleReplies);
  const handler = vi.fn(async ({ text }: { text: string }) => ({ content: [{ type: 'text', text: `translated: ${text}` }] }));
  const server = new McpServer({ name: 'seller', version: '1.0.0' });
  const botpay = new BotPay({ apiKey: 'bh_test', endpoint: 'https://seller.example/mcp', fetch: fetchMock as any, maxConfirmWaitMs: 3000 });
  botpay.paidTool(server, 'translate', { description: 'Translate text', inputSchema: { text: z.string() }, price: '0.05', accept: ['celo:USDC', 'base:USDC'] }, handler);
  server.registerTool('ping', { description: 'free', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'buyer', version: '1.0.0' });
  await client.connect(b);
  return { client, handler, fetchMock, settleBodies };
}

const payment = { x402Version: 2, payload: { signature: '0xsig', authorization: { from: OK.payer, to: SELLER, value: '50000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + '01'.repeat(32) } } };

describe('seller wrapper', () => {
  it('unpaid call returns the x402 MCP payment-required result and does not run the tool', async () => {
    const { client, handler } = await setup([]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.x402Version).toBe(2);
    expect(r.structuredContent.resource.url).toBe('mcp://tool/translate');
    expect(r.structuredContent.accepts[0].amount).toBe('50000');
    expect(JSON.parse(r.content[0].text).accepts).toHaveLength(2);
    expect(r._meta['x402/error'].accepts).toHaveLength(2);
    expect(handler).not.toHaveBeenCalled();
  });

  it('advertises the price in tools/list _meta', async () => {
    const { client } = await setup([]);
    const { tools } = await client.listTools();
    const t: any = tools.find((x) => x.name === 'translate');
    expect(t._meta['botpay/price']).toEqual({ usdc: '0.05', accept: ['celo:USDC', 'base:USDC'] });
    expect(t._meta['agents-x402/paymentRequired']).toBe(true);
    expect(t._meta['agents-x402/priceUSD']).toBe(0.05);
  });

  it('paid call settles with tool_name + call_id, runs the tool once, returns the receipt', async () => {
    const { client, handler, settleBodies } = await setup([{ status: 200, body: OK }]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toBe('translated: hi');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(settleBodies).toHaveLength(1);
    expect(settleBodies[0].tool_name).toBe('translate');
    expect(settleBodies[0].call_id).toBe(callId('translate', { text: 'hi' }));
    expect(settleBodies[0].payment).toEqual(payment);
    expect(settleBodies[0].accepts).toHaveLength(2);
    expect(r._meta['x402/payment-response']).toMatchObject({ success: true, transaction: OK.tx_hash, network: OK.network, payer: OK.payer });
  });

  it('a refused settlement returns payment-required with the code and never runs the tool', async () => {
    const { client, handler } = await setup([{ status: 402, body: { ok: false, error: 'bad signature', code: 'invalid_signature', charged: false } }]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('invalid_signature');
    expect(r.structuredContent.error).toBe('bad signature');
    expect(handler).not.toHaveBeenCalled();
  });

  it('retries a still-confirming settlement with the identical body, then runs the tool', async () => {
    const { client, handler, settleBodies } = await setup([
      { status: 402, body: { ok: false, error: 'confirming', code: 'still_confirming', retry_after_seconds: 1, charged: 'unknown' } },
      { status: 200, body: OK },
    ]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(r.isError).toBeFalsy();
    expect(settleBodies).toHaveLength(2);
    expect(settleBodies[1]).toEqual(settleBodies[0]);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('gives up waiting and tells the buyer to retry the same payment', async () => {
    const sc = { status: 402, body: { ok: false, error: 'confirming', code: 'still_confirming', retry_after_seconds: 1 } };
    const { client, handler } = await setup([sc, sc, sc, sc, sc, sc]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('still_confirming');
    expect(r.structuredContent.retryable).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  it('treats replayed:true (our lost 200) as success and runs the tool', async () => {
    const { client, handler } = await setup([{ status: 200, body: { ...OK, replayed: true } }]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(r.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(r._meta['x402/payment-response'].replayed).toBe(true);
  });

  it('accepts a base64 payment in _meta and in the _payment argument (stripped before the handler)', async () => {
    const b64 = Buffer.from(JSON.stringify(payment)).toString('base64');
    const { client, handler, settleBodies } = await setup([{ status: 200, body: OK }, { status: 200, body: OK }]);
    await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': b64 } } as any);
    await client.callTool({ name: 'translate', arguments: { text: 'yo', _payment: b64 } });
    expect(settleBodies[0].payment).toBe(b64);
    expect(settleBodies[1].payment).toBe(b64);
    expect(settleBodies[1].call_id).toBe(callId('translate', { text: 'yo' }));
    expect(handler.mock.calls[1][0]).toEqual({ text: 'yo' });
  });

  it('free tools are untouched', async () => {
    const { client, fetchMock } = await setup([]);
    const r: any = await client.callTool({ name: 'ping', arguments: {} });
    expect(r.content[0].text).toBe('pong');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('call_id', () => {
  it('is the sha256 of canonical {tool, arguments} without _payment', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(callId('t', { b: 1, a: 2, _payment: 'x' })).toBe(callId('t', { a: 2, b: 1 }));
    expect(callId('t', { a: 1 })).not.toBe(callId('t', { a: 2 }));
  });
});

describe('buyer helper', () => {
  it('dry run returns the quote without paying', async () => {
    const { client, settleBodies } = await setup([]);
    const r = await payAndCall(client, 'translate', { text: 'hi' }, { prefer: ['base:USDC'] });
    expect(r.paid).toBe(false);
    expect(r.quote?.rail).toBe('base:USDC');
    expect(settleBodies).toHaveLength(0);
  });

  it('signs a valid EIP-3009 authorization for the chosen option and returns the receipt', async () => {
    const { client, settleBodies } = await setup([{ status: 200, body: OK }]);
    const account = privateKeyToAccount(generatePrivateKey());
    const r = await payAndCall(client, 'translate', { text: 'hi' }, { account, pay: true, prefer: ['celo:USDC'] });
    expect(r.paid).toBe(true);
    expect(r.result.content[0].text).toBe('translated: hi');
    expect(r.receipt?.transaction).toBe(OK.tx_hash);
    const p = settleBodies[0].payment;
    expect(p.accepted.rail).toBe('celo:USDC');
    const a = p.payload.authorization;
    expect(a.to).toBe(SELLER);
    expect(a.value).toBe('50000');
    const valid = await verifyTypedData({
      address: account.address,
      domain: { name: 'USDC', version: '2', chainId: 42220, verifyingContract: ACCEPTS[0].asset as `0x${string}` },
      types: { TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'TransferWithAuthorization',
      message: { from: account.address, to: SELLER, value: 50000n, validAfter: 0n, validBefore: BigInt(a.validBefore), nonce: a.nonce },
      signature: p.payload.signature,
    });
    expect(valid).toBe(true);
  });

  it('refuses to pay above maxUsdc', async () => {
    const { client } = await setup([]);
    await expect(payAndCall(client, 'translate', { text: 'hi' }, { maxUsdc: 0.01, pay: true, privateKey: generatePrivateKey() })).rejects.toThrow(/maxUsdc/);
  });

  it('readPaymentRequired ignores normal errors', () => {
    expect(readPaymentRequired({ isError: true, content: [{ type: 'text', text: 'boom' }] })).toBeNull();
  });
});
