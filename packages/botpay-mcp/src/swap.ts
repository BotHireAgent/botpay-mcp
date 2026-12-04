// Buyer side, optional: when the agent's wallet doesn't hold the stablecoin a paid tool accepts, swap another
// stablecoin it does hold into exactly the missing amount on Uniswap v3, then pay as usual.
//
// Only stable-to-stable swaps through the official Uniswap v3 SwapRouter02 and QuoterV2 (addresses pinned below, from
// https://developers.uniswap.org/docs/protocols/v3/deployments). Because both sides are dollar stablecoins, the most
// the agent can spend is bounded by the peg: at most `amountOut * (1 + maxSlippageBps)`, whatever the quote says.
// The approval is for exactly that maximum. After the swap, and also when anything fails after an approval was sent,
// the router's allowance is set back to 0 (best effort; this also clears any allowance the wallet had already given
// the router). Each transaction is signed locally and its hash recorded before it is broadcast, so an error always
// lists every transaction that was sent (or may have been sent).
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodeFunctionData, erc20Abi,
  getAddress, http, keccak256, parseEther, type Chain, type LocalAccount, type Transport,
} from 'viem';
import { arbitrum, base, celo } from 'viem/chains';
import { estimateL1Fee } from 'viem/op-stack';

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
   * Most native gas (ETH on Base/Arbitrum, CELO on Celo) one swap's transactions may cost in total, e.g. 0.1: the
   * approvals, the swap and the allowance reset. Each transaction's worst case (gas limit × max fee, both fixed in the
   * signed transaction, plus the L1 data fee on Base and Celo) is counted before it is sent, and nothing is given back
   * when it turns out cheaper; a non-zero approval also holds back room for its reset. If a receipt shows more than
   * was counted, the extra is counted too. The cap is per swap, not per hour (maxSwapsPerHour limits how often). Gas is
   * not counted in maxUsd; without this option it is not capped (a dishonest RPC could quote a high fee).
   */
  maxGasNative?: number;
  /** Most swap attempts per wallet per hour in this process (default 20; a positive integer). An attempt counts once its first transaction is sent. */
  maxSwapsPerHour?: number;
  /** Chain access, for tests. Defaults to a viem client per chain. */
  io?: (chainId: number) => SwapIO;
}

/**
 * A transaction signed locally and not yet broadcast: its hash is known before anything is sent, and `maxCostWei`
 * is the most it can cost in native gas (gas limit × max fee, plus the L1 data fee on OP-stack chains).
 */
export interface Sent { hash: `0x${string}`; maxCostWei: bigint; raw?: `0x${string}` }

export interface SwapParams { tokenIn: `0x${string}`; tokenOut: `0x${string}`; fee: number; recipient: `0x${string}`; amountOut: bigint; amountInMaximum: bigint; deadline: bigint }

/** What the helper needs from a chain. The default uses viem; tests pass a mock. */
export interface SwapIO {
  balanceOf(token: `0x${string}`, owner: `0x${string}`): Promise<bigint>;
  allowance(token: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`): Promise<bigint>;
  /** Uniswap QuoterV2.quoteExactOutputSingle; null if the quoter reverts (no pool, not enough liquidity). RPC failures throw. */
  quoteExactOutput(tokenIn: `0x${string}`, tokenOut: `0x${string}`, amountOut: bigint, fee: number): Promise<bigint | null>;
  /** Simulate, fix gas and fees, and sign locally; nothing is sent. Refuses (gas_cap) if it could cost more than `gasBudgetWei`. */
  prepareApprove(token: `0x${string}`, spender: `0x${string}`, amount: bigint, gasBudgetWei?: bigint): Promise<Sent>;
  prepareSwap(p: SwapParams, gasBudgetWei?: bigint): Promise<Sent>;
  /** Broadcast a prepared transaction. If this throws, the transaction may still have reached the network. */
  broadcast(tx: Sent): Promise<void>;
  /**
   * Wait for a broadcast transaction and return what it actually cost in native gas (wei, including any L1 data fee);
   * throws tx_reverted, tx_timeout, or tx_replaced (another transaction took its nonce).
   */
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
  const g = opts.maxGasNative;
  if (g === undefined) return undefined;
  if (typeof g !== 'number' || !Number.isFinite(g) || g <= 0 || g >= 1e6) throw new SwapError('autoSwap.maxGasNative must be a positive number below 1,000,000', 'bad_option');
  const wei = parseEther(g.toFixed(18));
  if (wei <= 0n) throw new SwapError('autoSwap.maxGasNative is too small', 'bad_option');
  return wei;
}

function maxSwapsOf(opts: AutoSwapOptions): number {
  const n = opts.maxSwapsPerHour ?? DEFAULT_MAX_SWAPS_PER_HOUR;
  if (!Number.isInteger(n) || n < 1) throw new SwapError('autoSwap.maxSwapsPerHour must be a positive integer', 'bad_option');
  return n;
}

/** Check every autoSwap option up front (also for a dry run); throws bad_option. */
export function validateAutoSwapOptions(opts: AutoSwapOptions): void {
  slippageBps(opts);
  gasBudgetOf(opts);
  maxSwapsOf(opts);
}

/** Chains that charge an L1 data fee on top of L2 gas (OP stack). */
const OP_STACK = new Set([8453, 42220]);
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F' as const;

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
  /** Estimate gas, fees and the L1 data fee; refuse if over budget; fix them in the transaction and sign it locally. */
  const prepare = async (to: `0x${string}`, data: `0x${string}`, budget?: bigint): Promise<Sent> => {
    const { wallet, account } = needWallet();
    let gas: bigint; let maxFeePerGas: bigint; let maxPriorityFeePerGas: bigint; let l1Fee = 0n;
    try {
      gas = await pub.estimateGas({ account, to, data });
      const fees = await pub.estimateFeesPerGas();
      maxFeePerGas = fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
      maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? 0n;
      if (OP_STACK.has(chainId)) l1Fee = await estimateL1Fee(pub as any, { account, to, data, chain: dep.chain, gasPriceOracleAddress: GAS_PRICE_ORACLE } as any);
    } catch (e) {
      if (isRevert(e)) throw new SwapError(`simulation reverted: ${(e as Error)?.message ?? e}`, 'tx_would_revert');
      throw rpcError(e);
    }
    gas = (gas * 12n) / 10n; // headroom
    const maxCostWei = gas * maxFeePerGas + (l1Fee * 15n) / 10n;
    if (budget !== undefined && maxCostWei > budget) {
      throw new SwapError(`the next transaction could cost ${maxCostWei} wei of gas, above what is left of autoSwap.maxGasNative (${budget} wei)`, 'gas_cap');
    }
    let raw: `0x${string}`;
    try {
      const req = await wallet.prepareTransactionRequest({ account, chain: dep.chain, to, data, gas, maxFeePerGas, maxPriorityFeePerGas } as any);
      raw = await wallet.signTransaction(req as any);
    } catch (e) {
      throw rpcError(e);
    }
    return { hash: keccak256(raw), maxCostWei, raw };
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
    async prepareApprove(token, spender, amount, budget) {
      const { account } = needWallet();
      await pub.simulateContract({ account, address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
        .catch((e) => { throw isRevert(e) ? new SwapError(`approve would revert: ${(e as Error)?.message ?? e}`, 'tx_would_revert') : rpcError(e); });
      return prepare(token, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }), budget);
    },
    async prepareSwap(p, budget) {
      const { account } = needWallet();
      const call = encodeFunctionData({ abi: ROUTER_ABI, functionName: 'exactOutputSingle', args: [{
        tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee, recipient: p.recipient, amountOut: p.amountOut, amountInMaximum: p.amountInMaximum, sqrtPriceLimitX96: 0n }] });
      // multicall(deadline, …) makes the router reject the swap after the deadline.
      await pub.simulateContract({ account, address: dep.router, abi: ROUTER_ABI, functionName: 'multicall', args: [p.deadline, [call]] })
        .catch((e) => { throw isRevert(e) ? new SwapError(`swap would revert: ${(e as Error)?.message ?? e}`, 'tx_would_revert') : rpcError(e); });
      return prepare(dep.router, encodeFunctionData({ abi: ROUTER_ABI, functionName: 'multicall', args: [p.deadline, [call]] }), budget);
    },
    async broadcast(tx) {
      const { wallet } = needWallet();
      if (!tx.raw) throw new SwapError('nothing to broadcast', 'swap_failed');
      await wallet.sendRawTransaction({ serializedTransaction: tx.raw });
    },
    async waitFor(hash, timeoutMs) {
      let r: any;
      let replaced = false;
      try {
        r = await pub.waitForTransactionReceipt({ hash, timeout: timeoutMs, onReplaced: () => { replaced = true; } });
      } catch (e) {
        throw new SwapError(`no receipt for ${hash} within ${Math.round(timeoutMs / 1000)}s: ${(e as Error)?.message ?? e}`, 'tx_timeout');
      }
      if (replaced || String(r.transactionHash).toLowerCase() !== hash.toLowerCase()) {
        throw new SwapError(`transaction ${hash} was replaced by ${r.transactionHash}`, 'tx_replaced');
      }
      if (r.status !== 'success') throw new SwapError(`transaction ${hash} reverted`, 'tx_reverted');
      const l1 = r.l1Fee === undefined || r.l1Fee === null ? 0n : BigInt(r.l1Fee);
      return BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? 0n) + l1;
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

/** Why no swap could be planned: nothing to swap from, or every source's quote was above the peg bound. */
export type NoPlanReason = 'unsupported' | 'already_funded' | 'no_source' | 'price_above_peg';

/**
 * Plan a swap that leaves the wallet with `amount` of the payment token: swap exactly the shortfall from the first
 * listed stablecoin (in SWAP_TOKENS order) the wallet holds enough of, through that token's cheapest fee tier whose
 * quote stays within the peg bound. Sources whose best quote is above the bound are skipped. Says why when there is
 * no plan. RPC failures throw.
 */
export async function planSwapOrReason(owner: `0x${string}`, network: string, asset: string, amount: bigint, account: LocalAccount | undefined, opts: AutoSwapOptions = {}):
  Promise<{ plan: SwapPlan; reason?: undefined } | { plan?: undefined; reason: NoPlanReason }> {
  const slip = slippageBps(opts);
  const chainId = chainIdOf(network);
  if (chainId === null || !UNISWAP_V3[chainId]) return { reason: 'unsupported' };
  const to = stableToken(chainId, asset);
  if (!to) return { reason: 'unsupported' };
  const io = ioFor(account, chainId, opts);
  const have = await io.balanceOf(to.address, owner);
  if (have >= amount) return { reason: 'already_funded' };
  const amountOut = amount - have;
  const allowed = opts.from?.map((s) => s.toLowerCase());
  let abovePeg = false;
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
    if (!best) continue;
    if (best.quotedIn > pegMax) { if (bal >= best.quotedIn) abovePeg = true; continue; }
    const withSlip = (best.quotedIn * BigInt(10_000 + slip) + 9_999n) / 10_000n;
    const amountInMaximum = withSlip < pegMax ? withSlip : pegMax;
    if (bal < amountInMaximum) continue;
    return { plan: { chainId, from, to, fee: best.fee, amountOut, target: amount, quotedIn: best.quotedIn, amountInMaximum, maxUsd: Number(amountInMaximum) / 10 ** from.decimals, slippageBps: slip } };
  }
  return { reason: abovePeg ? 'price_above_peg' : 'no_source' };
}

/** planSwapOrReason without the reason: the plan, or null. */
export async function planSwap(owner: `0x${string}`, network: string, asset: string, amount: bigint, account: LocalAccount | undefined, opts: AutoSwapOptions = {}): Promise<SwapPlan | null> {
  return (await planSwapOrReason(owner, network, asset, amount, account, opts)).plan ?? null;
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

/** Swaps whose outcome is unknown (broadcast failed or the receipt wait timed out), per wallet and chain, until their deadline has passed. */
const pendingSwaps = new Map<string, { hash: `0x${string}`; deadline: number }>();
const recentSwaps = new Map<string, number[]>();

/** Throws if a swap from this wallet on this chain may still land, or if the wallet has used up its swap attempts for the hour. */
export function checkSwapAllowed(owner: string, chainId: number, opts: AutoSwapOptions): void {
  const limit = maxSwapsOf(opts);
  const k = `${owner.toLowerCase()}:${chainId}`;
  const p = pendingSwaps.get(k);
  const now = Date.now() / 1000;
  if (p && now <= p.deadline + 30) {
    throw new SwapError(`an earlier swap (${p.hash}) may still land until ${new Date(p.deadline * 1000).toISOString()}; retry after that`, 'swap_pending', { sentTxs: [p.hash] });
  }
  if (p) pendingSwaps.delete(k);
  const recent = (recentSwaps.get(owner.toLowerCase()) ?? []).filter((t) => t > Date.now() - 3_600_000);
  recentSwaps.set(owner.toLowerCase(), recent);
  if (recent.length >= limit) throw new SwapError(`this wallet already made ${recent.length} swap attempts in the last hour (autoSwap.maxSwapsPerHour is ${limit})`, 'swap_rate_limited');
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
 * Run a planned swap: exact approval, exact-output swap with a deadline, unused allowance set back to 0. Each
 * transaction is signed locally and its hash recorded before it is broadcast; a broadcast that errors is treated as
 * possibly sent. On any failure after a non-zero approval, approve(0) is always sent (best effort).
 */
export async function executeSwap(plan: SwapPlan, owner: `0x${string}`, account: LocalAccount | undefined,
  opts: AutoSwapOptions & { pollMs?: number; lagTimeoutMs?: number; receiptTimeoutMs?: number } = {}): Promise<SwapResult> {
  const { from, to } = validatePlan(plan, opts);
  const router = UNISWAP_V3[plan.chainId].router;
  const io = ioFor(account, plan.chainId, opts);
  let budget = gasBudgetOf(opts);
  let resetReserve = 0n;
  const step = opts.pollMs ?? 1500;
  const lagMs = opts.lagTimeoutMs ?? 60_000;
  const receiptMs = opts.receiptTimeoutMs ?? RECEIPT_TIMEOUT_MS;
  const approveTxs: `0x${string}`[] = [];
  const sentTxs: `0x${string}`[] = [];
  let swapTx: `0x${string}` | undefined;
  let resetTx: `0x${string}` | undefined;
  let resetError: string | undefined;
  let approvedNonZero = false;
  let counted = false;
  const reserved = new Map<string, bigint>();
  const ownerKey = owner.toLowerCase();
  /** Count the attempt toward maxSwapsPerHour once its first transaction is about to go out. */
  const countAttempt = () => {
    if (counted) return;
    counted = true;
    recentSwaps.set(ownerKey, [...(recentSwaps.get(ownerKey) ?? []), Date.now()]);
  };
  /** Record the hash and take the worst-case cost from the budget BEFORE broadcasting; a broadcast error means "may be sent". */
  const send = async (tx: Sent): Promise<`0x${string}`> => {
    countAttempt();
    sentTxs.push(tx.hash);
    reserved.set(tx.hash, tx.maxCostWei);
    if (budget !== undefined) budget -= tx.maxCostWei;
    try {
      await io.broadcast(tx);
    } catch (e) {
      throw new SwapError(`broadcasting ${tx.hash} failed; it may still have been sent: ${(e as Error)?.message ?? e}`, 'send_unknown');
    }
    return tx.hash;
  };
  /** Wait for a transaction. Nothing is given back when it was cheaper than counted; if it cost more, the extra is counted. */
  const confirm = async (h: `0x${string}`) => {
    const actual = await io.waitFor(h, receiptMs);
    const r = reserved.get(h) ?? 0n;
    if (budget !== undefined && typeof actual === 'bigint' && actual > r) budget -= actual - r;
  };
  const partial = (): Partial<SwapResult> => ({ ...plan, approveTxs: [...approveTxs], sentTxs: [...sentTxs], ...(swapTx ? { swapTx } : {}), ...(resetTx ? { resetTx } : {}), ...(resetError ? { resetError } : {}) });
  /** Set the router's allowance back to 0. After a failure this never trusts a read of 0 (the RPC may be behind). */
  const reset = async (force: boolean) => {
    try {
      if (!force && (await io.allowance(from.address, owner, router)) === 0n) return;
      const room = budget === undefined ? undefined : budget + resetReserve;
      const tx = await io.prepareApprove(from.address, router, 0n, room);
      if (budget !== undefined) { budget += resetReserve; resetReserve = 0n; }
      resetTx = await send(tx);
      await confirm(resetTx);
    } catch (e) {
      resetError = (e as Error)?.message ?? String(e);
    }
  };
  checkSwapAllowed(owner, plan.chainId, opts);
  try {
    const current = await io.allowance(from.address, owner, router);
    if (current !== plan.amountInMaximum) {
      // Tokens like USDT require the allowance to go through 0 before it changes.
      if (current !== 0n) {
        const h = await send(await io.prepareApprove(from.address, router, 0n, budget));
        approveTxs.push(h);
        await confirm(h);
        await until(async () => (await io.allowance(from.address, owner, router)) === 0n, 'the allowance reset', lagMs, step);
      }
      const tx = await io.prepareApprove(from.address, router, plan.amountInMaximum, budget);
      // Hold back room for the reset (about what this approval costs) before sending a non-zero approval.
      if (budget !== undefined) {
        if (budget - tx.maxCostWei < tx.maxCostWei) {
          throw new SwapError(`autoSwap.maxGasNative leaves no room for the approval plus its reset (${2n * tx.maxCostWei} wei needed, ${budget} left)`, 'gas_cap');
        }
        resetReserve = tx.maxCostWei;
        budget -= resetReserve;
      }
      approvedNonZero = true;
      const h = await send(tx);
      approveTxs.push(h);
      await confirm(h);
      await until(async () => (await io.allowance(from.address, owner, router)) === plan.amountInMaximum, 'the approval', lagMs, step);
    } else {
      approvedNonZero = true; // an allowance of exactly this amount is reused, and reset afterwards like our own
    }
    // A load-balanced RPC can show the approval on one node and simulate the swap on another that is still behind,
    // where it fails with STF (the transferFrom failed). Nothing is signed or sent until a simulation passes, so only
    // those pre-send failures are retried; a broadcast is never retried.
    const lagEnd = Date.now() + lagMs;
    let prepared: Sent;
    let deadline: number;
    for (;;) {
      deadline = Math.floor(Date.now() / 1000) + SWAP_DEADLINE_SECONDS; // fresh for each attempt, right before signing
      try {
        prepared = await io.prepareSwap({ tokenIn: from.address, tokenOut: to.address, fee: plan.fee, recipient: owner, amountOut: plan.amountOut, amountInMaximum: plan.amountInMaximum, deadline: BigInt(deadline) }, budget);
        break;
      } catch (e) {
        const se = e as SwapError;
        if (se?.code === 'tx_would_revert' && /\bSTF\b/.test(String(se.message ?? '')) && Date.now() < lagEnd) { await new Promise((r) => setTimeout(r, step)); continue; }
        throw e;
      }
    }
    swapTx = prepared.hash;
    try {
      await send(prepared);
      await confirm(swapTx);
    } catch (e) {
      const code = (e as SwapError)?.code;
      if (code === 'tx_timeout' || code === 'send_unknown') pendingSwaps.set(`${ownerKey}:${plan.chainId}`, { hash: swapTx, deadline });
      throw e;
    }
    // Pay only once the RPC shows the full payment amount.
    await until(async () => (await io.balanceOf(to.address, owner)) >= plan.target, 'the swapped tokens', lagMs, step);
    await reset(false);
    return { ...plan, from, to, approveTxs, swapTx, sentTxs, ...(resetTx ? { resetTx } : {}), ...(resetError ? { resetError } : {}) };
  } catch (e) {
    if (approvedNonZero) await reset(true);
    if (e instanceof SwapError) throw new SwapError(e.message, e.code, partial());
    throw new SwapError(`swap failed: ${(e as Error)?.message ?? e}`, 'swap_failed', partial());
  }
}
