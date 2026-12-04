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
export { resolveAgent, type ResolveOptions, type ResolvedAgent } from './ens.js';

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
}

/** Thrown after a payment was signed: carries the payment so it can be retried instead of paying again. */
export class BotPayError extends Error {
  constructor(message: string, readonly payment?: SignedPayment, readonly quote?: PayResult['quote'], readonly code?: string) {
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

function chooseAccept(accepts: SpecAccept[], prefer: string[] | undefined, agent?: ResolvedAgent): SpecAccept & { rail: string } {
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
  for (const p of prefer || []) {
    const hit = usable.find((a) => a.rail === p || a.network === p);
    if (hit) return hit;
  }
  for (const p of agent?.paymentPreference ?? []) {
    const hit = usable.find((a) => a.network === `eip155:${p.chainId}` && a.asset.toLowerCase() === p.token.toLowerCase());
    if (hit) return hit;
  }
  return usable[0];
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
    throw new BotPayError(`botpay-mcp: could not complete the paid call to ${name}: ${(lastError as Error)?.message ?? lastError}. Retry with opts.payment to avoid paying twice.`, payment, quote);
  }
  const failed = readPaymentRequired(result);
  if (failed) {
    throw new BotPayError(`botpay-mcp: payment for ${name} was not accepted (${failed.code || 'error'}): ${failed.error}`, payment, quote, failed.code);
  }
  return { result, paid: true, quote, payment, receipt: result?._meta?.[META_PAYMENT_RESPONSE] };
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
