// Buyer side, optional: when the agent's wallet doesn't hold the stablecoin a paid tool accepts, swap another
// stablecoin it does hold into exactly the missing amount on Uniswap v3, then pay as usual.
//
// Only stable-to-stable swaps through the official Uniswap v3 SwapRouter02 and QuoterV2 (addresses pinned below, from
// https://developers.uniswap.org/docs/protocols/v3/deployments). Because both sides are dollar stablecoins, the most
// the agent can spend is bounded by the peg: at most `amountOut * (1 + maxSlippageBps)`, whatever the quote says.
// The approval is for exactly that maximum. After the swap, and also when anything fails after an approval was sent,
// the router's allowance is set back to 0 (best effort; this also clears any allowance the wallet had already given
// the router). Every transaction hash is recorded the moment it is sent, so an error always says what is on chain.
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodeFunctionData, erc20Abi,
  getAddress, http, parseEther, type Chain, type LocalAccount, type Transport,
} from 'viem';
import { arbitrum, base, celo } from 'viem/chains';

/** Official Uniswap v3 deployments this helper will swap through (mainnet only). */
export const UNISWAP_V3: Record<number, { chain: Chain; router: `0x${string}`; quoter: `0x${string}` }> = {
  8453: { chain: base, router: '0x2626664c2603336E57B271c5C0b26F421741e481', quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a' },
  42161: { chain: arbitrum, router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e' },
  42220: { chain: celo, router: '0x5615CDAb10dc425a742d643d949a7F474C01abc4', quoter: '0x82825d0554fA07f7FC52Ab63c961F330fdEFa8E8' },
};

export interface StableToken { symbol: string; address: `0x${string}`; decimals: number }

/**
 * Dollar stablecoins this helper will swap from (and into), per chain. Nothing else is ever approved or swapped.
 * `symbol` is this library's label (used by the `from` option); tokens are always matched by address, because the
 * on-chain symbols are inconsistent (USDm, USD₮, USD₮0, and USDC.e reports "USDC").
 */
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
/** Default cap on swaps per wallet per hour in this process (a server can't make an agent swap back and forth forever). */
export const DEFAULT_MAX_SWAPS_PER_HOUR = 20;
/** The swap must land within this many seconds or the router rejects it; shorter than the receipt wait below. */
export const SWAP_DEADLINE_SECONDS = 90;
/** How long to wait for each transaction's receipt. Longer than the deadline, so a timed-out swap can no longer land. */
export const RECEIPT_TIMEOUT_MS = 150_000;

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
  /**
   * Most the swap may cost above the peg, in basis points (default 50 = 0.5%; from 1 to 300). Pool fees alone are at
   * least 1 bp, so 0 could never swap and is rejected.
   */
  maxSlippageBps?: number;
  /** RPC URL per chain id (defaults to the chain's public RPC). */
  rpcUrls?: Record<number, string>;
  /** Only swap from these tokens, by this library's labels in SWAP_TOKENS (default: every stablecoin listed for the chain). */
  from?: string[];
  /**
   * Most native gas (ETH on Base/Arbitrum, CELO on Celo) the swap's transactions may cost in total, e.g. 0.1. Before
   * each transaction its worst case (gas limit × max fee, both fixed in the transaction) must fit in what is left; once
   * it confirms, only its real cost is counted. Gas is not counted in maxUsd; without this option it is not capped (a
   * dishonest RPC could quote a high fee).
   */
  maxGasNative?: number;
  /** Most swaps per wallet per hour in this process (default 20). */
  maxSwapsPerHour?: number;
  /** Chain access, for tests. Defaults to a viem client per chain. */
  io?: (chainId: number) => SwapIO;
}

/** What a send returns: the hash (known before any wait) and the most it can cost in native gas (wei). */
export interface Sent { hash: `0x${string}`; maxCostWei: bigint }

/** What the helper needs from a chain. The default uses viem; tests pass a mock. */
export interface SwapIO {
  balanceOf(token: `0x${string}`, owner: `0x${string}`): Promise<bigint>;
  allowance(token: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`): Promise<bigint>;
  /** Uniswap QuoterV2.quoteExactOutputSingle; null if the quoter reverts (no pool, not enough liquidity). RPC failures throw. */
  quoteExactOutput(tokenIn: `0x${string}`, tokenOut: `0x${string}`, amountOut: bigint, fee: number): Promise<bigint | null>;
  /** Simulate, then send; returns as soon as the transaction is sent. Refuses if it could cost more than `gasBudgetWei`. */
  sendApprove(token: `0x${string}`, spender: `0x${string}`, amount: bigint, gasBudgetWei?: bigint): Promise<Sent>;
  sendSwap(p: { tokenIn: `0x${string}`; tokenOut: `0x${string}`; fee: number; recipient: `0x${string}`; amountOut: bigint; amountInMaximum: bigint; deadline: bigint }, gasBudgetWei?: bigint): Promise<Sent>;
  /** Wait for a sent transaction and return what it actually cost in native gas (wei); throws tx_reverted or tx_timeout. */
  waitFor(hash: `0x${string}`, timeoutMs: number): Promise<bigint | void>;
}

export interface SwapPlan {
  chainId: number;
  from: StableToken;
  to: StableToken;
  fee: number;
  /** Exactly the missing amount of the payment token (its units). */
  amountOut: bigint;
  /** The payment amount: the wallet must hold at least this much of `to` before paying. */
  target: bigint;
  /** What the pool quotes (source token units). */
  quotedIn: bigint;
  /** The most the swap may take (source token units): the quote plus slippage, never above the peg bound. */
  amountInMaximum: bigint;
  /** amountInMaximum in USD, valuing the source stablecoin at $1. */
  maxUsd: number;
  /** The slippage cap the plan was made with, in basis points. */
  slippageBps: number;
}

export interface SwapResult extends SwapPlan {
  approveTxs: `0x${string}`[];
  swapTx: `0x${string}`;
  resetTx?: `0x${string}`;
  /** Set when the allowance reset was sent but not confirmed, or could not be sent. */
  resetError?: string;
  /** Every transaction sent, in order, including ones whose outcome is unknown. */
  sentTxs: `0x${string}`[];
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

/** The peg bound: never pay more than amountOut (in the source token's decimals) plus the slippage allowance. */
function pegMaxOf(amountOut: bigint, to: StableToken, from: StableToken, slip: number): bigint {
  return scaleUp(amountOut * BigInt(10_000 + slip), to.decimals, from.decimals) / 10_000n + 1n;
}

export function slippageBps(opts: AutoSwapOptions): number {
  const s = opts.maxSlippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS;
  if (!Number.isInteger(s) || s < 1 || s > MAX_SLIPPAGE_BPS_LIMIT) throw new SwapError(`autoSwap.maxSlippageBps must be an integer from 1 to ${MAX_SLIPPAGE_BPS_LIMIT}`, 'bad_option');
  return s;
}

function gasBudgetOf(opts: AutoSwapOptions): bigint | undefined {
  if (opts.maxGasNative === undefined) return undefined;
  if (!Number.isFinite(opts.maxGasNative) || opts.maxGasNative <= 0) throw new SwapError('autoSwap.maxGasNative must be a positive number', 'bad_option');
  return parseEther(String(opts.maxGasNative));
}

/** True if the error is the contract reverting (as opposed to the RPC failing). */
function isRevert(e: unknown): boolean {
  if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return true;
  return /execution reverted|revert/i.test(String((e as Error)?.message ?? ''));
}

const ioCache = new WeakMap<object, Map<string, SwapIO>>();

/** Default chain access: viem public + wallet clients for one chain, pinned to the official Uniswap contracts. */
export function viemSwapIO(account: LocalAccount | undefined, chainId: number, rpc?: string | { transport: Transport }): SwapIO {
  const dep = UNISWAP_V3[chainId];
  if (!dep) throw new SwapError(`no Uniswap v3 deployment pinned for chain ${chainId}`, 'unsupported_chain');
  const transport = typeof rpc === 'object' ? rpc.transport : http(rpc);
  const pub = createPublicClient({ chain: dep.chain, transport });
  const wallet = account ? createWalletClient({ account, chain: dep.chain, transport }) : undefined;
  const needWallet = () => {
    if (!wallet || !account) throw new SwapError('autoSwap needs the account to send the swap', 'no_account');
    return { wallet, account };
  };
  const rpcError = (e: unknown) => new SwapError(`RPC error: ${(e as Error)?.message ?? e}`, 'rpc_error');
  /** Estimate gas and fees, refuse if over budget, fix them in the transaction, send, and return the hash right away. */
  const send = async (req: any, budget?: bigint): Promise<Sent> => {
    const { wallet, account } = needWallet();
    let gas: bigint; let maxFeePerGas: bigint; let maxPriorityFeePerGas: bigint;
    try {
      gas = await pub.estimateContractGas({ ...req, account });
      const fees = await pub.estimateFeesPerGas();
      maxFeePerGas = fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
      maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? 0n;
    } catch (e) {
      if (isRevert(e)) throw new SwapError(`simulation reverted: ${(e as Error)?.message ?? e}`, 'tx_would_revert');
      throw rpcError(e);
    }
    gas = (gas * 12n) / 10n; // headroom
    const maxCostWei = gas * maxFeePerGas;
    if (budget !== undefined && maxCostWei > budget) {
      throw new SwapError(`the next transaction could cost ${maxCostWei} wei of gas, above what is left of autoSwap.maxGasNative (${budget} wei)`, 'gas_cap');
    }
    const hash = await wallet.writeContract({ ...req, account, chain: dep.chain, gas, maxFeePerGas, maxPriorityFeePerGas });
    return { hash, maxCostWei };
  };
  return {
    balanceOf: (token, owner) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    allowance: (token, owner, spender) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] }),
    async quoteExactOutput(tokenIn, tokenOut, amountOut, fee) {
      try {
        // QuoterV2 is not a view function (it reverts internally to report), so it is called with eth_call via simulate.
        const r = await pub.simulateContract({ address: dep.quoter, abi: QUOTER_ABI, functionName: 'quoteExactOutputSingle', args: [{ tokenIn, tokenOut, amount: amountOut, fee, sqrtPriceLimitX96: 0n }] });
        return r.result[0];
      } catch (e) {
        if (isRevert(e)) return null; // no pool at this fee tier, or not enough liquidity
        throw rpcError(e);
      }
    },
    async sendApprove(token, spender, amount, budget) {
      const { account } = needWallet();
      const { request } = await pub.simulateContract({ account, address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
        .catch((e) => { throw isRevert(e) ? new SwapError(`approve would revert: ${(e as Error)?.message ?? e}`, 'tx_would_revert') : rpcError(e); });
      return send(request, budget);
    },
    async sendSwap(p, budget) {
      const { account } = needWallet();
      const call = encodeFunctionData({ abi: ROUTER_ABI, functionName: 'exactOutputSingle', args: [{
        tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee, recipient: p.recipient, amountOut: p.amountOut, amountInMaximum: p.amountInMaximum, sqrtPriceLimitX96: 0n }] });
      // multicall(deadline, …) makes the router reject the swap after the deadline.
      const { request } = await pub.simulateContract({ account, address: dep.router, abi: ROUTER_ABI, functionName: 'multicall', args: [p.deadline, [call]] })
        .catch((e) => { throw isRevert(e) ? new SwapError(`swap would revert: ${(e as Error)?.message ?? e}`, 'tx_would_revert') : rpcError(e); });
      return send(request, budget);
    },
    async waitFor(hash, timeoutMs) {
      let r;
      try {
        r = await pub.waitForTransactionReceipt({ hash, timeout: timeoutMs });
      } catch (e) {
        throw new SwapError(`no receipt for ${hash} within ${Math.round(timeoutMs / 1000)}s: ${(e as Error)?.message ?? e}`, 'tx_timeout');
      }
      if (r.status !== 'success') throw new SwapError(`transaction ${hash} reverted`, 'tx_reverted');
      return r.gasUsed * (r.effectiveGasPrice ?? 0n);
    },
  };
}

function ioFor(account: LocalAccount | undefined, chainId: number, opts: AutoSwapOptions): SwapIO {
  if (opts.io) return opts.io(chainId);
  const rpcUrl = opts.rpcUrls?.[chainId];
  const key = (account ?? opts) as object;
  let m = ioCache.get(key);
  if (!m) ioCache.set(key, (m = new Map()));
  const k = `${chainId}|${rpcUrl ?? ''}`;
  let io = m.get(k);
  if (!io) m.set(k, (io = viemSwapIO(account, chainId, rpcUrl)));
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
 * listed stablecoin (in SWAP_TOKENS order) the wallet holds enough of, through that token's cheapest fee tier whose
 * quote stays within the peg bound. Returns null when no source can cover it. RPC failures throw.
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
    const pegMax = pegMaxOf(amountOut, to, from, slip);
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
    return { chainId, from, to, fee: best.fee, amountOut, target: amount, quotedIn: best.quotedIn, amountInMaximum, maxUsd: Number(amountInMaximum) / 10 ** from.decimals, slippageBps: slip };
  }
  return null;
}

/**
 * Public RPCs are often a block or two behind the node that confirmed a transaction, so a step that depends on the
 * previous one (the swap after its approval, the payment after the swap) waits until the RPC shows the new state.
 */
async function until(read: () => Promise<boolean>, what: string, timeoutMs: number, stepMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await read()) return;
    if (Date.now() > end) throw new SwapError(`timed out waiting for ${what} to show on the RPC`, 'rpc_lag');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** One lock per wallet: paid calls that may swap run one at a time, so two calls can't both swap or race nonces. */
const walletLocks = new Map<string, Promise<unknown>>();
export async function withWalletLock<T>(owner: string, fn: () => Promise<T>): Promise<T> {
  const key = owner.toLowerCase();
  const prev = walletLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => mine);
  walletLocks.set(key, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (walletLocks.get(key) === tail) walletLocks.delete(key);
  }
}

/** Swaps whose outcome is unknown (the receipt wait timed out), per wallet and chain, until their deadline has passed. */
const pendingSwaps = new Map<string, { hash: `0x${string}`; deadline: number }>();
const recentSwaps = new Map<string, number[]>();

/** Throws if a swap from this wallet on this chain may still land, or if the wallet has used up its swaps for the hour. */
export function checkSwapAllowed(owner: string, chainId: number, opts: AutoSwapOptions): void {
  const k = `${owner.toLowerCase()}:${chainId}`;
  const p = pendingSwaps.get(k);
  const now = Date.now() / 1000;
  if (p && now <= p.deadline + 30) {
    throw new SwapError(`an earlier swap (${p.hash}) may still land until ${new Date(p.deadline * 1000).toISOString()}; retry after that`, 'swap_pending', { sentTxs: [p.hash] });
  }
  if (p) pendingSwaps.delete(k);
  const limit = opts.maxSwapsPerHour ?? DEFAULT_MAX_SWAPS_PER_HOUR;
  const recent = (recentSwaps.get(owner.toLowerCase()) ?? []).filter((t) => t > Date.now() - 3_600_000);
  recentSwaps.set(owner.toLowerCase(), recent);
  if (recent.length >= limit) throw new SwapError(`this wallet already swapped ${recent.length} times in the last hour (autoSwap.maxSwapsPerHour is ${limit})`, 'swap_rate_limited');
}

/** Check a plan against the pinned router, tokens, fee tiers and the peg bound before sending anything. */
function validatePlan(plan: SwapPlan, opts: AutoSwapOptions): { from: StableToken; to: StableToken } {
  const refuse = (why: string) => new SwapError(`refusing the swap plan: ${why}`, 'unsupported_token');
  if (!UNISWAP_V3[plan.chainId]) throw refuse('no pinned Uniswap deployment on this chain (outside the pinned tokens and router)');
  const from = stableToken(plan.chainId, plan.from?.address ?? '');
  const to = stableToken(plan.chainId, plan.to?.address ?? '');
  if (!from || !to) throw refuse('a token outside the pinned tokens and router');
  if (from.address === to.address) throw refuse('same token on both sides');
  if (!(SWAP_FEES as readonly number[]).includes(plan.fee)) throw refuse(`fee tier ${plan.fee}`);
  if (typeof plan.amountOut !== 'bigint' || plan.amountOut <= 0n || typeof plan.target !== 'bigint' || plan.target < plan.amountOut) throw refuse('bad amounts');
  const slip = slippageBps(opts.maxSlippageBps !== undefined ? opts : { maxSlippageBps: plan.slippageBps });
  if (typeof plan.amountInMaximum !== 'bigint' || plan.amountInMaximum <= 0n || plan.amountInMaximum > pegMaxOf(plan.amountOut, to, from, slip)) throw refuse('amountInMaximum is above the peg bound');
  return { from, to };
}

/**
 * Run a planned swap: exact approval, exact-output swap with a deadline, unused allowance set back to 0. Every hash
 * is recorded as soon as it is sent; on any failure after an approval, the allowance is set back to 0 (best effort).
 */
export async function executeSwap(plan: SwapPlan, owner: `0x${string}`, account: LocalAccount | undefined,
  opts: AutoSwapOptions & { pollMs?: number; lagTimeoutMs?: number; receiptTimeoutMs?: number } = {}): Promise<SwapResult> {
  const { from, to } = validatePlan(plan, opts);
  const router = UNISWAP_V3[plan.chainId].router;
  const io = ioFor(account, plan.chainId, opts);
  let budget = gasBudgetOf(opts);
  const step = opts.pollMs ?? 1500;
  const lagMs = opts.lagTimeoutMs ?? 60_000;
  const receiptMs = opts.receiptTimeoutMs ?? RECEIPT_TIMEOUT_MS;
  const approveTxs: `0x${string}`[] = [];
  const sentTxs: `0x${string}`[] = [];
  let swapTx: `0x${string}` | undefined;
  let resetTx: `0x${string}` | undefined;
  let resetError: string | undefined;
  let approvedNonZero = false;
  const reserved = new Map<string, bigint>();
  const spend = (s: Sent) => { sentTxs.push(s.hash); reserved.set(s.hash, s.maxCostWei); if (budget !== undefined) budget -= s.maxCostWei; return s.hash; };
  /** Wait for a transaction; once it confirms, count its real cost instead of its worst case. */
  const confirm = async (h: `0x${string}`) => {
    const actual = await io.waitFor(h, receiptMs);
    const r = reserved.get(h) ?? 0n;
    if (budget !== undefined && typeof actual === 'bigint' && actual < r) budget += r - actual;
  };
  const partial = (): Partial<SwapResult> => ({ ...plan, approveTxs: [...approveTxs], sentTxs: [...sentTxs], ...(swapTx ? { swapTx } : {}), ...(resetTx ? { resetTx } : {}), ...(resetError ? { resetError } : {}) });
  const reset = async () => {
    try {
      if ((await io.allowance(from.address, owner, router)) === 0n) return;
      resetTx = spend(await io.sendApprove(from.address, router, 0n, budget));
      await confirm(resetTx);
    } catch (e) {
      resetError = (e as Error)?.message ?? String(e);
    }
  };
  checkSwapAllowed(owner, plan.chainId, opts);
  const deadline = Math.floor(Date.now() / 1000) + SWAP_DEADLINE_SECONDS;
  try {
    const current = await io.allowance(from.address, owner, router);
    if (current !== plan.amountInMaximum) {
      // Tokens like USDT require the allowance to go through 0 before it changes.
      if (current !== 0n) {
        const h = spend(await io.sendApprove(from.address, router, 0n, budget));
        approveTxs.push(h);
        await confirm(h);
        await until(async () => (await io.allowance(from.address, owner, router)) === 0n, 'the allowance reset', lagMs, step);
      }
      approvedNonZero = true;
      const h = spend(await io.sendApprove(from.address, router, plan.amountInMaximum, budget));
      approveTxs.push(h);
      await confirm(h);
      await until(async () => (await io.allowance(from.address, owner, router)) === plan.amountInMaximum, 'the approval', lagMs, step);
    } else {
      approvedNonZero = true; // an allowance of exactly this amount is reused, and reset afterwards like our own
    }
    // A load-balanced RPC can show the approval on one node and simulate the swap on another that is still behind,
    // where it fails with STF (the transferFrom failed). Nothing is sent until a simulation passes, so retry those.
    const swapParams = { tokenIn: from.address, tokenOut: to.address, fee: plan.fee, recipient: owner, amountOut: plan.amountOut, amountInMaximum: plan.amountInMaximum, deadline: BigInt(deadline) };
    const lagEnd = Date.now() + lagMs;
    let sent: Sent;
    for (;;) {
      try {
        sent = await io.sendSwap(swapParams, budget);
        break;
      } catch (e) {
        if (/\bSTF\b/.test(String((e as Error)?.message ?? '')) && Date.now() < lagEnd) { await new Promise((r) => setTimeout(r, step)); continue; }
        throw e;
      }
    }
    swapTx = spend(sent);
    recentSwaps.set(owner.toLowerCase(), [...(recentSwaps.get(owner.toLowerCase()) ?? []), Date.now()]);
    try {
      await confirm(swapTx);
    } catch (e) {
      if ((e as SwapError)?.code === 'tx_timeout') pendingSwaps.set(`${owner.toLowerCase()}:${plan.chainId}`, { hash: swapTx, deadline });
      throw e;
    }
    // Pay only once the RPC shows the full payment amount.
    await until(async () => (await io.balanceOf(to.address, owner)) >= plan.target, 'the swapped tokens', lagMs, step);
    await reset();
    return { ...plan, from, to, approveTxs, swapTx, sentTxs, ...(resetTx ? { resetTx } : {}), ...(resetError ? { resetError } : {}) };
  } catch (e) {
    if (approvedNonZero) await reset();
    if (e instanceof SwapError) throw new SwapError(e.message, e.code, partial());
    throw new SwapError(`swap failed: ${(e as Error)?.message ?? e}`, 'swap_failed', partial());
  }
}
