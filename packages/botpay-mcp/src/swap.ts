// Buyer side, optional: when the agent's wallet doesn't hold the stablecoin a paid tool accepts, swap another
// stablecoin it does hold into exactly the missing amount on Uniswap v3, then pay as usual.
//
// Only stable-to-stable swaps through the official Uniswap v3 SwapRouter02 and QuoterV2 (addresses pinned below, from
// https://developers.uniswap.org/docs/protocols/v3/deployments). Because both sides are dollar stablecoins, the most
// the agent can spend is bounded by the peg: at most `amountOut * (1 + maxSlippageBps)`, whatever the quote says.
// The approval is for exactly that maximum, and any unused allowance is set back to 0 after the swap.
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, type Chain, type LocalAccount } from 'viem';
import { arbitrum, base, celo } from 'viem/chains';

/** Official Uniswap v3 deployments this helper will swap through (mainnet only). */
export const UNISWAP_V3: Record<number, { chain: Chain; router: `0x${string}`; quoter: `0x${string}` }> = {
  8453: { chain: base, router: '0x2626664c2603336E57B271c5C0b26F421741e481', quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a' },
  42161: { chain: arbitrum, router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e' },
  42220: { chain: celo, router: '0x5615CDAb10dc425a742d643d949a7F474C01abc4', quoter: '0x82825d0554fA07f7FC52Ab63c961F330fdEFa8E8' },
};

export interface StableToken { symbol: string; address: `0x${string}`; decimals: number }

/** Dollar stablecoins this helper will swap from (and into), per chain. Nothing else is ever approved or swapped. */
export const SWAP_TOKENS: Record<number, StableToken[]> = {
  8453: [
    { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    { symbol: 'USDT', address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', decimals: 6 },
    { symbol: 'USDbC', address: '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', decimals: 6 },
    { symbol: 'DAI', address: '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', decimals: 18 },
  ],
  42161: [
    { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
    { symbol: 'USDT0', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
    { symbol: 'USDC.e', address: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8', decimals: 6 },
    { symbol: 'DAI', address: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', decimals: 18 },
  ],
  42220: [
    { symbol: 'USDC', address: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', decimals: 6 },
    { symbol: 'USDT', address: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', decimals: 6 },
    { symbol: 'USDm', address: '0x765DE816845861e75A25fCA122bb6898B8B1282a', decimals: 18 }, // Mento Dollar (formerly cUSD)
  ],
};

/** Pool fee tiers tried for each quote (0.01%, 0.05%, 0.3%). */
export const SWAP_FEES = [100, 500, 3000] as const;
export const DEFAULT_MAX_SLIPPAGE_BPS = 50;
export const MAX_SLIPPAGE_BPS_LIMIT = 300;

const QUOTER_ABI = [{
  type: 'function', name: 'quoteExactOutputSingle', stateMutability: 'nonpayable',
  inputs: [{ type: 'tuple', components: [
    { name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amount', type: 'uint256' },
    { name: 'fee', type: 'uint24' }, { name: 'sqrtPriceLimitX96', type: 'uint160' }] }],
  outputs: [{ name: 'amountIn', type: 'uint256' }, { name: 'sqrtPriceX96After', type: 'uint160' },
    { name: 'initializedTicksCrossed', type: 'uint32' }, { name: 'gasEstimate', type: 'uint256' }],
}] as const;

const ROUTER_ABI = [{
  type: 'function', name: 'exactOutputSingle', stateMutability: 'payable',
  inputs: [{ type: 'tuple', components: [
    { name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'fee', type: 'uint24' },
    { name: 'recipient', type: 'address' }, { name: 'amountOut', type: 'uint256' }, { name: 'amountInMaximum', type: 'uint256' },
    { name: 'sqrtPriceLimitX96', type: 'uint160' }] }],
  outputs: [{ name: 'amountIn', type: 'uint256' }],
}, {
  type: 'function', name: 'multicall', stateMutability: 'payable',
  inputs: [{ name: 'deadline', type: 'uint256' }, { name: 'data', type: 'bytes[]' }],
  outputs: [{ name: 'results', type: 'bytes[]' }],
}] as const;

export interface AutoSwapOptions {
  /** Most the swap may cost above the peg, in basis points (default 50 = 0.5%, at most 300). */
  maxSlippageBps?: number;
  /** RPC URL per chain id (defaults to the chain's public RPC). */
  rpcUrls?: Record<number, string>;
  /** Only swap from these token symbols (default: every stablecoin listed for the chain). */
  from?: string[];
  /** Chain access, for tests. Defaults to a viem client per chain. */
  io?: (chainId: number) => SwapIO;
}

/** What the helper needs from a chain. The default uses viem; tests pass a mock. */
export interface SwapIO {
  balanceOf(token: `0x${string}`, owner: `0x${string}`): Promise<bigint>;
  allowance(token: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`): Promise<bigint>;
  /** Uniswap QuoterV2.quoteExactOutputSingle; null if there is no pool or it reverts. */
  quoteExactOutput(tokenIn: `0x${string}`, tokenOut: `0x${string}`, amountOut: bigint, fee: number): Promise<bigint | null>;
  /** Simulate, then send and wait for success; returns the tx hash. */
  approve(token: `0x${string}`, spender: `0x${string}`, amount: bigint): Promise<`0x${string}`>;
  swapExactOutput(p: { tokenIn: `0x${string}`; tokenOut: `0x${string}`; fee: number; recipient: `0x${string}`; amountOut: bigint; amountInMaximum: bigint; deadline: bigint }): Promise<`0x${string}`>;
}

export interface SwapPlan {
  chainId: number;
  from: StableToken;
  to: StableToken;
  fee: number;
  /** Exactly the missing amount of the payment token (its units). */
  amountOut: bigint;
  /** What the pool quotes (source token units). */
  quotedIn: bigint;
  /** The most the swap may take (source token units): the quote plus slippage, never above the peg bound. */
  amountInMaximum: bigint;
  /** amountInMaximum in USD, valuing the source stablecoin at $1. */
  maxUsd: number;
}

export interface SwapResult extends SwapPlan {
  approveTxs: `0x${string}`[];
  swapTx: `0x${string}`;
  resetTx?: `0x${string}`;
}

export class SwapError extends Error {
  constructor(message: string, readonly code: string, readonly partial?: Partial<SwapResult>) {
    super(message);
    this.name = 'SwapError';
  }
}

export function chainIdOf(network: string): number | null {
  const m = /^eip155:(\d+)$/.exec(network);
  return m ? Number(m[1]) : null;
}

export function stableToken(chainId: number, address: string): StableToken | null {
  return SWAP_TOKENS[chainId]?.find((t) => t.address.toLowerCase() === address.toLowerCase()) ?? null;
}

/** Convert an amount between token decimals, rounding up (so a bound computed this way is never too low). */
function scaleUp(amount: bigint, fromDec: number, toDec: number): bigint {
  if (toDec >= fromDec) return amount * 10n ** BigInt(toDec - fromDec);
  const d = 10n ** BigInt(fromDec - toDec);
  return (amount + d - 1n) / d;
}

function slippageBps(opts: AutoSwapOptions): number {
  const s = opts.maxSlippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS;
  if (!Number.isInteger(s) || s < 0 || s > MAX_SLIPPAGE_BPS_LIMIT) throw new SwapError(`autoSwap.maxSlippageBps must be an integer from 0 to ${MAX_SLIPPAGE_BPS_LIMIT}`, 'bad_option');
  return s;
}

const ioCache = new WeakMap<object, Map<number, SwapIO>>();

/** Default chain access: viem public + wallet clients for one chain, pinned to the official Uniswap contracts. */
export function viemSwapIO(account: LocalAccount | undefined, chainId: number, rpcUrl?: string): SwapIO {
  const dep = UNISWAP_V3[chainId];
  if (!dep) throw new SwapError(`no Uniswap v3 deployment pinned for chain ${chainId}`, 'unsupported_chain');
  const transport = http(rpcUrl);
  const pub = createPublicClient({ chain: dep.chain, transport });
  const wallet = account ? createWalletClient({ account, chain: dep.chain, transport }) : undefined;
  const needWallet = () => {
    if (!wallet || !account) throw new SwapError('autoSwap needs the account to send the swap', 'no_account');
    return { wallet, account };
  };
  const sendAndWait = async (hash: `0x${string}`) => {
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== 'success') throw new SwapError(`transaction ${hash} reverted`, 'tx_reverted');
    return hash;
  };
  return {
    balanceOf: (token, owner) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    allowance: (token, owner, spender) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] }),
    async quoteExactOutput(tokenIn, tokenOut, amountOut, fee) {
      try {
        const r = await pub.simulateContract({ address: dep.quoter, abi: QUOTER_ABI, functionName: 'quoteExactOutputSingle', args: [{ tokenIn, tokenOut, amount: amountOut, fee, sqrtPriceLimitX96: 0n }] });
        return r.result[0];
      } catch { return null; }
    },
    async approve(token, spender, amount) {
      const { wallet, account } = needWallet();
      const { request } = await pub.simulateContract({ account, address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
      return sendAndWait(await wallet.writeContract(request));
    },
    async swapExactOutput(p) {
      const { wallet, account } = needWallet();
      const call = encodeFunctionData({ abi: ROUTER_ABI, functionName: 'exactOutputSingle', args: [{
        tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee, recipient: p.recipient, amountOut: p.amountOut, amountInMaximum: p.amountInMaximum, sqrtPriceLimitX96: 0n }] });
      // multicall(deadline, …) makes the router reject the swap after the deadline.
      const { request } = await pub.simulateContract({ account, address: dep.router, abi: ROUTER_ABI, functionName: 'multicall', args: [p.deadline, [call]] });
      return sendAndWait(await wallet.writeContract(request));
    },
  };
}

function ioFor(account: LocalAccount | undefined, chainId: number, opts: AutoSwapOptions): SwapIO {
  if (opts.io) return opts.io(chainId);
  const key = (account ?? opts) as object;
  let m = ioCache.get(key);
  if (!m) ioCache.set(key, (m = new Map()));
  let io = m.get(chainId);
  if (!io) m.set(chainId, (io = viemSwapIO(account, chainId, opts.rpcUrls?.[chainId])));
  return io;
}

/** Does the wallet already hold enough of the payment token? */
export async function hasFunds(owner: `0x${string}`, network: string, asset: string, amount: bigint, account: LocalAccount | undefined, opts: AutoSwapOptions): Promise<boolean> {
  const chainId = chainIdOf(network);
  if (chainId === null || !UNISWAP_V3[chainId]) return false;
  const bal = await ioFor(account, chainId, opts).balanceOf(getAddress(asset), owner);
  return bal >= amount;
}

/**
 * Plan a swap that leaves the wallet with `amount` of the payment token: swap exactly the shortfall from the first
 * listed stablecoin the wallet holds enough of, through the cheapest fee tier whose quote stays within the peg bound.
 * Returns null when no source can cover it.
 */
export async function planSwap(owner: `0x${string}`, network: string, asset: string, amount: bigint, account: LocalAccount | undefined, opts: AutoSwapOptions = {}): Promise<SwapPlan | null> {
  const slip = slippageBps(opts);
  const chainId = chainIdOf(network);
  if (chainId === null || !UNISWAP_V3[chainId]) return null;
  const to = stableToken(chainId, asset);
  if (!to) return null;
  const io = ioFor(account, chainId, opts);
  const have = await io.balanceOf(to.address, owner);
  if (have >= amount) return null;
  const amountOut = amount - have;
  const allowed = opts.from?.map((s) => s.toLowerCase());
  for (const from of SWAP_TOKENS[chainId]) {
    if (from.address === to.address) continue;
    if (allowed && !allowed.includes(from.symbol.toLowerCase())) continue;
    const bal = await io.balanceOf(from.address, owner);
    if (bal === 0n) continue;
    // The peg bound: never pay more than amountOut (in the source token's decimals) plus the slippage allowance.
    const pegMax = scaleUp(amountOut * BigInt(10_000 + slip), to.decimals, from.decimals) / 10_000n + 1n;
    let best: { fee: number; quotedIn: bigint } | null = null;
    for (const fee of SWAP_FEES) {
      const q = await io.quoteExactOutput(from.address, to.address, amountOut, fee);
      if (q === null || q <= 0n) continue;
      if (!best || q < best.quotedIn) best = { fee, quotedIn: q };
    }
    if (!best || best.quotedIn > pegMax) continue;
    const withSlip = (best.quotedIn * BigInt(10_000 + slip) + 9_999n) / 10_000n;
    const amountInMaximum = withSlip < pegMax ? withSlip : pegMax;
    if (bal < amountInMaximum) continue;
    return { chainId, from, to, fee: best.fee, amountOut, quotedIn: best.quotedIn, amountInMaximum, maxUsd: Number(amountInMaximum) / 10 ** from.decimals };
  }
  return null;
}

/**
 * Public RPCs are often a block or two behind the node that confirmed a transaction, so a step that depends on the
 * previous one (the swap after its approval, the payment after the swap) waits until the RPC shows the new state.
 */
async function until(read: () => Promise<boolean>, what: string, timeoutMs = 60_000, stepMs = 1500): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await read()) return;
    if (Date.now() > end) throw new SwapError(`timed out waiting for ${what} to show on the RPC`, 'rpc_lag');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Run a planned swap: exact approval, exact-output swap with a deadline, unused allowance set back to 0. */
export async function executeSwap(plan: SwapPlan, owner: `0x${string}`, account: LocalAccount | undefined, opts: AutoSwapOptions & { pollMs?: number } = {}): Promise<SwapResult> {
  const dep = UNISWAP_V3[plan.chainId];
  if (!dep || !stableToken(plan.chainId, plan.from.address) || !stableToken(plan.chainId, plan.to.address)) throw new SwapError('refusing a swap outside the pinned tokens and router', 'unsupported_token');
  const io = ioFor(account, plan.chainId, opts);
  const approveTxs: `0x${string}`[] = [];
  let swapTx: `0x${string}` | undefined;
  const partial = (): Partial<SwapResult> => ({ ...plan, approveTxs: [...approveTxs], ...(swapTx ? { swapTx } : {}) });
  try {
    const step = opts.pollMs ?? 1500;
    const current = await io.allowance(plan.from.address, owner, dep.router);
    if (current !== plan.amountInMaximum) {
      // Tokens like USDT require the allowance to go through 0 before it changes.
      if (current !== 0n) {
        approveTxs.push(await io.approve(plan.from.address, dep.router, 0n));
        await until(async () => (await io.allowance(plan.from.address, owner, dep.router)) === 0n, 'the allowance reset', 60_000, step);
      }
      approveTxs.push(await io.approve(plan.from.address, dep.router, plan.amountInMaximum));
      await until(async () => (await io.allowance(plan.from.address, owner, dep.router)) === plan.amountInMaximum, 'the approval', 60_000, step);
    }
    const before = await io.balanceOf(plan.to.address, owner);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    swapTx = await io.swapExactOutput({ tokenIn: plan.from.address, tokenOut: plan.to.address, fee: plan.fee, recipient: owner, amountOut: plan.amountOut, amountInMaximum: plan.amountInMaximum, deadline });
    // Pay only once the RPC shows the swapped tokens.
    await until(async () => (await io.balanceOf(plan.to.address, owner)) >= before + plan.amountOut, 'the swapped tokens', 60_000, step);
    let resetTx: `0x${string}` | undefined;
    if ((await io.allowance(plan.from.address, owner, dep.router)) !== 0n) {
      try { resetTx = await io.approve(plan.from.address, dep.router, 0n); } catch { /* best effort: the leftover is at most the slippage allowance */ }
    }
    return { ...plan, approveTxs, swapTx, ...(resetTx ? { resetTx } : {}) };
  } catch (e) {
    if (e instanceof SwapError) throw new SwapError(e.message, e.code, partial());
    throw new SwapError(`swap failed: ${(e as Error)?.message ?? e}`, 'swap_failed', partial());
  }
}
