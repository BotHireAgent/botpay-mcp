// ENS identity: parsing (ENSIP-31 / ERC-7930 vectors from the spec), resolution through a mocked Universal
// Resolver, and the buyer/seller checks that bind payment to the address the name publishes.
import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, decodeFunctionData, encodeErrorResult, encodeFunctionResult, namehash, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BotPay } from '../src/index.js';
import { bindAgent, payAndCall } from '../src/buyer.js';
import { coinTypeForChain, dnsEncode, encodePaymentPreference, erc7930, parsePaymentPreference, payeeMismatch, resolveAgent, DEFAULT_EVM_COIN_TYPE } from '../src/ens.js';

const SELLER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x3333333333333333333333333333333333333333';
const CELO_USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PREF = '0x0001000002a4ec14ceba9300f2b948710d2653dd7b07f33a8b32118c0001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda02913';

const resolverAbi = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function data(bytes32 node, string key) view returns (bytes)',
  'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
]);

const urAbi = parseAbi([
  'function resolve(bytes name, bytes data) view returns (bytes, address)',
  'error ResolverNotFound(bytes name)', 'error UnsupportedResolverProfile(bytes4 selector)', 'error ResolverError(bytes errorData)',
]);
/** What viem's readContract throws when the Universal Resolver reverts: the revert wrapped in an execution error. */
const urRevert = (errorName: 'ResolverNotFound' | 'UnsupportedResolverProfile' | 'ResolverError', args: any[]) => new ContractFunctionExecutionError(
  new ContractFunctionRevertedError({ abi: urAbi, functionName: 'resolve', data: encodeErrorResult({ abi: urAbi, errorName, args } as any) }),
  { abi: urAbi, functionName: 'resolve', args: [], contractAddress: '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe' },
);
const notFound = (dns: `0x${string}`) => urRevert('ResolverNotFound', [dns]);

/**
 * A fake viem client whose Universal Resolver answers from `records` (unset records answer empty, like ENS; an
 * unknown name reverts ResolverNotFound). `fail` makes matching reads throw like a dropped or rate-limited RPC.
 */
function fakeEns(name: string, records: { text?: Record<string, string>; data?: Record<string, `0x${string}`>; addr?: Record<string, string> }, fail?: (fn: string, key: string) => boolean | Error) {
  const node = namehash(name);
  const readContract = vi.fn(async ({ functionName, args }: any) => {
    if (functionName !== 'resolve') throw new Error('unexpected call');
    const [dns, calldata] = args;
    if (dns !== dnsEncode(name)) throw notFound(dns);
    const { functionName: fn, args: a } = decodeFunctionData({ abi: resolverAbi, data: calldata });
    const f = fail?.(fn, String(a![1]));
    if (f instanceof Error) throw f;
    if (f) throw new Error('HTTP request failed. Status: 429');
    if (a![0] !== node) throw new Error('wrong node');
    let result: any;
    if (fn === 'text') result = records.text?.[a![1] as string] ?? '';
    else if (fn === 'data') result = records.data?.[a![1] as string] ?? '0x';
    else result = records.addr?.[String(a![1])] ?? '0x';
    return [encodeFunctionResult({ abi: resolverAbi, functionName: fn, result } as any), '0x00000000000000000000000000000000000000aa'];
  });
  return { readContract } as any;
}

const goodRecords = {
  text: { 'agent-endpoint[mcp]': 'https://seller.example/mcp', 'agent-context': '# seller.eth', description: 'translator' },
  data: { 'payment-preference': PREF as `0x${string}` },
  addr: { [String(coinTypeForChain(42220))]: SELLER, [String(coinTypeForChain(8453))]: SELLER },
};

describe('ENS encoding', () => {
  it('parses the ENSIP-31 spec vectors and skips native-asset entries', () => {
    const v = parsePaymentPreference('0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' + '00010000010100' + '0001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda02913');
    expect(v).toEqual([
      { chainId: 1, token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
      { chainId: 8453, token: BASE_USDC },
    ]);
  });
  it('rejects truncated or non-v1 data', () => {
    expect(() => parsePaymentPreference('0x0001000002a4ec14ceba')).toThrow(/truncated/);
    expect(() => parsePaymentPreference('0x0002000001010100')).toThrow(/version/);
    expect(() => parsePaymentPreference('0xzz')).toThrow(/hex/);
  });
  it('coin types follow ENSIP-11', () => {
    expect(coinTypeForChain(1)).toBe(60n);
    expect(coinTypeForChain(8453)).toBe(2147492101n);
    expect(coinTypeForChain(42220)).toBe(0x80000000n + 42220n);
    expect(() => coinTypeForChain(0)).toThrow();
  });
  it('encodes ERC-7930 / ENSIP-31 like the spec and round-trips', () => {
    expect(erc7930(8453, BASE_USDC)).toBe('0x0001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda02913');
    const prefs = [{ chainId: 42220, token: CELO_USDC }, { chainId: 8453, token: BASE_USDC }] as const;
    expect(encodePaymentPreference([...prefs])).toBe(PREF);
    expect(parsePaymentPreference(encodePaymentPreference([...prefs]))).toEqual(prefs);
  });
  it('dns-encodes names', () => {
    expect(dnsEncode('botpay-demo.eth')).toBe('0x0b626f747061792d64656d6f0365746800');
  });
});

describe('resolveAgent', () => {
  it('reads endpoint, context, preference and per-chain payees', async () => {
    const a = await resolveAgent('Seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    expect(a.name).toBe('seller.eth');
    expect(a.mcp).toBe('https://seller.example/mcp');
    expect(a.context).toBe('# seller.eth');
    expect(a.paymentPreference.map((p) => p.chainId)).toEqual([42220, 8453]);
    expect(a.payeeFor(42220)).toBe(SELLER);
    expect(a.payeeFor(42161)).toBeNull();
  });
  it('falls back to the default EVM address, and ignores a non-https endpoint', async () => {
    const a = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', { text: { 'agent-endpoint[mcp]': 'http://seller.example/mcp' }, addr: { [String(DEFAULT_EVM_COIN_TYPE)]: OTHER } }) });
    expect(a.mcp).toBeNull();
    expect(a.payeeFor(42161)).toBe(OTHER);
    expect(a.paymentPreference).toEqual([]);
  });
  it('treats an unresolvable name as having no records', async () => {
    const a = await resolveAgent('nobody.eth', { client: fakeEns('seller.eth', goodRecords) });
    expect(a.mcp).toBeNull();
    expect(a.payeeFor(42220)).toBeNull();
  });
});

describe('resolveAgent fails closed', () => {
  it('throws when a read fails instead of treating it as unset', async () => {
    await expect(resolveAgent('seller.eth', { client: fakeEns('seller.eth', goodRecords, (fn, key) => fn === 'data' && key === 'payment-preference') })).rejects.toThrow(/ENS lookup/);
    const baseCt = String(coinTypeForChain(8453));
    await expect(resolveAgent('seller.eth', { client: fakeEns('seller.eth', goodRecords, (fn, key) => fn === 'addr' && key === baseCt) })).rejects.toThrow(/ENS lookup/);
  });
  it('a resolver without data() support means no preference; a resolver error fails the lookup', async () => {
    const noData = fakeEns('seller.eth', goodRecords, (fn) => fn === 'data' && urRevert('UnsupportedResolverProfile', ['0x2a01b7c6']));
    const a = await resolveAgent('seller.eth', { client: noData });
    expect(a.hasPaymentPreference).toBe(false);
    expect(a.mcp).toBe('https://seller.example/mcp');
    const broken = fakeEns('seller.eth', goodRecords, (fn) => fn === 'data' && urRevert('ResolverError', ['0x']));
    await expect(resolveAgent('seller.eth', { client: broken })).rejects.toThrow(/ENS lookup/);
    const brokenDesc = fakeEns('seller.eth', goodRecords, (fn, key) => fn === 'text' && key === 'description' && urRevert('ResolverError', ['0x']));
    expect((await resolveAgent('seller.eth', { client: brokenDesc })).description).toBeNull();
  });
  it('recognises the revert from another viem copy (matched by error name)', async () => {
    const foreign = Object.assign(new Error('reverted'), { name: 'ContractFunctionExecutionError', cause: { name: 'ContractFunctionRevertedError', data: { errorName: 'ResolverNotFound' } } });
    const client = { readContract: vi.fn(async () => { throw foreign; }) } as any;
    expect((await resolveAgent('seller.eth', { client })).mcp).toBeNull();
  });
  it('a chain id too large for a coin type is skipped, not fatal', async () => {
    const big = encodePaymentPreference([{ chainId: 11297108109, token: CELO_USDC }, { chainId: 42220, token: CELO_USDC }]);
    const a = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', { ...goodRecords, data: { 'payment-preference': big } }) });
    expect(a.payeeFor(11297108109)).toBeNull();
    expect(a.payeeFor(42220)).toBe(SELLER);
  });
  it('a malformed chain record does not fall back to the default address', async () => {
    const a = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', { addr: { [String(coinTypeForChain(8453))]: '0x' + '22'.repeat(32), [String(DEFAULT_EVM_COIN_TYPE)]: OTHER } }) });
    expect(a.payeeFor(8453)).toBeNull();
    expect(a.payeeFor(42220)).toBe(OTHER); // empty chain record: ENSIP-19 default applies
    expect(a.payeeFor(10)).toBeNull(); // chain never looked up
  });
  it('a preference record with no EVM tokens refuses every EVM token', async () => {
    const a = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', { data: { 'payment-preference': '0x00010000010100' }, addr: goodRecords.addr }) });
    expect(a.hasPaymentPreference).toBe(true);
    expect(payeeMismatch(a, { network: 'eip155:42220', asset: CELO_USDC, payTo: SELLER })).toMatch(/does not list/);
  });
});

describe('payeeMismatch', () => {
  it('accepts the published payee and token, rejects others', async () => {
    const a = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    expect(payeeMismatch(a, { network: 'eip155:42220', asset: CELO_USDC, payTo: SELLER })).toBeNull();
    expect(payeeMismatch(a, { network: 'eip155:42220', asset: CELO_USDC, payTo: OTHER })).toMatch(/says/);
    expect(payeeMismatch(a, { network: 'eip155:42220', asset: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', payTo: SELLER })).toMatch(/does not list/);
    expect(payeeMismatch(a, { network: 'eip155:42161', asset: CELO_USDC, payTo: SELLER })).toMatch(/no address/);
    expect(payeeMismatch(a, { network: 'solana:x', payTo: SELLER })).toMatch(/unsupported/);
  });
});

/** A fake MCP client whose tool always answers "payment required" with the given options. */
function quotingClient(accepts: any[]) {
  return {
    callTool: vi.fn(async () => ({
      isError: true,
      structuredContent: { x402Version: 2, error: 'payment required', resource: { url: 'mcp://tool/t' }, accepts },
      content: [{ type: 'text', text: 'payment required' }],
    })),
  } as any;
}
const opt = (network: string, asset: string, payTo: string, name: string, version: string) =>
  ({ scheme: 'exact', network, amount: '10000', asset, payTo, maxTimeoutSeconds: 600, extra: { name, version } });

describe('buyer with an ENS-resolved agent', () => {
  it('skips options that pay someone else and follows the name preference', async () => {
    const agent = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    const client = quotingClient([
      opt('eip155:8453', BASE_USDC, OTHER, 'USD Coin', '2'), // not the published payee
      opt('eip155:8453', BASE_USDC, SELLER, 'USD Coin', '2'),
      opt('eip155:42220', CELO_USDC, SELLER, 'USDC', '2'), // preferred by the name
    ]);
    const r = await payAndCall(client, 't', {}, { agent });
    expect(r.quote?.rail).toBe('celo:USDC');
    expect(r.quote?.payTo).toBe(SELLER);
  });
  it('refuses to sign when no option pays the published address', async () => {
    const agent = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    const client = quotingClient([opt('eip155:42220', CELO_USDC, OTHER, 'USDC', '2')]);
    const account = privateKeyToAccount(generatePrivateKey());
    await expect(payAndCall(client, 't', {}, { agent, pay: true, account })).rejects.toMatchObject({ code: 'payee_mismatch' });
    expect(client.callTool).toHaveBeenCalledTimes(1); // never sent a payment
  });
  it('refuses a pre-signed payment to a different payee', async () => {
    const agent = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    const account = privateKeyToAccount(generatePrivateKey());
    const accepted = opt('eip155:42220', CELO_USDC, OTHER, 'USDC', '2') as any;
    const payment: any = { x402Version: 2, resource: { url: 'mcp://tool/t' }, accepted, payload: { signature: '0x', authorization: { from: account.address, to: OTHER, value: '10000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + '11'.repeat(32) } } };
    const client = quotingClient([]);
    await expect(payAndCall(client, 't', {}, { agent, payment })).rejects.toMatchObject({ code: 'payee_mismatch' });
    expect(client.callTool).not.toHaveBeenCalled();
  });
});

describe('client bound by connectByName', () => {
  it('payAndCall checks the payee even when the caller forgets `agent`', async () => {
    const agent = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    const unbound = quotingClient([opt('eip155:42220', CELO_USDC, OTHER, 'USDC', '2')]);
    expect((await payAndCall(unbound, 't', {})).quote?.payTo).toBe(OTHER); // no name, no check
    const bound = quotingClient([opt('eip155:42220', CELO_USDC, OTHER, 'USDC', '2')]);
    bindAgent(bound, agent);
    await expect(payAndCall(bound, 't', {})).rejects.toMatchObject({ code: 'payee_mismatch' });
    const other = await resolveAgent('other.eth', { client: fakeEns('other.eth', goodRecords) });
    await expect(payAndCall(bound, 't', {}, { agent: other })).rejects.toThrow(/connected to/);
    expect(() => bindAgent(bound, other)).toThrow(/already bound/);
    // A proxy or prototype copy of a bound client is still checked.
    await expect(payAndCall(new Proxy(bound, {}), 't', {})).rejects.toMatchObject({ code: 'payee_mismatch' });
    await expect(payAndCall(Object.create(bound), 't', {})).rejects.toMatchObject({ code: 'payee_mismatch' });
  });
  it('the chain-specific address wins over the default, and payTo case does not matter', async () => {
    const a = await resolveAgent('seller.eth', { client: fakeEns('seller.eth', { addr: { [String(coinTypeForChain(42220))]: SELLER, [String(DEFAULT_EVM_COIN_TYPE)]: OTHER } }) });
    expect(a.payeeFor(42220)).toBe(SELLER);
    expect(payeeMismatch(a, { network: 'eip155:42220', asset: CELO_USDC, payTo: SELLER.toUpperCase().replace('0X', '0x') })).toBeNull();
  });
});

describe('seller verifyEns', () => {
  async function seller(payTo: string) {
    const accepts = [
      { scheme: 'exact', network: 'eip155:42220', asset: CELO_USDC, payTo, maxAmountRequired: '10000', maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' }, rail: 'celo:USDC' },
    ];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, accepts, pay_to: payTo }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const server = new McpServer({ name: 's', version: '1' });
    const botpay = new BotPay({ apiKey: 'bh_test', endpoint: 'https://seller.example/mcp', fetch: fetchMock as any });
    botpay.paidTool(server, 'translate', { description: 'Translate', inputSchema: { text: z.string() }, price: '0.01', accept: ['celo:USDC'] }, async () => ({ content: [] }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await new Client({ name: 'c', version: '1' }).connect(b);
    return botpay;
  }
  it('ignores a trailing slash on the endpoint', async () => {
    const recs = { ...goodRecords, text: { ...goodRecords.text, 'agent-endpoint[mcp]': 'https://seller.example/mcp/' } };
    expect((await (await seller(SELLER)).verifyEns('seller.eth', { client: fakeEns('seller.eth', recs) })).ok).toBe(true);
  });
  it('reports that nothing was checked when no paid tool is registered', async () => {
    const botpay = new BotPay({ apiKey: 'bh_test', endpoint: 'https://seller.example/mcp', fetch: vi.fn() as any });
    const r = await botpay.verifyEns('seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/no paid tools/);
  });
  it('passes when the name and the server agree', async () => {
    const r = await (await seller(SELLER)).verifyEns('seller.eth', { client: fakeEns('seller.eth', goodRecords) });
    expect(r).toEqual({ ok: true, name: 'seller.eth', problems: [] });
  });
  it('reports a wrong endpoint and a wrong payee', async () => {
    const recs = { ...goodRecords, text: { ...goodRecords.text, 'agent-endpoint[mcp]': 'https://elsewhere.example/mcp' } };
    const r = await (await seller(OTHER)).verifyEns('seller.eth', { client: fakeEns('seller.eth', recs) });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/elsewhere\.example/);
    expect(r.problems.join('\n')).toMatch(/translate: server pays/);
  });
});
