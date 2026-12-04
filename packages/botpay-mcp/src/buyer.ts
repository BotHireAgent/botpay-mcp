// Buyer side: call a paid MCP tool, and if it asks for payment, sign one EIP-3009 transfer authorization
// (no gas, no on-chain transaction from the buyer) and call again with it. The key stays in this process.
// It only ever signs for the stablecoins BotHire settles (a fixed list below), never for whatever a server names.
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getAddress, isAddress, toHex } from 'viem';
import { privateKeyToAccount, type LocalAccount } from 'viem/accounts';
import { META_PAYMENT, META_PAYMENT_RESPONSE, PaymentRequired, SpecAccept } from './core.js';
import { payeeMismatch, resolveAgent, type ResolveOptions, type ResolvedAgent } from './ens.js';
import { executeSwap, hasFunds, planSwapOrReason, SwapError, validateAutoSwapOptions, withWalletLock, type AutoSwapOptions, type SwapPlan, type SwapResult } from './swap.js';
export { resolveAgent, type ResolveOptions, type ResolvedAgent } from './ens.js';
export { SWAP_TOKENS, UNISWAP_V3, SwapError, type AutoSwapOptions, type SwapIO, type SwapParams, type Sent, type SwapPlan, type SwapResult, type StableToken, type NoPlanReason } from './swap.js';

/** The only tokens this helper signs for: BotHire's rails, with their EIP-712 domains and decimals. */
export const KNOWN_RAILS = [
  { rail: 'base:USDC', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', name: 'USD Coin', version: '2', decimals: 6 },
  { rail: 'arbitrum:USDC', network: 'eip155:42161', asset: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', name: 'USD Coin', version: '2', decimals: 6 },
  { rail: 'celo:USDC', network: 'eip155:42220', asset: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', name: 'USDC', version: '2', decimals: 6 },
  { rail: 'celo:USDT', network: 'eip155:42220', asset: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', name: 'Tether USD', version: '1', decimals: 6 },
] as const;
export type KnownRail = (typeof KNOWN_RAILS)[number];

export interface PayOptions {
  /** A viem local account, or a private key (0x…) that is used only to sign here. */
  account?: LocalAccount;
  privateKey?: `0x${string}`;
  /** Preferred rails or networks, in order, e.g. ['celo:USDT', 'base:USDC'] or ['eip155:8453']. */
  prefer?: string[];
  /** Refuse to pay more than this many USD for one call (default 1). */
  maxUsd?: number;
  /** Sign and pay. Without it the helper only returns the quote it would have paid (dry run). */
  pay?: boolean;
  /** How many times to repeat the call with the same payment while it is still confirming or the transport fails (default 3). */
  confirmRetries?: number;
  /** Wait between those repeats (default 20s). */
  retryDelayMs?: number;
  /** A payment signed earlier (e.g. from a failed attempt's error): reuse it instead of signing a new one. */
  payment?: SignedPayment;
  /**
   * The seller's resolved ENS name (from resolveAgent; set automatically for clients from connectByName). When set, only options that pay the
   * address the name publishes for that chain (and a token its payment-preference lists) are signed, and the
   * name's payment preference orders the choice when `prefer` doesn't decide it.
   */
  agent?: ResolvedAgent;
  /**
   * If the wallet doesn't hold the token a tool accepts, swap another dollar stablecoin it holds on the same chain
   * into exactly the missing amount on Uniswap v3, then pay. With it, the helper first picks an accepted option the
   * wallet can already pay, and swaps only when none can. The swap is a normal transaction: the wallet needs a little
   * native gas on that chain. The swap's cost above the price counts toward maxUsd; its gas does not (cap it with
   * `autoSwap.maxGasNative`). Paid calls with autoSwap run one at a time per wallet in this process, so two calls can't
   * both swap or race nonces. Needs `account` or `privateKey`, also for a dry run (it reads the wallet's balances).
   * Without `pay`, it only plans.
   */
  autoSwap?: boolean | AutoSwapOptions;
}

export interface SignedPayment {
  x402Version: 2;
  resource: { url: string };
  accepted: SpecAccept;
  payload: { signature: `0x${string}`; authorization: { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: `0x${string}` } };
}

export interface PayResult {
  result: any;
  paid: boolean;
  quote?: SpecAccept & { rail: string };
  payment?: SignedPayment;
  receipt?: { success: boolean; transaction?: string; network: string; payer: string; replayed?: boolean };
  /** The Uniswap swap planned (dry run) or made before paying, when autoSwap was needed. */
  swap?: SwapPlan | SwapResult;
}

/** Thrown after a payment was signed: carries the payment so it can be retried instead of paying again. */
export class BotPayError extends Error {
  constructor(message: string, readonly payment?: SignedPayment, readonly quote?: PayResult['quote'], readonly code?: string, readonly swap?: Partial<SwapResult>) {
    super(message);
    this.name = 'BotPayError';
  }
}

const TRANSFER_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** The PaymentRequired object in a tool result, if the result is one. */
export function readPaymentRequired(result: any): PaymentRequired | null {
  if (!result?.isError) return null;
  const sc = result.structuredContent ?? result._meta?.['x402/error'];
  if (sc && Array.isArray(sc.accepts) && sc.accepts.length) return sc as PaymentRequired;
  for (const c of result.content ?? []) {
    if (c?.type !== 'text') continue;
    try {
      const t = JSON.parse(c.text ?? '');
      if (t && Array.isArray(t.accepts) && t.accepts.length) return t as PaymentRequired;
    } catch { /* not JSON */ }
  }
  return null;
}

/** Match a server's payment option to a known rail (network + token address + EIP-712 domain). */
export function knownRail(a: { network?: string; asset?: string; extra?: { name?: unknown; version?: unknown } }): KnownRail | null {
  if (!a?.asset || !isAddress(a.asset)) return null;
  const k = KNOWN_RAILS.find((r) => r.network === a.network && r.asset.toLowerCase() === String(a.asset).toLowerCase());
  if (!k) return null;
  if (a.extra?.name !== k.name || a.extra?.version !== k.version) return null;
  return k;
}

/** Usable options, best first: `prefer`, then the name's payment preference, then the server's order. */
function rankAccepts(accepts: SpecAccept[], prefer: string[] | undefined, agent?: ResolvedAgent): (SpecAccept & { rail: string })[] {
  let usable = accepts
    .filter((a) => a?.scheme === 'exact' && isAddress(String(a.payTo)))
    .map((a) => ({ a, k: knownRail(a) }))
    .filter((x): x is { a: SpecAccept; k: KnownRail } => !!x.k)
    .map(({ a, k }) => ({ ...a, asset: k.asset as `0x${string}`, payTo: getAddress(a.payTo), rail: k.rail }));
  if (!usable.length) throw new BotPayError('botpay-mcp: the tool offers no payment option this helper will sign (BotHire USDC/USDT rails only)');
  if (agent) {
    const reasons = usable.map((a) => payeeMismatch(agent, a));
    const matching = usable.filter((_, i) => !reasons[i]);
    if (!matching.length) throw new BotPayError(`botpay-mcp: no payment option matches ${agent.name} (${reasons[0]})`, undefined, undefined, 'payee_mismatch');
    usable = matching;
  }
  const ranked: (SpecAccept & { rail: string })[] = [];
  const add = (a: (typeof usable)[number] | undefined) => { if (a && !ranked.includes(a)) ranked.push(a); };
  for (const p of prefer || []) for (const a of usable) if (a.rail === p || a.network === p) add(a);
  for (const p of agent?.paymentPreference ?? []) {
    for (const a of usable) if (a.network === `eip155:${p.chainId}` && a.asset.toLowerCase() === p.token.toLowerCase()) add(a);
  }
  for (const a of usable) add(a);
  return ranked;
}

function chooseAccept(accepts: SpecAccept[], prefer: string[] | undefined, agent?: ResolvedAgent): SpecAccept & { rail: string } {
  return rankAccepts(accepts, prefer, agent)[0];
}

/**
 * autoSwap: the first ranked option the wallet can already pay; else the first one a stablecoin swap can fund.
 * Returns the option and, when needed, the swap plan. An RPC failure on one option's chain doesn't stop the others;
 * it is reported only when no option could be funded.
 */
async function fundedChoice(ranked: (SpecAccept & { rail: string; usd: number })[], owner: `0x${string}`, account: LocalAccount | undefined, swapOpts: AutoSwapOptions, max: number):
  Promise<{ quote: SpecAccept & { rail: string }; plan?: SwapPlan; total?: number; overBudget?: boolean } | { none: 'insufficient_funds' | 'price_above_peg'; error?: unknown }> {
  let error: unknown;
  for (const a of ranked) {
    try {
      if (await hasFunds(owner, a.network, a.asset, BigInt(a.amount), account, swapOpts)) return { quote: a };
    } catch (e) { error ??= e; }
  }
  let over: { quote: SpecAccept & { rail: string }; plan: SwapPlan; total: number; overBudget: true } | null = null;
  let abovePeg = false;
  for (const a of ranked) {
    let r: Awaited<ReturnType<typeof planSwapOrReason>>;
    try {
      r = await planSwapOrReason(owner, a.network, a.asset, BigInt(a.amount), account, swapOpts);
    } catch (e) {
      if ((e as SwapError)?.code === 'bad_option') throw e;
      error ??= e;
      continue;
    }
    if (!r.plan) { if (r.reason === 'price_above_peg') abovePeg = true; continue; }
    const plan = r.plan;
    // The swap's cost above the payment counts toward maxUsd.
    const total = a.usd + Math.max(0, plan.maxUsd - Number(plan.amountOut) / 10 ** plan.to.decimals);
    if (total <= max) return { quote: a, plan, total };
    over ??= { quote: a, plan, total, overBudget: true };
  }
  if (over) return over;
  return { none: abovePeg ? 'price_above_peg' : 'insufficient_funds', ...(error !== undefined ? { error } : {}) };
}

/** USD value of an option, or null when its amount is malformed (such options are skipped under autoSwap). */
function usdOrNull(a: SpecAccept & { rail: string }): number | null {
  try { return usdOf(a); } catch { return null; }
}

/** USD value of an option, using the token's real decimals; throws on a malformed amount. */
function usdOf(a: SpecAccept & { rail: string }): number {
  const k = KNOWN_RAILS.find((r) => r.rail === a.rail)!;
  if (!/^[1-9]\d{0,17}$/.test(String(a.amount))) throw new BotPayError(`botpay-mcp: malformed amount ${a.amount}`);
  return Number(BigInt(a.amount)) / 10 ** k.decimals;
}

/** Sign the payment for one option, in the x402 v2 PaymentPayload shape the spec puts in `_meta["x402/payment"]`. */
export async function signPayment(account: LocalAccount, accept: SpecAccept, resourceUrl: string): Promise<SignedPayment> {
  const k = knownRail(accept);
  if (!k) throw new BotPayError('botpay-mcp: refusing to sign for an unknown token or domain');
  const chainId = Number(k.network.split(':')[1]);
  const value = BigInt(accept.amount);
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.min(Math.max(accept.maxTimeoutSeconds ?? 600, 120), 600);
  const nonce = toHex(randomBytes(32));
  const to = getAddress(accept.payTo);
  const signature = await account.signTypedData({
    domain: { name: k.name, version: k.version, chainId, verifyingContract: k.asset as `0x${string}` },
    types: TRANSFER_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: { from: account.address, to, value, validAfter: 0n, validBefore: BigInt(now + ttl), nonce },
  });
  return {
    x402Version: 2,
    resource: { url: resourceUrl },
    accepted: { scheme: 'exact', network: k.network, amount: value.toString(), asset: k.asset as `0x${string}`, payTo: to, maxTimeoutSeconds: ttl, extra: { name: k.name, version: k.version } },
    payload: { signature, authorization: { from: account.address, to, value: value.toString(), validAfter: '0', validBefore: String(now + ttl), nonce } },
  };
}

/**
 * Call a tool; if it needs payment, pay it (with `pay: true`) and call again. Returns the tool result and the
 * settlement receipt. Without `pay` it returns the quote it would have paid. Once a payment is signed it is
 * reused for every retry (never a second signature), and any error thrown afterwards carries it.
 */
export async function payAndCall(client: Client, name: string, args: Record<string, unknown>, opts: PayOptions = {}): Promise<PayResult> {
  const bound = boundAgentOf(client);
  if (bound && opts.agent && opts.agent.name !== bound.name) throw new BotPayError(`botpay-mcp: this client was connected to ${bound.name}, not ${opts.agent.name}`);
  opts = { ...opts, agent: bound ?? opts.agent }; // the binding wins: it is what the client actually connected to
  const max = opts.maxUsd ?? 1;
  if (!Number.isFinite(max) || max <= 0) throw new BotPayError('botpay-mcp: maxUsd must be a positive number');

  let payment = opts.payment;
  let quote: PayResult['quote'];
  if (!payment) {
    const first: any = await client.callTool({ name, arguments: args });
    const pr = readPaymentRequired(first);
    if (!pr) return { result: first, paid: false };
    if (opts.autoSwap) {
      const account = opts.account ?? (opts.privateKey ? privateKeyToAccount(opts.privateKey) : undefined);
      if (!account) throw new BotPayError('botpay-mcp: autoSwap needs account or privateKey (it reads the wallet balances)', undefined, undefined, 'no_account');
      const swapOpts: AutoSwapOptions = opts.autoSwap === true ? {} : opts.autoSwap;
      try { validateAutoSwapOptions(swapOpts); } catch (e) { throw new BotPayError(`botpay-mcp: ${(e as Error).message}`, undefined, undefined, 'bad_option'); }
      const ranked = rankAccepts(pr.accepts, opts.prefer, opts.agent)
        .map((a) => ({ ...a, usd: usdOrNull(a) }))
        .filter((a): a is SpecAccept & { rail: string; usd: number } => a.usd !== null);
      if (!ranked.length) throw new BotPayError(`botpay-mcp: ${name} offers no payment option with a valid amount`);
      const affordable = ranked.filter((a) => a.usd <= max);
      if (!affordable.length) throw new BotPayError(`botpay-mcp: ${name} costs $${ranked[0].usd}, above maxUsd ($${max})`, undefined, stripUsd(ranked[0]));
      const run = async (): Promise<PayResult | { quote: SpecAccept & { rail: string }; swapDone?: SwapResult; account: LocalAccount }> => {
        let funded: Awaited<ReturnType<typeof fundedChoice>>;
        try {
          funded = await fundedChoice(affordable, account.address, account, swapOpts, max);
        } catch (e) {
          throw new BotPayError(`botpay-mcp: ${(e as Error)?.message ?? e}`, undefined, stripUsd(affordable[0]), (e as SwapError)?.code ?? 'swap_unavailable');
        }
        if ('none' in funded) {
          if (funded.error !== undefined) {
            const e = funded.error as SwapError;
            throw new BotPayError(`botpay-mcp: could not check balances or quote a swap: ${e?.message ?? e}`, undefined, stripUsd(affordable[0]), e?.code ?? 'swap_unavailable');
          }
          if (funded.none === 'price_above_peg') {
            throw new BotPayError(`botpay-mcp: the wallet could swap into a token ${name} accepts, but every quote is above the peg plus the slippage cap; not swapping`, undefined, stripUsd(affordable[0]), 'price_above_peg');
          }
          throw new BotPayError(`botpay-mcp: the wallet can't pay ${name}: it holds neither an accepted token nor a stablecoin that can be swapped into one`, undefined, stripUsd(affordable[0]), 'insufficient_funds');
        }
        const q = stripUsd(funded.quote);
        if (funded.overBudget) throw new BotPayError(`botpay-mcp: ${name} plus the swap could cost up to $${funded.total!.toFixed(6)}, above maxUsd ($${max})`, undefined, q, undefined, funded.plan);
        if (!opts.pay) return { result: first, paid: false, quote: q, ...(funded.plan ? { swap: funded.plan } : {}) };
        let swapDone: SwapResult | undefined;
        if (funded.plan) {
          try {
            swapDone = await executeSwap(funded.plan, account.address, account, swapOpts);
          } catch (e) {
            const se = e as SwapError;
            throw new BotPayError(`botpay-mcp: the swap before paying ${name} failed (${se.code ?? 'swap_failed'}): ${se.message}`, undefined, q, se.code ?? 'swap_failed', se.partial ?? funded.plan);
          }
        }
        return { quote: q, swapDone, account };
      };
      if (!opts.pay) return (await run()) as PayResult;
      // Hold the wallet lock through the payment, so a second call can't count the same balance or race the swap.
      return withWalletLock(account.address, async () => {
        const r = (await run()) as { quote: SpecAccept & { rail: string }; swapDone?: SwapResult; account: LocalAccount };
        let signed: SignedPayment;
        try {
          signed = await signPayment(r.account, r.quote, pr.resource?.url ?? `mcp://tool/${name}`);
        } catch (e) {
          throw new BotPayError(`botpay-mcp: could not sign the payment after the swap: ${(e as Error)?.message ?? e}`, undefined, r.quote, 'sign_failed', r.swapDone);
        }
        return finishPaid(client, name, args, opts, signed, r.quote, r.swapDone);
      });
    }
    quote = chooseAccept(pr.accepts, opts.prefer, opts.agent);
    const usd = usdOf(quote);
    if (!(usd <= max)) throw new BotPayError(`botpay-mcp: ${name} costs $${usd}, above maxUsd ($${max})`, undefined, quote);
    if (!opts.pay) return { result: first, paid: false, quote };
    const account = opts.account ?? (opts.privateKey ? privateKeyToAccount(opts.privateKey) : undefined);
    if (!account) throw new BotPayError('botpay-mcp: pass account or privateKey to pay', undefined, quote);
    payment = await signPayment(account, quote, pr.resource?.url ?? `mcp://tool/${name}`);
  } else {
    const k = knownRail(payment.accepted);
    if (!k) throw new BotPayError('botpay-mcp: the given payment is not for a known rail', payment);
    quote = { ...payment.accepted, rail: k.rail };
    // The signed authorization is what moves money: it must match the option it claims to pay.
    const auth = payment.payload?.authorization;
    if (!auth || String(auth.value) !== String(payment.accepted.amount) || !isAddress(String(auth.to)) || !isAddress(String(payment.accepted.payTo))
      || getAddress(auth.to) !== getAddress(payment.accepted.payTo)) {
      throw new BotPayError("botpay-mcp: the given payment's signed amount or payee does not match its payment option", payment, quote);
    }
    if (!(usdOf(quote) <= max)) throw new BotPayError(`botpay-mcp: the given payment is above maxUsd ($${max})`, payment, quote);
    const mismatch = opts.agent && payeeMismatch(opts.agent, payment.accepted);
    if (mismatch) throw new BotPayError(`botpay-mcp: the given payment does not match ${opts.agent!.name}: ${mismatch}`, payment, quote, 'payee_mismatch');
  }

  return finishPaid(client, name, args, opts, payment!, quote!, undefined);
}

/** Call the tool with a signed payment, repeating with the same payment while it confirms or the transport fails. */
async function finishPaid(client: Client, name: string, args: Record<string, unknown>, opts: PayOptions, payment: SignedPayment,
  quote: SpecAccept & { rail: string }, swapDone: SwapResult | undefined): Promise<PayResult> {
  const retries = opts.confirmRetries ?? 3;
  const delay = opts.retryDelayMs ?? 20_000;
  const call = () => client.callTool({ name, arguments: args, _meta: { [META_PAYMENT]: payment } } as any);
  let result: any;
  let lastError: unknown;
  for (let i = 0; i <= retries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delay));
    try {
      result = await call();
      lastError = undefined;
    } catch (e) {
      // Transport error after signing: the payment may have settled, so retry with the SAME payment.
      lastError = e;
      continue;
    }
    const again = readPaymentRequired(result);
    if (!again || again.code !== 'still_confirming') break;
  }
  if (lastError !== undefined) {
    throw new BotPayError(`botpay-mcp: could not complete the paid call to ${name}: ${(lastError as Error)?.message ?? lastError}. Retry with opts.payment to avoid paying twice.`, payment, quote, undefined, swapDone);
  }
  const failed = readPaymentRequired(result);
  if (failed) {
    throw new BotPayError(`botpay-mcp: payment for ${name} was not accepted (${failed.code || 'error'}): ${failed.error}`, payment, quote, failed.code, swapDone);
  }
  return { result, paid: true, quote, payment, receipt: result?._meta?.[META_PAYMENT_RESPONSE], ...(swapDone ? { swap: swapDone } : {}) };
}

/** The option without the helper's `usd` field. */
function stripUsd(a: SpecAccept & { rail: string; usd?: number | null }): SpecAccept & { rail: string } {
  const { usd, ...rest } = a;
  void usd;
  return rest;
}

/**
 * Clients made by connectByName, with the agent they were resolved for: payAndCall always checks the payee. Kept in
 * a WeakMap and, as a backstop for proxies or prototype copies of the client, on a non-writable symbol property.
 */
const boundAgents = new WeakMap<object, ResolvedAgent>();
const BOUND = Symbol.for('botpay-mcp/bound-agent');
function boundAgentOf(client: object): ResolvedAgent | undefined {
  return boundAgents.get(client) ?? ((client as any)?.[BOUND] as ResolvedAgent | undefined);
}

/**
 * Bind a client to an agent's resolved name: from then on payAndCall on that client pays only the wallet the name
 * publishes. connectByName does this for you; use it when you build the transport yourself.
 */
export function bindAgent(client: Client, agent: ResolvedAgent): void {
  const prev = boundAgentOf(client);
  if (prev && prev !== agent) throw new BotPayError(`botpay-mcp: this client is already bound to ${prev.name}`);
  if (prev) return;
  boundAgents.set(client, agent);
  try { Object.defineProperty(client, BOUND, { value: agent, writable: false, configurable: false, enumerable: false }); } catch { /* frozen client: WeakMap only */ }
}

export interface ConnectByNameOptions extends ResolveOptions {
  /** Client name/version sent to the server (default botpay-mcp-buyer). */
  clientInfo?: { name: string; version: string };
}

/**
 * Resolve an agent's ENS name and connect to the MCP endpoint it publishes (ENSIP-26 `agent-endpoint[mcp]`).
 * payAndCall on the returned client pays only the wallet the name publishes for that chain (payee_mismatch otherwise).
 */
export async function connectByName(ensName: string, opts: ConnectByNameOptions = {}): Promise<{ client: Client; agent: ResolvedAgent }> {
  const agent = await resolveAgent(ensName, opts);
  if (!agent.mcp) throw new BotPayError(`botpay-mcp: ${agent.name} publishes no https agent-endpoint[mcp] record`);
  const client = new Client(opts.clientInfo ?? { name: 'botpay-mcp-buyer', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(agent.mcp)));
  bindAgent(client, agent);
  return { client, agent };
}
