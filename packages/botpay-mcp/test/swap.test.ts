import { describe, it, expect, vi } from 'vitest';
import { custom, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, keccak256, parseAbi, parseTransaction } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { payAndCall } from '../src/buyer.js';
import { executeSwap, planSwap, viemSwapIO, SwapError, SWAP_TOKENS, UNISWAP_V3, SWAP_DEADLINE_SECONDS, type SwapIO, type SwapPlan } from '../src/swap.js';

const SELLER = '0x1111111111111111111111111111111111111111';
const CELO = 42220;
const tok = (chainId: number, sym: string) => SWAP_TOKENS[chainId].find((t) => t.symbol === sym)!;
const USDC = tok(CELO, 'USDC');
const USDT = tok(CELO, 'USDT');
const CUSD = tok(CELO, 'USDm');
const ROUTER = UNISWAP_V3[CELO].router;
const newOwner = () => privateKeyToAccount(generatePrivateKey()).address;

/**
 * An in-memory chain: balances, allowances, a pool priced at `rate` (input per output, 1.0 = peg) and a tx log.
 * `waitFail` makes the receipt wait for one kind of transaction time out or revert (the state change then doesn't happen).
 */
function mockChain(opts: { balances: Record<string, bigint>; rate?: number; allowance?: bigint; failSwap?: boolean; noPool?: boolean;
  waitFail?: { swap?: 'timeout' | 'revert'; approve?: 'timeout' | 'revert' }; gasPerTx?: bigint; actualGas?: bigint; quoteError?: boolean }) {
  const bal = new Map(Object.entries(opts.balances).map(([k, v]) => [k.toLowerCase(), v]));
  let allowance = opts.allowance ?? 0n;
  let rate = opts.rate ?? 1;
  const txs: { kind: string; args: any; hash: `0x${string}`; budget?: bigint }[] = [];
  const kindOf = new Map<string, string>();
  let n = 0;
  const hash = () => (`0x${(++n).toString(16).padStart(64, '0')}`) as `0x${string}`;
  const decOf = (a: string) => SWAP_TOKENS[CELO].find((t) => t.address.toLowerCase() === a.toLowerCase())!.decimals;
  const quoteIn = (tokenIn: string, tokenOut: string, out: bigint, fee: number) => {
    const scaled = Number(out) * 10 ** (decOf(tokenIn) - decOf(tokenOut));
    return BigInt(Math.ceil(scaled * rate * (1 + fee / 1e6)));
  };
  const gas = opts.gasPerTx ?? 1000n;
  const io: SwapIO = {
    balanceOf: async (t) => bal.get(t.toLowerCase()) ?? 0n,
    allowance: async () => allowance,
    quoteExactOutput: async (i, o, out, fee) => {
      if (opts.quoteError) throw new Error('HTTP request failed: 429');
      return opts.noPool ? null : quoteIn(i, o, out, fee);
    },
    sendApprove: async (t, spender, amount, budget) => {
      const h = hash();
      txs.push({ kind: 'approve', args: { t, spender, amount }, hash: h, budget });
      kindOf.set(h, 'approve');
      if (!opts.waitFail?.approve) allowance = amount;
      return { hash: h, maxCostWei: gas };
    },
    sendSwap: async (p, budget) => {
      const h = hash();
      if (opts.failSwap) throw new Error('execution reverted');
      const cost = quoteIn(p.tokenIn, p.tokenOut, p.amountOut, p.fee);
      if (cost > p.amountInMaximum) throw new Error('execution reverted: Too much requested');
      if (cost > allowance) throw new Error('execution reverted: STF');
      txs.push({ kind: 'swap', args: p, hash: h, budget });
      kindOf.set(h, 'swap');
      if (!opts.waitFail?.swap) {
        allowance -= cost;
        bal.set(p.tokenIn.toLowerCase(), (bal.get(p.tokenIn.toLowerCase()) ?? 0n) - cost);
        bal.set(p.tokenOut.toLowerCase(), (bal.get(p.tokenOut.toLowerCase()) ?? 0n) + p.amountOut);
      }
      return { hash: h, maxCostWei: gas };
    },
    waitFor: async (h) => {
      const k = kindOf.get(h) as 'swap' | 'approve';
      const f = opts.waitFail?.[k];
      if (f === 'timeout') throw new SwapError(`no receipt for ${h}`, 'tx_timeout');
      if (f === 'revert') throw new SwapError(`transaction ${h} reverted`, 'tx_reverted');
      return opts.actualGas;
    },
  };
  return { io, txs, bal, setRate: (r: number) => { rate = r; }, get allowance() { return allowance; } };
}

/** A paid tool that accepts the given options (default: Celo USDC 0.01); a payment moves USDC out of `chain` when given. */
function paidTool(chain?: ReturnType<typeof mockChain>, accepts?: any[]) {
  accepts ??= [{ scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDC.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } }];
  const paid: any[] = [];
  const client: any = { callTool: vi.fn(async (req: any) => {
    if (!req._meta) return { isError: true, structuredContent: { x402Version: 2, error: 'payment required', resource: { url: 'mcp://tool/t' }, accepts } };
    const p = req._meta['x402/payment'];
    paid.push(p);
    if (chain) {
      const a = p.accepted.asset.toLowerCase();
      chain.bal.set(a, (chain.bal.get(a) ?? 0n) - BigInt(p.accepted.amount));
    }
    return { content: [{ type: 'text', text: 'done' }], _meta: { 'x402/payment-response': { success: true, network: p.accepted.network, payer: '0x' } } };
  }) };
  return { client, paid, accepts };
}

describe('planSwap', () => {
  const owner = newOwner();

  it('swaps exactly the shortfall, from 18-decimal USDm, within the peg bound', async () => {
    const chain = mockChain({ balances: { [USDC.address]: 4000n, [CUSD.address]: 10n ** 18n }, rate: 1.0005 });
    const plan = await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io });
    expect(plan).not.toBeNull();
    expect(plan!.from.symbol).toBe('USDm');
    expect(plan!.amountOut).toBe(6000n);
    expect(plan!.target).toBe(10000n);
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

  it('rejects a bad slippage option, including 0 (pool fees alone exceed it)', async () => {
    await expect(planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: {} }).io, maxSlippageBps: 5000 })).rejects.toThrow(/maxSlippageBps/);
    await expect(planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => mockChain({ balances: {} }).io, maxSlippageBps: 0 })).rejects.toThrow(/from 1 to/);
  });

  it('lets an RPC failure through instead of treating it as "no pool"', async () => {
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, quoteError: true });
    await expect(planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io })).rejects.toThrow(/429/);
  });
});

describe('executeSwap', () => {
  const plannedOn = async (chain: ReturnType<typeof mockChain>, owner: `0x${string}`) =>
    (await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => chain.io }))!;

  it('approves exactly the maximum, goes through 0 first when an old allowance exists, and resets the leftover', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, rate: 0.999, allowance: 123n });
    const plan = await plannedOn(chain, owner);
    const r = await executeSwap(plan, owner, undefined, { io: () => chain.io });
    const approvals = chain.txs.filter((t) => t.kind === 'approve').map((t) => t.args);
    expect(approvals[0].amount).toBe(0n);
    expect(approvals[1].amount).toBe(plan.amountInMaximum);
    expect(approvals.every((a) => a.spender === ROUTER)).toBe(true);
    expect(r.approveTxs).toHaveLength(2);
    expect(r.resetTx).toBeDefined();
    expect(r.sentTxs).toEqual(chain.txs.map((t) => t.hash));
    expect(chain.allowance).toBe(0n);
    const swap = chain.txs.find((t) => t.kind === 'swap')!.args;
    expect(swap.recipient).toBe(owner);
    expect(swap.amountOut).toBe(10000n);
    expect(Number(swap.deadline) - Date.now() / 1000).toBeLessThanOrEqual(SWAP_DEADLINE_SECONDS + 1);
    expect(chain.bal.get(USDC.address.toLowerCase())).toBe(10000n);
  });

  it('reuses an allowance of exactly the maximum and still resets it afterwards', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, rate: 0.999 });
    const plan = await plannedOn(chain, owner);
    const pre = mockChain({ balances: { [USDT.address]: 10n ** 9n }, rate: 0.999, allowance: plan.amountInMaximum });
    const r = await executeSwap(plan, owner, undefined, { io: () => pre.io });
    expect(r.approveTxs).toHaveLength(0);
    expect(pre.txs.map((t) => t.kind)).toEqual(['swap', 'approve']);
    expect(pre.allowance).toBe(0n);
  });

  it('waits for a lagging RPC to show the approval and the swapped tokens before going on', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    let staleAllowanceReads = 0;
    let staleBalanceReads = 0;
    const io: SwapIO = { ...chain.io,
      allowance: async (t, o, s) => (staleAllowanceReads-- > 0 ? 0n : chain.io.allowance(t, o, s)),
      balanceOf: async (t, o) => (t === USDC.address && staleBalanceReads-- > 0 ? 0n : chain.io.balanceOf(t, o)),
      sendApprove: async (t, s, a, b) => { const r = await chain.io.sendApprove(t, s, a, b); if (a > 0n) staleAllowanceReads = 2; return r; },
      sendSwap: async (p, b) => { const r = await chain.io.sendSwap(p, b); staleBalanceReads = 2; return r; },
    };
    const plan = (await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => io }))!;
    const r = await executeSwap(plan, owner, undefined, { io: () => io, pollMs: 1 });
    expect(r.swapTx).toMatch(/^0x/);
    expect(staleAllowanceReads).toBeLessThan(0);
    expect(staleBalanceReads).toBeLessThan(0);
  });

  it('retries the swap simulation while a lagging RPC node still sees no allowance (STF), sending it once', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    let staleSims = 2;
    const io: SwapIO = { ...chain.io, sendSwap: async (p, b) => {
      if (staleSims-- > 0) throw new SwapError('swap would revert: execution reverted: STF', 'tx_would_revert');
      return chain.io.sendSwap(p, b);
    } };
    const plan = (await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => io }))!;
    const r = await executeSwap(plan, owner, undefined, { io: () => io, pollMs: 1 });
    expect(r.swapTx).toMatch(/^0x/);
    expect(chain.txs.map((t) => t.kind)).toEqual(['approve', 'swap', 'approve']);
    // A swap that keeps failing with STF gives up after the lag timeout and resets the allowance.
    const owner2 = newOwner();
    const stuck = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    const io2: SwapIO = { ...stuck.io, sendSwap: async () => { throw new SwapError('swap would revert: execution reverted: STF', 'tx_would_revert'); } };
    const plan2 = (await planSwap(owner2, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => io2 }))!;
    const err: any = await executeSwap(plan2, owner2, undefined, { io: () => io2, pollMs: 1, lagTimeoutMs: 20 }).catch((e) => e);
    expect(err.code).toBe('tx_would_revert');
    expect(stuck.txs.map((t) => t.kind)).toEqual(['approve', 'approve']);
    expect(stuck.allowance).toBe(0n);
  });

  it('gives up with rpc_lag when the RPC never shows the swap, keeping every hash and resetting the allowance', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    const io: SwapIO = { ...chain.io, balanceOf: async (t, o) => (t === USDC.address ? 0n : chain.io.balanceOf(t, o)) };
    const plan = (await planSwap(owner, 'eip155:42220', USDC.address, 10000n, undefined, { io: () => io }))!;
    const err: any = await executeSwap(plan, owner, undefined, { io: () => io, pollMs: 1, lagTimeoutMs: 20 }).catch((e) => e);
    expect(err.code).toBe('rpc_lag');
    expect(err.partial.swapTx).toMatch(/^0x/);
    expect(err.partial.approveTxs).toHaveLength(1);
    expect(chain.txs.map((t) => t.kind)).toEqual(['approve', 'swap', 'approve']);
    expect(err.partial.resetTx).toBe(chain.txs[2].hash);
    expect(err.partial.sentTxs).toEqual(chain.txs.map((t) => t.hash));
  });

  it('keeps the swap hash when its receipt times out, resets the allowance, and blocks a second swap until the deadline passes', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, waitFail: { swap: 'timeout' } });
    const plan = await plannedOn(chain, owner);
    const err: any = await executeSwap(plan, owner, undefined, { io: () => chain.io }).catch((e) => e);
    expect(err.code).toBe('tx_timeout');
    expect(err.partial.swapTx).toBe(chain.txs.find((t) => t.kind === 'swap')!.hash);
    expect(chain.txs.map((t) => t.kind)).toEqual(['approve', 'swap', 'approve']);
    expect(chain.allowance).toBe(0n);
    const again: any = await executeSwap(plan, owner, undefined, { io: () => chain.io }).catch((e) => e);
    expect(again.code).toBe('swap_pending');
    expect(again.partial.sentTxs).toEqual([err.partial.swapTx]);
    expect(chain.txs.filter((t) => t.kind === 'swap')).toHaveLength(1);
  });

  it('keeps the swap hash when the swap reverts on chain, and resets the allowance', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, waitFail: { swap: 'revert' } });
    const plan = await plannedOn(chain, owner);
    const err: any = await executeSwap(plan, owner, undefined, { io: () => chain.io }).catch((e) => e);
    expect(err.code).toBe('tx_reverted');
    expect(err.partial.swapTx).toMatch(/^0x/);
    expect(chain.allowance).toBe(0n);
    expect(err.partial.resetTx).toBeDefined();
  });

  it('refuses at execution when the price moved past the cap, and resets the allowance', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    const plan = await plannedOn(chain, owner);
    chain.setRate(1.02);
    const err: any = await executeSwap(plan, owner, undefined, { io: () => chain.io }).catch((e) => e);
    expect(err.name).toBe('SwapError');
    expect(err.message).toMatch(/Too much requested/);
    expect(err.partial.swapTx).toBeUndefined();
    expect(chain.allowance).toBe(0n);
    expect(chain.bal.get(USDC.address.toLowerCase()) ?? 0n).toBe(0n);
  });

  it('refuses a plan that names a token or chain outside the pinned lists, or breaks the peg bound', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    const evil: any = { chainId: CELO, from: { symbol: 'EVIL', address: '0x0000000000000000000000000000000000000002', decimals: 6 }, to: USDC, fee: 100, amountOut: 1n, target: 1n, quotedIn: 1n, amountInMaximum: 1n, maxUsd: 0, slippageBps: 50 };
    await expect(executeSwap(evil, owner, undefined, { io: () => chain.io })).rejects.toThrow(/pinned/);
    const good = await plannedOn(chain, owner);
    const tampered: SwapPlan[] = [
      { ...good, amountInMaximum: good.amountInMaximum * 2n },
      { ...good, from: USDC },
      { ...good, fee: 1234 },
      { ...good, from: { ...good.from, decimals: 18 } as any, amountInMaximum: 10n ** 16n },
    ];
    for (const p of tampered) await expect(executeSwap(p, owner, undefined, { io: () => chain.io })).rejects.toThrow(/refusing/);
    expect(chain.txs).toHaveLength(0);
  });

  it('reports what was sent when the swap fails to send', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, failSwap: true });
    const plan = await plannedOn(chain, owner);
    const err: any = await executeSwap(plan, owner, undefined, { io: () => chain.io }).catch((e) => e);
    expect(err.name).toBe('SwapError');
    expect(err.code).toBe('swap_failed');
    expect(err.partial.approveTxs).toHaveLength(1);
    expect(err.partial.resetTx).toBeDefined();
    expect(chain.allowance).toBe(0n);
  });

  it('passes what is left of the gas budget to each transaction, counting real cost once confirmed', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n }, gasPerTx: 10n ** 14n });
    const plan = await plannedOn(chain, owner);
    await executeSwap(plan, owner, undefined, { io: () => chain.io, maxGasNative: 0.001 });
    expect(chain.txs.map((t) => t.budget)).toEqual([10n ** 15n, 9n * 10n ** 14n, 8n * 10n ** 14n]);
    // Same, but each confirmed transaction really cost a tenth of its worst case.
    const owner2 = newOwner();
    const cheap = mockChain({ balances: { [USDT.address]: 10n ** 9n }, gasPerTx: 10n ** 14n, actualGas: 10n ** 13n });
    await executeSwap(await plannedOn(cheap, owner2), owner2, undefined, { io: () => cheap.io, maxGasNative: 0.001 });
    expect(cheap.txs.map((t) => t.budget)).toEqual([10n ** 15n, 99n * 10n ** 13n, 98n * 10n ** 13n]);
  });

  it('caps swaps per wallet per hour', async () => {
    const owner = newOwner();
    const chain = mockChain({ balances: { [USDT.address]: 10n ** 9n } });
    await executeSwap(await plannedOn(chain, owner), owner, undefined, { io: () => chain.io, maxSwapsPerHour: 1 });
    chain.bal.set(USDC.address.toLowerCase(), 0n);
    const err: any = await executeSwap(await plannedOn(chain, owner), owner, undefined, { io: () => chain.io, maxSwapsPerHour: 1 }).catch((e) => e);
    expect(err.code).toBe('swap_rate_limited');
  });
});

describe('viemSwapIO (real encoding, fake RPC)', () => {
  it('sends approve and multicall(deadline, [exactOutputSingle]) to the pinned contracts, and quotes through QuoterV2', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const dep = UNISWAP_V3[8453];
    const USDC_B = tok(8453, 'USDC');
    const USDT_B = tok(8453, 'USDT');
    const calls: any[] = [];
    const raws: `0x${string}`[] = [];
    const receipt = (h: string) => ({ transactionHash: h, blockHash: `0x${'ab'.repeat(32)}`, blockNumber: '0x10', transactionIndex: '0x0', from: account.address, to: dep.router,
      status: '0x1', gasUsed: '0x5208', cumulativeGasUsed: '0x5208', effectiveGasPrice: '0x1', logs: [], logsBloom: `0x${'00'.repeat(256)}`, type: '0x2', contractAddress: null });
    const transport = custom({ async request({ method, params }: any) {
      switch (method) {
        case 'eth_chainId': return '0x2105';
        case 'eth_blockNumber': return '0x10';
        case 'eth_getBlockByNumber': return { number: '0x10', hash: `0x${'ab'.repeat(32)}`, baseFeePerGas: '0x3b9aca00', timestamp: '0x1', transactions: [], gasLimit: '0x1c9c380', gasUsed: '0x0' };
        case 'eth_maxPriorityFeePerGas': case 'eth_gasPrice': return '0x3b9aca00';
        case 'eth_estimateGas': return '0x186a0';
        case 'eth_getTransactionCount': return '0x0';
        case 'eth_call': {
          const tx = params[0];
          calls.push(tx);
          const sel = tx.data.slice(0, 10);
          if (tx.to.toLowerCase() === dep.quoter.toLowerCase()) return encodeAbiParameters([{ type: 'uint256' }, { type: 'uint160' }, { type: 'uint32' }, { type: 'uint256' }], [10_020n, 0n, 1, 90_000n]);
          if (sel === '0x095ea7b3') return encodeAbiParameters([{ type: 'bool' }], [true]);
          if (sel === '0x5ae401dc') return encodeAbiParameters([{ type: 'bytes[]' }], [[encodeAbiParameters([{ type: 'uint256' }], [10_020n])]]);
          return encodeAbiParameters([{ type: 'uint256' }], [0n]);
        }
        case 'eth_sendRawTransaction': raws.push(params[0]); return keccak256(params[0]);
        case 'eth_getTransactionReceipt': return receipt(params[0]);
        case 'eth_getTransactionByHash': return null;
        default: throw new Error(`unexpected ${method}`);
      }
    } });
    const io = viemSwapIO(account, 8453, { transport });

    const q = await io.quoteExactOutput(USDT_B.address, USDC_B.address, 10_000n, 100);
    expect(q).toBe(10_020n);
    const quoteCall = calls.find((c) => c.to.toLowerCase() === dep.quoter.toLowerCase());
    expect(quoteCall.data.slice(0, 10)).toBe('0xbd21704a');
    const [qp] = decodeAbiParameters([{ type: 'tuple', components: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint24' }, { type: 'uint160' }] }], `0x${quoteCall.data.slice(10)}`) as any;
    expect([qp[0], qp[1], qp[2], qp[3]]).toEqual([USDT_B.address, USDC_B.address, 10_000n, 100]);

    const a = await io.sendApprove(USDT_B.address, dep.router, 10_070n);
    await io.waitFor(a.hash, 1000);
    const deadline = 1_900_000_000n;
    const s = await io.sendSwap({ tokenIn: USDT_B.address, tokenOut: USDC_B.address, fee: 100, recipient: account.address, amountOut: 10_000n, amountInMaximum: 10_070n, deadline });
    expect(raws).toHaveLength(2);

    const approveTx = parseTransaction(raws[0]);
    expect(approveTx.to?.toLowerCase()).toBe(USDT_B.address.toLowerCase());
    expect(approveTx.chainId).toBe(8453);
    const ap = decodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), data: approveTx.data! });
    expect(ap.args).toEqual([dep.router, 10_070n]);
    expect(approveTx.gas).toBe(120_000n); // estimate plus 20% headroom, fixed in the transaction
    expect(a.maxCostWei).toBe(approveTx.gas! * approveTx.maxFeePerGas!);

    const swapTx = parseTransaction(raws[1]);
    expect(swapTx.to?.toLowerCase()).toBe(dep.router.toLowerCase());
    expect(swapTx.data!.slice(0, 10)).toBe('0x5ae401dc');
    const mc = decodeFunctionData({ abi: parseAbi(['function multicall(uint256 deadline, bytes[] data)']), data: swapTx.data! });
    expect(mc.args[0]).toBe(deadline);
    const inner = (mc.args[1] as `0x${string}`[])[0];
    expect(inner.slice(0, 10)).toBe('0x5023b4df');
    const eo = decodeFunctionData({ abi: parseAbi(['function exactOutputSingle((address,address,uint24,address,uint256,uint256,uint160))']), data: inner });
    expect(eo.args[0]).toEqual([USDT_B.address, USDC_B.address, 100, account.address, 10_000n, 10_070n, 0n]);
    expect(s.hash).toBe(keccak256(raws[1]));
  });

  it('refuses to send when the gas would exceed the budget', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const sent: string[] = [];
    const transport = custom({ async request({ method }: any) {
      switch (method) {
        case 'eth_chainId': return '0x2105';
        case 'eth_getBlockByNumber': return { number: '0x10', hash: `0x${'ab'.repeat(32)}`, baseFeePerGas: '0xe8d4a51000', timestamp: '0x1', transactions: [] };
        case 'eth_maxPriorityFeePerGas': case 'eth_gasPrice': return '0xe8d4a51000'; // 1000 gwei: a dishonest RPC
        case 'eth_estimateGas': return '0x186a0';
        case 'eth_call': return encodeAbiParameters([{ type: 'bool' }], [true]);
        case 'eth_sendRawTransaction': sent.push(method); return `0x${'11'.repeat(32)}`;
        default: return '0x0';
      }
    } });
    const io = viemSwapIO(account, 8453, { transport });
    const err: any = await io.sendApprove(tok(8453, 'USDT').address, UNISWAP_V3[8453].router, 1n, 10n ** 15n).catch((e) => e);
    expect(err.code).toBe('gas_cap');
    expect(sent).toHaveLength(0);
  });
});

describe('payAndCall with autoSwap', () => {
  it('dry run plans the swap without sending anything', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const chain = mockChain({ balances: { [CUSD.address]: 10n ** 18n } });
    const { client, paid } = paidTool();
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
    const { client, paid } = paidTool();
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
    const { client, paid } = paidTool(undefined, [
      { scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDC.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } },
      { scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDT.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'Tether USD', version: '1' } },
    ]);
    const r = await payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => chain.io } });
    expect(r.swap).toBeUndefined();
    expect(chain.txs).toHaveLength(0);
    expect(paid[0].accepted.asset).toBe(USDT.address);
  });

  it('counts the swap cost toward maxUsd and refuses when nothing can fund the call', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { client } = paidTool();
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
    const { client, paid } = paidTool();
    const err: any = await payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => chain.io } }).catch((e) => e);
    expect(err.name).toBe('BotPayError');
    expect(err.code).toBe('swap_failed');
    expect(err.swap.approveTxs).toHaveLength(1);
    expect(err.swap.resetTx).toBeDefined();
    expect(paid).toHaveLength(0);
  });

  it('needs an account, even for a dry run', async () => {
    const { client } = paidTool();
    const err: any = await payAndCall(client, 't', {}, { autoSwap: true }).catch((e) => e);
    expect(err.code).toBe('no_account');
  });

  it('skips a malformed option and picks one within maxUsd even when the first-ranked one is above it', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const chain = mockChain({ balances: { [CUSD.address]: 10n ** 18n } });
    const { client, paid } = paidTool(undefined, [
      { scheme: 'exact', network: 'eip155:42220', amount: 'abc', asset: USDC.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } },
      { scheme: 'exact', network: 'eip155:42220', amount: '5000000', asset: USDC.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } },
      { scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDT.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'Tether USD', version: '1' } },
    ]);
    const r = await payAndCall(client, 't', {}, { account, pay: true, maxUsd: 1, autoSwap: { io: () => chain.io } });
    expect(r.paid).toBe(true);
    expect(paid[0].accepted.asset).toBe(USDT.address);
    expect(paid[0].payload.authorization.value).toBe('10000');
  });

  it('chooses across chains: swaps on the chain where the wallet has a stablecoin', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const celoChain = mockChain({ balances: { [CUSD.address]: 10n ** 18n } });
    const baseChain = mockChain({ balances: {} });
    const { client, paid } = paidTool(undefined, [
      { scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: tok(8453, 'USDC').address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USD Coin', version: '2' } },
      { scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: USDC.address, payTo: SELLER, maxTimeoutSeconds: 600, extra: { name: 'USDC', version: '2' } },
    ]);
    const r = await payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: (id) => (id === CELO ? celoChain.io : baseChain.io) } });
    expect(r.paid).toBe(true);
    expect(baseChain.txs).toHaveLength(0);
    expect(celoChain.txs.map((t) => t.kind)).toEqual(['approve', 'swap', 'approve']);
    expect(paid[0].accepted.network).toBe('eip155:42220');
  });

  it('runs concurrent paid calls on one wallet one at a time', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const chain = mockChain({ balances: { [CUSD.address]: 10n ** 18n } });
    const { client, paid } = paidTool(chain);
    const [a, b] = await Promise.all([
      payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => chain.io } }),
      payAndCall(client, 't', {}, { account, pay: true, autoSwap: { io: () => chain.io } }),
    ]);
    expect(a.paid && b.paid).toBe(true);
    // Not interleaved: the second call swaps only after the first one has paid.
    expect(chain.txs.map((t) => t.kind)).toEqual(['approve', 'swap', 'approve', 'approve', 'swap', 'approve']);
    expect(paid).toHaveLength(2);
    expect(chain.bal.get(USDC.address.toLowerCase())).toBe(0n);
  });

  it('without autoSwap nothing changes: no balance reads, first ranked option, and a dry run never builds the key', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { client, paid } = paidTool();
    const r = await payAndCall(client, 't', {}, { account, pay: true });
    expect(r.swap).toBeUndefined();
    expect(paid[0].accepted.asset).toBe(USDC.address);
    const dry = await payAndCall(paidTool().client, 't', {}, { privateKey: '0xnot-a-key' as any });
    expect(dry.paid).toBe(false);
    expect(dry.quote?.rail).toBe('celo:USDC');
  });
});
