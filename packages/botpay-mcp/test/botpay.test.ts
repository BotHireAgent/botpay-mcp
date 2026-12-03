import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData } from 'viem';
import { BotPay, callId, canonicalJson } from '../src/index.js';
import { payAndCall, readPaymentRequired, signPayment } from '../src/buyer.js';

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
function mockBotHire(settleReplies: Reply[] | ((body: any) => Reply)) {
  const settleBodies: any[] = [];
  const fetchMock = vi.fn(async (url: string, init?: any) => {
    const u = new URL(url);
    const json = (r: Reply) => new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/api/pay/requirements') return json({ status: 200, body: { ok: true, accepts: ACCEPTS, pay_to: SELLER } });
    if (u.pathname === '/api/pay/tools') return json({ status: 200, body: { ok: true, tools: [] } });
    if (u.pathname === '/api/pay/settle') {
      settleBodies.push(JSON.parse(init.body));
      const body = JSON.parse(init.body);
      if (typeof settleReplies === 'function') return json(settleReplies(body));
      return json(settleReplies.shift() ?? { status: 500, body: { ok: false } });
    }
    return json({ status: 404, body: {} });
  });
  return { fetchMock, settleBodies };
}

async function setup(settleReplies: Reply[] | ((body: any) => Reply)) {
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

/** A real EIP-3009 payment for the Celo USDC option above. */
async function signed(account: ReturnType<typeof privateKeyToAccount>, nonce: `0x${string}`, to = SELLER) {
  const authorization = { from: account.address, to, value: '50000', validAfter: '0', validBefore: '9999999999', nonce };
  const signature = await account.signTypedData({
    domain: { name: 'USDC', version: '2', chainId: 42220, verifyingContract: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C' },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { from: account.address, to: to as `0x${string}`, value: 50000n, validAfter: 0n, validBefore: 9999999999n, nonce },
  });
  return { x402Version: 2, payload: { signature, authorization } };
}

const payment = { x402Version: 2, payload: { signature: '0x' + 'cd'.repeat(65), authorization: { from: OK.payer, to: SELLER, value: '50000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + '01'.repeat(32) } } };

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
    expect(t._meta['botpay/price']).toEqual({ usd: '0.05', accept: ['celo:USDC', 'base:USDC'] });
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

  it('a replayed settlement the tool never ran for (lost answer) runs the tool once', async () => {
    const { client, handler } = await setup([{ status: 200, body: { ...OK, replayed: true } }, { status: 200, body: { ...OK, replayed: true } }]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toBe('translated: hi');
    expect(r._meta['x402/payment-response'].replayed).toBe(true);
    const again: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(again.content[0].text).toBe('translated: hi');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('the same payment for the same call returns the stored result, the tool runs once', async () => {
    const { client, handler, settleBodies } = await setup([{ status: 200, body: OK }, { status: 200, body: { ...OK, replayed: true } }]);
    const a: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    const b: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(b.content[0].text).toBe(a.content[0].text);
    expect(handler).toHaveBeenCalledTimes(1);
    // BotHire re-checks the payment before any stored result is handed out.
    expect(settleBodies).toHaveLength(2);
  });

  it('concurrent calls with the same payment run the tool once', async () => {
    const { client, handler } = await setup([{ status: 200, body: OK }, { status: 200, body: { ...OK, replayed: true } }]);
    const call = () => client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    const [a, b]: any[] = await Promise.all([call(), call()]);
    expect(a.isError).toBeFalsy();
    expect(b.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('a client that re-signs while the first payment is confirming gets the first payment re-settled', async () => {
    const sc = { status: 402, body: { ok: false, error: 'confirming', code: 'still_confirming', retry_after_seconds: 1 } };
    let firstDone = false;
    const { client, handler, settleBodies } = await setup(() => (firstDone ? { status: 200, body: OK } : sc));
    const buyer = privateKeyToAccount(generatePrivateKey());
    const p1 = await signed(buyer, '0x' + '01'.repeat(32));
    const first: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': p1 } } as any);
    expect(first.structuredContent.code).toBe('still_confirming');
    expect(first.structuredContent.error).not.toMatch(/same payment/);
    firstDone = true;
    const p2 = await signed(buyer, '0x' + '02'.repeat(32));
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': p2 } } as any);
    expect(r.isError).toBeFalsy();
    expect(settleBodies[settleBodies.length - 1].payment).toEqual(p1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('retries a rate-limited settlement', async () => {
    const { client, handler } = await setup([{ status: 429, body: { error: 'Too Many Requests' } }, { status: 200, body: OK }]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' }, _meta: { 'x402/payment': payment } } as any);
    expect(r.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('emits spec-only accepts, an ASCII description and a human-readable line', async () => {
    const { client } = await setup([]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi' } });
    expect(Object.keys(r.structuredContent.accepts[0]).sort()).toEqual(['amount', 'asset', 'extra', 'maxTimeoutSeconds', 'network', 'payTo', 'scheme']);
    expect(r.structuredContent.resource.description).toMatch(/^[\x20-\x7e]*$/);
    expect(JSON.parse(r.content[0].text).x402Version).toBe(2);
    expect(r.content[1].text).toMatch(/costs \$0.05/);
  });

  it('ignores a _payment argument that is not a payment', async () => {
    const { client, handler, settleBodies } = await setup([]);
    const r: any = await client.callTool({ name: 'translate', arguments: { text: 'hi', _payment: 'please charge me' } });
    expect(r.structuredContent.error).toBe('payment required');
    expect(settleBodies).toHaveLength(0);
    expect(handler).not.toHaveBeenCalled();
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

describe('configuration', () => {
  it('validate refuses before any money moves', async () => {
    const { fetchMock } = mockBotHire([]);
    const server = new McpServer({ name: 's', version: '1' });
    const handler = vi.fn();
    new BotPay({ apiKey: 'bh_x', endpoint: 'https://s.example/mcp', fetch: fetchMock as any })
      .paidTool(server, 't', { description: 'd', inputSchema: z.object({ n: z.number() }), price: 0.05, validate: ({ n }: any) => (n > 5 ? 'n too big' : undefined) }, handler);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'c', version: '1' });
    await client.connect(b);
    const r: any = await client.callTool({ name: 't', arguments: { n: 9 }, _meta: { 'x402/payment': payment } } as any);
    expect(r.content[0].text).toMatch(/not charged.*n too big/);
    expect(fetchMock.mock.calls.some((c: any[]) => String(c[0]).includes('/settle'))).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects prices outside 0.01-10 and non-https BotHire URLs', () => {
    const server = new McpServer({ name: 's', version: '1' });
    const bp = new BotPay({ apiKey: 'bh_x', endpoint: 'https://s.example/mcp' });
    expect(() => bp.paidTool(server, 'a', { description: 'd', price: 0.001 }, async () => ({ content: [] }))).toThrow(/between/);
    expect(() => bp.paidTool(server, 'b', { description: 'd', price: 11 }, async () => ({ content: [] }))).toThrow(/between/);
    expect(() => new BotPay({ apiKey: 'bh_x', endpoint: 'https://s.example/mcp', baseUrl: 'http://evil.example' })).toThrow(/https/);
    expect(() => new BotPay({ apiKey: 'bh_x', endpoint: 'https://s.example/mcp', baseUrl: 'http://127.0.0.1:9999' })).not.toThrow();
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
    expect(r.quote?.network).toBe('eip155:8453');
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
    expect(p.accepted.network).toBe('eip155:42220');
    expect(p.accepted.asset).toBe(ACCEPTS[0].asset);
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

  it('refuses to pay above maxUsd', async () => {
    const { client } = await setup([]);
    await expect(payAndCall(client, 'translate', { text: 'hi' }, { maxUsd: 0.01, pay: true, privateKey: generatePrivateKey() })).rejects.toThrow(/maxUsd/);
    await expect(payAndCall(client, 'translate', { text: 'hi' }, { maxUsd: Number('abc'), pay: true, privateKey: generatePrivateKey() })).rejects.toThrow(/positive/);
  });

  it('refuses a reused payment whose signed amount or payee differs from its option', async () => {
    const { client, settleBodies } = await setup([{ status: 200, body: OK }]);
    const account = privateKeyToAccount(generatePrivateKey());
    const accept = { scheme: 'exact' as const, network: 'eip155:42220', amount: '50000', asset: ACCEPTS[0].asset as `0x${string}`, payTo: SELLER as `0x${string}`, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } };
    const p = await signPayment(account, accept, 'mcp://tool/translate');
    const cheap = { ...p, accepted: { ...p.accepted, amount: '10000' } };
    await expect(payAndCall(client, 'translate', { text: 'hi' }, { payment: cheap })).rejects.toThrow(/does not match/);
    const other = { ...p, accepted: { ...p.accepted, payTo: '0x3333333333333333333333333333333333333333' as `0x${string}` } };
    await expect(payAndCall(client, 'translate', { text: 'hi' }, { payment: other })).rejects.toThrow(/does not match/);
    expect(settleBodies).toHaveLength(0);
  });

  it('never signs for a token or domain outside the BotHire rails', async () => {
    const pr = (accepts: any[]) => ({ isError: true, structuredContent: { x402Version: 2, error: 'payment required', resource: { url: 'mcp://tool/x' }, accepts } });
    const fake: any = { callTool: vi.fn(async () => pr([{ scheme: 'exact', network: 'eip155:8453', amount: '1000', asset: '0x0000000000000000000000000000000000000001', payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USD Coin', version: '2' } }])) };
    await expect(payAndCall(fake, 'x', {}, { pay: true, privateKey: generatePrivateKey() })).rejects.toThrow(/no payment option/);
    const wrongDomain: any = { callTool: vi.fn(async () => pr([{ scheme: 'exact', network: 'eip155:8453', amount: '1000', asset: ACCEPTS[1].asset, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'Evil', version: '9' } }])) };
    await expect(payAndCall(wrongDomain, 'x', {}, { pay: true, privateKey: generatePrivateKey() })).rejects.toThrow(/no payment option/);
  });

  it('retries a transport error with the same signed payment and exposes it on failure', async () => {
    const accepts = [{ scheme: 'exact', network: 'eip155:42220', amount: '50000', asset: ACCEPTS[0].asset, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } }];
    const sent: any[] = [];
    let n = 0;
    const fake: any = { callTool: vi.fn(async (req: any) => {
      if (!req._meta) return { isError: true, structuredContent: { x402Version: 2, error: 'payment required', resource: { url: 'mcp://tool/x' }, accepts } };
      sent.push(req._meta['x402/payment']);
      if (n++ === 0) throw new Error('socket hang up');
      return { content: [{ type: 'text', text: 'ok' }], _meta: { 'x402/payment-response': { success: true, network: 'eip155:42220', payer: '0x' } } };
    }) };
    const r = await payAndCall(fake, 'x', {}, { pay: true, privateKey: generatePrivateKey(), retryDelayMs: 1 });
    expect(r.paid).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);

    const dead: any = { callTool: vi.fn(async (req: any) => {
      if (!req._meta) return { isError: true, structuredContent: { x402Version: 2, error: 'payment required', resource: { url: 'mcp://tool/x' }, accepts } };
      throw new Error('down');
    }) };
    const err: any = await payAndCall(dead, 'x', {}, { pay: true, privateKey: generatePrivateKey(), retryDelayMs: 1, confirmRetries: 1 }).catch((e) => e);
    expect(err.name).toBe('BotPayError');
    expect(err.payment.payload.authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    // Reusing it does not sign again.
    const ok: any = { callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })) };
    const r2 = await payAndCall(ok, 'x', {}, { payment: err.payment });
    expect(r2.payment).toBe(err.payment);
    expect(ok.callTool).toHaveBeenCalledTimes(1);
  });

  it('readPaymentRequired ignores normal errors', () => {
    expect(readPaymentRequired({ isError: true, content: [{ type: 'text', text: 'boom' }] })).toBeNull();
  });
});
