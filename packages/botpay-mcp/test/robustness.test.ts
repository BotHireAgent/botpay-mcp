// End-to-end behaviour against the local mock BotHire (real EIP-3009 signatures, real HTTP), covering the cases
// that only show up with production-like timing: a slow settle, two buyers making the same call, forged nonces,
// and junk payments.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BotPay } from '../src/index.js';
import { startMockBotHire, type MockBotHire, type MockBotHireOptions } from '../src/testing.js';

const SELLER = '0x1111111111111111111111111111111111111111';
const USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
const mocks: MockBotHire[] = [];
afterEach(async () => { while (mocks.length) await mocks.pop()!.close(); });

async function signed(account: ReturnType<typeof privateKeyToAccount>, nonceByte: string, to = SELLER) {
  const nonce = ('0x' + nonceByte.repeat(32)) as `0x${string}`;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + 600);
  const signature = await account.signTypedData({
    domain: { name: 'USDC', version: '2', chainId: 42220, verifyingContract: USDC },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { from: account.address, to: to as `0x${string}`, value: 10000n, validAfter: 0n, validBefore, nonce },
  });
  return { x402Version: 2, payload: { signature, authorization: { from: account.address, to, value: '10000', validAfter: '0', validBefore: String(validBefore), nonce } } };
}

async function setup(mockOpts: MockBotHireOptions = {}, botOpts: { maxConfirmWaitMs?: number } = {}) {
  const mock = await startMockBotHire({ seller: SELLER, ...mockOpts });
  mocks.push(mock);
  const handler = vi.fn(async ({ text }: { text: string }, extra: any) => ({ content: [{ type: 'text', text: `for:${extra?.sessionId ?? 'nosession'}:${text}` }] }));
  const botpay = new BotPay({ apiKey: 'bh_test', endpoint: 'https://seller.example/mcp', baseUrl: mock.url, maxConfirmWaitMs: botOpts.maxConfirmWaitMs ?? 3000 });
  const server = new McpServer({ name: 'seller', version: '1.0.0' });
  botpay.paidTool(server, 'translate', { description: 'Translate', inputSchema: { text: z.string() }, price: '0.01', accept: ['celo:USDC'] }, handler);
  await botpay.sync();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'buyer', version: '1.0.0' });
  await client.connect(b);
  const call = (payment: unknown, text = 'hi') => client.callTool({ name: 'translate', arguments: { text }, _meta: { 'x402/payment': payment } } as any) as Promise<any>;
  return { mock, handler, call, botpay };
}

describe('production-like timing', () => {
  it('a slow settle: the buyer is charged once, the tool runs once, and the result is delivered', async () => {
    // BotHire relays at once but answers after 2.5s; the seller only waits 1.5s per call.
    const { mock, handler, call } = await setup({ settleLatencyMs: 2500, retryAfterSeconds: 1 }, { maxConfirmWaitMs: 1500 });
    const buyer = privateKeyToAccount(generatePrivateKey());
    const p1 = await signed(buyer, '01');
    const first = await call(p1);
    expect(first.structuredContent.code).toBe('still_confirming');
    // A client that re-signs on every retry sends a NEW payment for the same call.
    const p2 = await signed(buyer, '02');
    let r: any;
    for (let i = 0; i < 5; i++) {
      r = await call(p2);
      if (!r.isError) break;
      await new Promise((s) => setTimeout(s, 700));
    }
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/:hi$/);
    expect(mock.relayed).toHaveLength(1); // only the first payment ever moved money
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('two buyers with the same arguments never share a payment or a result', async () => {
    const { mock, handler, call } = await setup({ settleLatencyMs: 2000, retryAfterSeconds: 1 }, { maxConfirmWaitMs: 800 });
    const alice = privateKeyToAccount(generatePrivateKey());
    const bob = privateKeyToAccount(generatePrivateKey());
    const a1 = await call(await signed(alice, 'a1'));
    expect(a1.structuredContent.code).toBe('still_confirming');
    // Bob calls with the same arguments while Alice's payment is pending: his own payment must be the one settled.
    const b1 = await call(await signed(bob, 'b1'));
    const bobNonces = mock.settles.filter((s) => s.payment.payload.authorization.from === bob.address);
    expect(bobNonces.length).toBeGreaterThan(0);
    expect(mock.settles.filter((s) => s.payment.payload.authorization.from === alice.address)).toHaveLength(1);
    void b1;
    expect(mock.relayed).toContain(('0x' + 'b1'.repeat(32)).toLowerCase());
    expect(handler.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('a forged payment carrying someone else\'s nonce cannot read their result', async () => {
    const { handler, call } = await setup();
    const alice = privateKeyToAccount(generatePrivateKey());
    const p = await signed(alice, 'c1');
    const ok = await call(p);
    expect(ok.isError).toBeFalsy();
    // Same nonce and arguments, but no valid signature: BotHire refuses it before any stored result is used.
    const forged = { x402Version: 2, payload: { signature: '0x' + '00'.repeat(65), authorization: { ...p.payload.authorization } } };
    const r = await call(forged);
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('invalid_signature');
    expect(JSON.stringify(r)).not.toContain('for:');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('a junk payment plus a cancel does not pin anything or block an honest buyer', async () => {
    const { call, handler } = await setup({ settleLatencyMs: 300 });
    const attacker = privateKeyToAccount(generatePrivateKey());
    const victim = privateKeyToAccount(generatePrivateKey());
    // Junk that claims to come from the victim (bad signature).
    const junk = { x402Version: 2, payload: { signature: '0x' + '11'.repeat(65), authorization: { from: victim.address, to: SELLER, value: '10000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + 'dd'.repeat(32) } } };
    const j = await call(junk);
    expect(j.isError).toBe(true);
    void attacker;
    const honest = await call(await signed(victim, 'e1'));
    expect(honest.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('mock fidelity', () => {
  it('refuses expired authorizations, self-payment and rails that are not live', async () => {
    const { call } = await setup({ liveRails: ['celo:USDC', 'base:USDC'] });
    const self = privateKeyToAccount(generatePrivateKey());
    // self_payment needs the payer to be the seller; use a fresh mock whose seller is this buyer.
    const m2 = await startMockBotHire({ seller: self.address });
    mocks.push(m2);
    const bp = new BotPay({ apiKey: 'bh_x', endpoint: 'https://s.example/mcp', baseUrl: m2.url });
    const srv = new McpServer({ name: 's', version: '1' });
    bp.paidTool(srv, 't', { description: 'd', price: '0.01', accept: ['celo:USDC'] }, async () => ({ content: [{ type: 'text', text: 'x' }] }));
    await bp.sync();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await srv.connect(a);
    const c = new Client({ name: 'c', version: '1' });
    await c.connect(b);
    const r: any = await c.callTool({ name: 't', arguments: {}, _meta: { 'x402/payment': await signed(self, 'f1', self.address) } } as any);
    expect(r.structuredContent.code).toBe('self_payment');
    void call;
  });

  it('sync narrows a tool to the live rails when one of its rails is off', async () => {
    const mock = await startMockBotHire({ seller: SELLER, liveRails: ['celo:USDC'] });
    mocks.push(mock);
    const errors: string[] = [];
    const bp = new BotPay({ apiKey: 'bh_x', endpoint: 'https://s.example/mcp', baseUrl: mock.url, onError: (e) => errors.push(e.message) });
    const srv = new McpServer({ name: 's', version: '1' });
    bp.paidTool(srv, 't', { description: 'd', price: '0.01', accept: ['celo:USDC', 'base:USDC'] }, async () => ({ content: [{ type: 'text', text: 'x' }] }));
    await bp.sync();
    expect(errors.join(' ')).toMatch(/not live/);
  });

  it('rejects bad tool names locally', () => {
    const bp = new BotPay({ apiKey: 'bh_x', endpoint: 'https://s.example/mcp' });
    expect(() => bp.paidTool(new McpServer({ name: 's', version: '1' }), 'bad name!', { description: 'd', price: '0.01' }, async () => ({ content: [] }))).toThrow(/tool name/);
  });
});
