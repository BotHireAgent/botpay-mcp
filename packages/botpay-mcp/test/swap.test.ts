import { describe, it, expect, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { payAndCall } from '../src/buyer.js';
import { executeSwap, planSwap, SWAP_TOKENS, UNISWAP_V3, type SwapIO } from '../src/swap.js';

const SELLER = '0x1111111111111111111111111111111111111111';
const CELO = 42220;
const tok = (chainId: number, sym: string) => SWAP_TOKENS[chainId].find((t) => t.symbol === sym)!;
const USDC = tok(CELO, 'USDC');
const USDT = tok(CELO, 'USDT');
const CUSD = tok(CELO, 'USDm');
const ROUTER = UNISWAP_V3[CELO].router;

/** An in-memory chain: balances, allowances, a pool priced at `rate` (input per output, 1.0 = peg) and a tx log. */
function mockChain(opts: { balances: Record<string, bigint>; rate?: number; allowance?: bigint; failSwap?: boolean; noPool?: boolean }) {
  const bal = new Map(Object.entries(opts.balances).map(([k, v]) => [k.toLowerCase(), v]));
  let allowance = opts.allowance ?? 0n;
  const txs: { kind: string; args: any }[] = [];
  let n = 0;
  const hash = () => (`0x${(++n).toString(16).padStart(64, '0')}`) as `0x${string}`;
  const decOf = (a: string) => SWAP_TOKENS[CELO].find((t) => t.address.toLowerCase() === a.toLowerCase())!.decimals;
  const quoteIn = (tokenIn: string, tokenOut: string, out: bigint, fee: number) => {
    const scaled = Number(out) * 10 ** (decOf(tokenIn) - decOf(tokenOut));
    return BigInt(Math.ceil(scaled * (opts.rate ?? 1) * (1 + fee / 1e6)));
  };
  const io: SwapIO = {
    balanceOf: async (t) => bal.get(t.toLowerCase()) ?? 0n,
    allowance: async () => allowance,
    quoteExactOutput: async (i, o, out, fee) => (opts.noPool ? null : quoteIn(i, o, out, fee)),
    approve: async (t, spender, amount) => { txs.push({ kind: 'approve', args: { t, spender, amount } }); allowance = amount; return hash(); },
    swapExactOutput: async (p) => {
      txs.push({ kind: 'swap', args: p });
      if (opts.failSwap) throw new Error('execution reverted');
      const cost = quoteIn(p.tokenIn, p.tokenOut, p.amountOut, p.fee);
      if (cost > p.amountInMaximum) throw new Error('Too much requested');
      if (cost > allowance) throw new Error('STF');
      allowance -= cost;
      bal.set(p.tokenIn.toLowerCase(), (bal.get(p.tokenIn.toLowerCase()) ?? 0n) - cost);
      bal.set(p.tokenOut.toLowerCase(), (bal.get(p.tokenOut.toLowerCase()) ?? 0n) + p.amountOut);
      return hash();
    },
  };
  return { io, txs, bal, get allowance() { return allowance; } };
}

/** A paid tool that only accepts Celo USDC (0.01) and records the payment it gets. */
function usdcOnlyTool() {
  const accepts = [{ scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDC.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } }];
  const paid: any[] = [];
  const client: any = { callTool: vi.fn(async (req: any) => {
    if (!req._meta) return { isError: true, structuredContent: { x402Version: 2, error: 'payment required', resource: { url: 'mcp://tool/t' }, accepts } };
    paid.push(req._meta['x402/payment']);
    return { content: [{ type: 'text', text: 'done' }], _meta: { 'x402/payment-response': { success: true, network: 'eip155:42220', payer: '0x' } } };
  }) };
  return { client, paid, accepts };
}

describe('planSwap', () => {
  const owner = privateKeyToAccount(generatePrivateKey()).address;

  it('swaps exactly the shortfall, from 18-decimal USDm, within the peg bound', async () => {
    const chain = mockChain({ balances: { [USDC.address]: 4000n, [CUSD.address]: 10n ** 18n }, rate: 1.0005 });
    const plan = await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io });
    expect(plan).not.toBeNull();
    expect(plan!.from.symbol).toBe('USDm');
    expect(plan!.amountOut).toBe(6000n);
    // Never more than the shortfall plus 0.5% (default), in the source token's decimals.
    expect(plan!.amountInMaximum <= 6000n * 10n ** 12n * 10050n / 10000n + 1n).toBe(true);
    expect(plan!.amountInMaximum >= plan!.quotedIn).toBe(true);
    expect(plan!.fee).toBe(100);
  });

  it('prefers sources in list order and skips ones the wallet cannot cover', async () => {
    const chain = mockChain({ balances: { [USDT.address]: 5n, [CUSD.address]: 10n ** 18n } });
    const plan = await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io });
    expect(plan!.from.symbol).toBe('USDm');
    const plan2 = await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: { [USDT.address]: 20000n, [CUSD.address]: 10n ** 18n } }).io });
    expect(plan2!.from.symbol).toBe('USDT');
    const only = await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: { [USDT.address]: 20000n, [CUSD.address]: 10n ** 18n } }).io, from: ['USDm'] });
    expect(only!.from.symbol).toBe('USDm');
  });

  it('refuses a depegged or overpriced pool instead of overpaying', async () => {
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, rate: 1.02 });
    expect(await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io })).toBeNull();
    // A wider slippage cap allows it.
    expect(await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io, maxSlippageBps: 300 })).not.toBeNull();
  });

  it('returns null with no pool, an unknown chain or token, or nothing to swap', async () => {
    expect(await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: { [USDT.address]: 10n ** 9n }, noPool: true }).io })).toBeNull();
    expect(await planSwap(owner, 'eip155:1', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: {} }).io })).toBeNull();
    expect(await planSwap(owner, 'eip155:42220', '0x0000000000000000000000000000000000000001', 10000n, undefined, { io: () => mockChain({ balances: {} }).io })).toBeNull();
    expect(await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: { [USDC.address]: 10000n } }).io })).toBeNull();
  });

  it('rejects a bad slippage option', async () => {
    await expect(planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: {} }).io, maxSlippageBps: 5000 })).rejects.toThrow(/maxSlippageBps/);
  });
});

describe('executeSwap', () => {
  const owner = privateKeyToAccount(generatePrivateKey()).address;

  it('approves exactly the maximum, goes through 0 first when an old allowance exists, and resets the leftover', async () => {
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, rate: 0.999, allowance: 123n });
    const plan = (await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io }))!;
    const r = await executeSwap(plan, owner, undefined, { io: () => chain.io });
    const approvals = chain.txs.filter((t) => t.kind === 'approve').map((t) => t.args);
    expect(approvals[0].amount).toBe(0n);
    expect(approvals[1].amount).toBe(plan.amountInMaximum);
    expect(approvals.every((a) => a.spender === ROUTER)).toBe(true);
    expect(r.approveTxs).toHaveLength(2);
    expect(r.resetTx).toBeDefined();
    expect(chain.allowance).toBe(0n);
    const swap = chain.txs.find((t) => t.kind === 'swap')!.args;
    expect(swap.recipient).toBe(owner);
    expect(swap.amountOut).toBe(10000n);
    expect(Number(swap.deadline) - Date.now() / 1000).toBeLessThanOrEqual(301);
    expect(chain.bal.get(USDC.address.toLowerCase())).toBe(10000n);
  });

  it('waits for a lagging RPC to show the approval and the swapped tokens before going on', async () => {
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    const realAllowance = chain.io.allowance;
    const realBalance = chain.io.balanceOf;
    let staleAllowanceReads = 2;
    let staleBalanceReads = 0;
    const order: string[] = [];
    const io = { ...chain.io,
      allowance: async (t: any, o: any, s: any) => (staleAllowanceReads-- > 0 && order.includes('approve') ? 0n : realAllowance(t, o, s)),
      balanceOf: async (t: any, o: any) => (t === USDC.address && staleBalanceReads-- > 0 ? 0n : realBalance(t, o)),
      approve: async (t: any, s: any, a: bigint) => { order.push('approve'); return chain.io.approve(t, s, a); },
      swapExactOutput: async (p: any) => { order.push('swap'); staleBalanceReads = 2; return chain.io.swapExactOutput(p); },
    };
    const plan = (await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => io }))!;
    const r = await executeSwap(plan, owner, undefined, { io: () => io, pollMs: 1 });
    expect(r.swapTx).toMatch(/^0x/);
    expect(staleAllowanceReads).toBeLessThan(0);
    expect(staleBalanceReads).toBeLessThan(0);
  });

  it('refuses a plan that names a token or chain outside the pinned lists', async () => {
    const chain = mockChain({ balances: {} });
    const plan: any = { chainId: CELO, from: { symbol: 'EVIL', address: '0x0000000000000000000000000000000000000002', decimals: 6 }, to: USDC, fee: 100, amountOut: 1n, quotedIn: 1n, amountInMaximum: 1n, maxUsd: 0 };
    await expect(executeSwap(plan, owner, undefined, { io: () => chain.io })).rejects.toThrow(/pinned/);
    expect(chain.txs).toHaveLength(0);
  });

  it('reports what was sent when the swap fails', async () => {
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, failSwap: true });
    const plan = (await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io }))!;
    const err: any = await executeSwap(plan, owner, undefined, { io: () => chain.io }).catch((e) => e);
    expect(err.name).toBe('SwapError');
    expect(err.code).toBe('swap_failed');
    expect(err.partial.approveTxs).toHaveLength(1);
  });
});

describe('payAndCall with autoSwap', () => {
  it('dry run plans the swap without sending anything', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const chain = mockChain({ balances: { [CUSD.address]: 10n ** 18n } });
    const { client, paid } = usdcOnlyTool();
    const r = await payAndCall(client, 't', {}, { account, autoSwap: { io: () => chain.io } });
    expect(r.paid).toBe(false);
    expect(r.swap?.from.symbol).toBe('USDm');
    expect(r.swap?.amountOut).toBe(10000n);
    expect(chain.txs).toHaveLength(0);
    expect(paid).toHaveLength(0);
  });

  it('swaps, then pays the seller in the token it accepts', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const chain = mockChain({ balances: { [CUSD.address]: 10n ** 18n }, rate: 1.0001 });
    const { client, paid } = usdcOnlyTool();
    const r = await payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => chain.io } });
    expect(r.paid).toBe(true);
    expect((r.swap as any).swapTx).toMatch(/^0x/);
    expect(chain.txs.map((t) => t.kind)).toEqual(['approve', 'swap', 'approve']);
    expect(paid[0].accepted.asset).toBe(USDC.address);
    expect(paid[0].payload.authorization.value).toBe('10000');
  });

  it('pays an accepted token the wallet already holds instead of swapping', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n, [CUSD.address]: 10n ** 18n } });
    const accepts = [
      { scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDC.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } },
      { scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDT.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'Tether USD', version: '1' } },
    ];
    const paid: any[] = [];
    const client: any = { callTool: vi.fn(async (req: any) => {
      if (!req._meta) return { isError: true, structuredContent: { x402Version: 2, error: 'payment required', resource: { url: 'mcp://tool/t' }, accepts } };
      paid.push(req._meta['x402/payment']);
      return { content: [{ type: 'text', text: 'done' }] };
    }) };
    const r = await payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => chain.io } });
    expect(r.swap).toBeUndefined();
    expect(chain.txs).toHaveLength(0);
    expect(paid[0].accepted.asset).toBe(USDT.address);
  });

  it('counts the swap cost toward maxUsd and refuses when nothing can fund the call', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { client } = usdcOnlyTool();
    const pricey = mockChain({ balances: { [CUSD.address]: 10n ** 18n }, rate: 1.004 });
    await expect(payAndCall(client, 't', {}, { account, pay: true, maxUsd: 0.01, autoSwap: { io: () => pricey.io } })).rejects.toThrow(/plus the swap/);
    expect(pricey.txs).toHaveLength(0);
    const empty = mockChain({ balances: {} });
    const err: any = await payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => empty.io } }).catch((e) => e);
    expect(err.code).toBe('insufficient_funds');
  });

  it('does not pay when the swap fails, and says what was sent', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const chain = mockChain({ balances: { [CUSD.address]: 10n ** 18n }, failSwap: true });
    const { client, paid } = usdcOnlyTool();
    const err: any = await payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => chain.io } }).catch((e) => e);
    expect(err.name).toBe('BotPayError');
    expect(err.code).toBe('swap_failed');
    expect(err.swap.approveTxs).toHaveLength(1);
    expect(paid).toHaveLength(0);
  });

  it('without autoSwap nothing changes: no balance reads, first ranked option', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { client, paid } = usdcOnlyTool();
    const r = await payAndCall(client, 't', {}, { account, pay: true });
    expect(r.swap).toBeUndefined();
    expect(paid[0].accepted.asset).toBe(USDC.address);
  });
});
