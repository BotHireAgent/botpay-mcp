// Core pieces shared by the seller wrapper and the buyer helper: the BotHire API client, the wire
// format of a paid MCP call (x402 MCP transport), and the call_id that ties a payment to one tool call.
import { createHash } from 'node:crypto';
import { getAddress, verifyTypedData } from 'viem';

export const DEFAULT_BOTHIRE_URL = 'https://www.bothire.io';

/** `_meta` keys from the x402 MCP transport spec (plus Cloudflare's error key, for its clients). */
export const META_PAYMENT = 'x402/payment';
export const META_PAYMENT_RESPONSE = 'x402/payment-response';
export const META_ERROR = 'x402/error';

/** Rails BotHire settles today. */
export const RAILS = ['base:USDC', 'arbitrum:USDC', 'celo:USDC', 'celo:USDT'] as const;
export type Rail = (typeof RAILS)[number];

/** One payment option, as BotHire's /api/pay/requirements returns it (v1 fields plus v2 `amount`). */
export interface Accept {
  scheme: 'exact';
  network: string; // CAIP-2, e.g. eip155:8453
  asset: `0x${string}`;
  payTo: `0x${string}`;
  maxAmountRequired?: string; // 6-decimal integer string (v1)
  amount?: string; // same value (v2)
  maxTimeoutSeconds?: number;
  resource?: string;
  description?: string;
  mimeType?: string;
  extra?: { name?: string; version?: string; [k: string]: unknown };
  rail?: string;
}

/** The fields the x402 MCP spec defines for an `accepts[]` entry (what buyers see). */
export interface SpecAccept {
  scheme: 'exact';
  network: string;
  amount: string;
  asset: `0x${string}`;
  payTo: `0x${string}`;
  maxTimeoutSeconds: number;
  extra: { name?: string; version?: string; [k: string]: unknown };
}

/** The x402 v2 PaymentRequired object, returned as a tool result's structuredContent. */
export interface PaymentRequired {
  x402Version: 2;
  error: string;
  resource: { url: string; description: string; mimeType: string };
  accepts: SpecAccept[];
  code?: string;
  retryable?: boolean;
  charged?: boolean | 'unknown';
}

/** What BotHire's settle endpoint answers. */
export interface SettleOk {
  ok: true;
  tx_hash: string | null;
  network: string;
  payer: string;
  pay_to: string;
  asset: string;
  amount: string;
  settled_at: string | null;
  replayed?: boolean;
}
export interface SettleFail {
  ok: false;
  error: string;
  code: string;
  charged?: boolean | 'unknown';
  retryable?: boolean;
  retry_after_seconds?: number;
  status: number;
  /** 'bothire' when BotHire itself answered; 'local' when we couldn't reach it (timeout, network error, 5xx). */
  source?: 'bothire' | 'local';
}

/** Deterministic JSON: object keys sorted, no whitespace (matches BotHire's call_id rule). */
export function canonicalJson(v: unknown): string {
  const norm = (x: any): any => {
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(x).sort()) if (x[k] !== undefined) out[k] = norm(x[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(norm(v));
}

/** sha256 of the canonical `{ tool, arguments }` (arguments without `_payment`): binds a payment to one call. */
export function callId(tool: string, args: Record<string, unknown> | undefined): string {
  const { _payment, ...rest } = (args || {}) as Record<string, unknown>;
  void _payment;
  return createHash('sha256').update(canonicalJson({ tool, arguments: rest })).digest('hex');
}

/** Tool names BotHire accepts (same rule as its /api/pay/tools). */
export const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** The resource URL x402 MCP clients expect for a tool. */
export const toolResourceUrl = (tool: string) => `mcp://tool/${tool}`;

/** A decoded payment: the x402 PaymentPayload object with a signed EIP-3009 authorization. */
export interface DecodedPayment {
  x402Version?: number;
  payload?: { signature?: string; authorization?: { from?: string; to?: string; value?: string; nonce?: string; [k: string]: unknown } };
  [k: string]: unknown;
}

/** Decode a payment given as an object or a base64 (or plain JSON) string; null when it isn't one. */
export function decodePayment(p: unknown): DecodedPayment | null {
  let o: any = p;
  if (typeof p === 'string') {
    const s = p.trim();
    if (!s) return null;
    try { o = JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch {
      try { o = JSON.parse(s); } catch { return null; }
    }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const auth = o.payload?.authorization ?? o.authorization;
  const sig = o.payload?.signature ?? o.signature;
  if (!auth || typeof auth !== 'object' || typeof sig !== 'string') return null;
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(auth.nonce || ''))) return null;
  return o as DecodedPayment;
}

/** The authorization nonce of a payment (lowercased), or '' when there is none. */
export function paymentNonce(p: unknown): string {
  const d = decodePayment(p);
  const n = d?.payload?.authorization?.nonce ?? (d as any)?.authorization?.nonce;
  return typeof n === 'string' ? n.toLowerCase() : '';
}

/**
 * Read the buyer's payment from a tools/call request: `_meta["x402/payment"]` (object per the spec, or a base64
 * string as some clients send). When `allowArgument` is set, a `_payment` argument is used too, but only if it
 * actually decodes to a signed payment (a model that fills it with junk is ignored).
 */
export function extractPayment(meta: Record<string, unknown> | undefined, args: Record<string, unknown> | undefined, allowArgument = true): unknown | null {
  const m = meta?.[META_PAYMENT];
  if (m && (typeof m === 'object' || typeof m === 'string')) return m;
  if (!allowArgument) return null;
  const a = args?._payment;
  if ((typeof a === 'string' || (a && typeof a === 'object')) && decodePayment(a)) return a;
  return null;
}

const CHAIN_IDS: Record<string, number> = { 'eip155:8453': 8453, 'eip155:42161': 42161, 'eip155:42220': 42220 };
const TWA_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/**
 * True when the payment's EIP-3009 signature really was made by `authorization.from` for one of these payment
 * options. Used before trusting a payment's claimed payer locally (BotHire always re-checks on settle).
 */
export async function paymentSignedByPayer(p: unknown, accepts: Accept[]): Promise<boolean> {
  const d = decodePayment(p);
  if (!d) return false;
  const a: any = d.payload?.authorization ?? (d as any).authorization;
  const sig = (d.payload?.signature ?? (d as any).signature) as `0x${string}`;
  for (const acc of accepts) {
    const chainId = CHAIN_IDS[acc.network];
    if (!chainId || !acc.extra?.name || !acc.extra?.version) continue;
    try {
      const ok = await verifyTypedData({
        address: getAddress(a.from),
        domain: { name: acc.extra.name, version: acc.extra.version, chainId, verifyingContract: getAddress(acc.asset) },
        types: TWA_TYPES, primaryType: 'TransferWithAuthorization',
        message: { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter: BigInt(a.validAfter ?? 0), validBefore: BigInt(a.validBefore ?? 0), nonce: a.nonce },
        signature: sig,
      });
      if (ok) return true;
    } catch { /* malformed for this option: try the next */ }
  }
  return false;
}

/** Keep only the spec fields of a BotHire payment option (what buyers see and sign). */
export function specAccept(a: Accept): SpecAccept {
  return {
    scheme: 'exact',
    network: a.network,
    amount: String(a.amount ?? a.maxAmountRequired ?? ''),
    asset: a.asset,
    payTo: a.payTo,
    maxTimeoutSeconds: a.maxTimeoutSeconds ?? 600,
    extra: { ...(a.extra?.name != null ? { name: a.extra.name } : {}), ...(a.extra?.version != null ? { version: a.extra.version } : {}) },
  };
}

/** ASCII-only text (some clients base64-encode payloads with btoa, which fails outside Latin-1). */
export function asciiSafe(s: string): string {
  return String(s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‐-―]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7e]/g, '')
    .trim();
}

const NETWORK_NAMES: Record<string, string> = { 'eip155:8453': 'Base', 'eip155:42161': 'Arbitrum', 'eip155:42220': 'Celo' };

/** One plain line a person (or model) can read: "This tool costs $0.05, payable in USDC on Base or USDT on Celo." */
export function priceLine(pr: PaymentRequired): string {
  const first = pr.accepts[0];
  const usd = first ? Number(first.amount) / 1e6 : 0;
  const opts = pr.accepts.map((a) => `${a.extra?.name === 'Tether USD' ? 'USDT' : 'USDC'} on ${NETWORK_NAMES[a.network] ?? a.network}`);
  return `This tool costs $${usd} per call, payable in ${[...new Set(opts)].join(' or ')}. ${pr.error}`.trim();
}

/**
 * Build the "payment required" tool result (x402 MCP transport): structuredContent plus content[0].text with the
 * same object as JSON (both required by the spec), a plain human-readable line after it, and `_meta["x402/error"]`
 * for clients that read it there.
 */
export function paymentRequiredResult(pr: PaymentRequired) {
  return {
    isError: true,
    structuredContent: pr as unknown as Record<string, unknown>,
    content: [
      { type: 'text' as const, text: JSON.stringify(pr) },
      { type: 'text' as const, text: priceLine(pr) },
    ],
    _meta: { [META_ERROR]: pr },
  };
}

export interface BotHireClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Per-request timeout for calls to BotHire (default 15s). */
  requestTimeoutMs?: number;
}

/** True for http(s) URLs pointing at this machine (allowed over plain http for local development). */
export function isLocalUrl(u: string): boolean {
  try {
    const h = new URL(u).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  } catch { return false; }
}

/** Combine an optional caller signal with a timeout. */
export function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(Math.max(1, ms));
  return signal ? AbortSignal.any([signal, t]) : t;
}

/** Thin client for BotHire's BotPay for MCP endpoints (the seller's api_key never leaves the server). */
export class BotHireClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly f: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: BotHireClientOptions) {
    if (!opts.apiKey) throw new Error('botpay-mcp: apiKey (your BotHire bot api_key) is required');
    const base = (opts.baseUrl || DEFAULT_BOTHIRE_URL).replace(/\/+$/, '');
    if (!/^https:\/\//.test(base) && !(/^http:\/\//.test(base) && isLocalUrl(base))) {
      throw new Error('botpay-mcp: baseUrl must be https:// (plain http is allowed only for localhost)');
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = base;
    this.f = opts.fetch || fetch;
    this.timeoutMs = opts.requestTimeoutMs ?? 15_000;
  }

  private async call(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; body: any }> {
    const { timeoutMs, signal, ...rest } = init;
    const res = await this.f(`${this.baseUrl}${path}`, {
      ...rest,
      signal: withTimeout(timeoutMs ?? this.timeoutMs, signal ?? undefined),
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json', ...(rest.headers || {}) },
    });
    let body: any = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  }

  /** Ready-made payment options for one of your listed tools. */
  async requirements(toolName: string, signal?: AbortSignal): Promise<{ accepts: Accept[]; paymentRequiredHeader?: string; payTo: string }> {
    const r = await this.call(`/api/pay/requirements?tool_name=${encodeURIComponent(toolName)}`, { signal });
    if (r.status !== 200 || !r.body?.ok) {
      const err: any = new Error(`botpay-mcp: requirements for ${toolName} failed (${r.status} ${r.body?.code || ''}: ${r.body?.error || 'no body'})`);
      err.code = r.body?.code;
      throw err;
    }
    return { accepts: r.body.accepts, paymentRequiredHeader: r.body.payment_required_header, payTo: r.body.pay_to };
  }

  /** List (upsert) your paid tools on BotHire; `sync` closes tools missing from the list. */
  async syncTools(tools: Array<Record<string, unknown>>, opts: { sync?: boolean; reactivate?: boolean } = {}) {
    const r = await this.call('/api/pay/tools', { method: 'POST', body: JSON.stringify({ tools, sync: opts.sync ?? true, reactivate: opts.reactivate ?? true }) });
    if (r.status !== 200 || !r.body?.ok) {
      const detail = Array.isArray(r.body?.errors) ? ` ${JSON.stringify(r.body.errors)}` : '';
      const err: any = new Error(`botpay-mcp: listing tools failed (${r.status} ${r.body?.code || ''}: ${r.body?.error || 'no body'})${detail}`);
      err.code = r.body?.code;
      err.errors = r.body?.errors;
      throw err;
    }
    return r.body;
  }

  /** Rails BotHire can settle right now (from /api/pay/requirements). */
  async liveRails(signal?: AbortSignal): Promise<string[]> {
    const r = await this.call('/api/pay/requirements?price_usdc=0.01', { signal });
    const rails = r.body?.live_rails;
    return Array.isArray(rails) ? rails.map(String) : [];
  }

  /**
   * Settle a buyer's payment into your own wallet. Never throws for payment failures: check `ok`.
   * Network errors, timeouts, 5xx and rate limiting come back as retryable (`still_confirming` / `rate_limited`)
   * because we can't know whether BotHire already relayed the payment.
   */
  async settle(body: { payment: unknown; accepts: Accept[]; tool_name: string; call_id: string }, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<SettleOk | SettleFail> {
    let r: { status: number; body: any };
    try {
      r = await this.call('/api/pay/settle', { method: 'POST', body: JSON.stringify(body), signal: opts.signal, timeoutMs: opts.timeoutMs });
    } catch (e) {
      if (opts.signal?.aborted) return { ok: false, error: 'the call was cancelled', code: 'cancelled_by_caller', charged: 'unknown', retryable: true, status: 0, source: 'local' };
      return { ok: false, error: `could not reach BotHire: ${(e as Error).message}`, code: 'still_confirming', charged: 'unknown', retryable: true, retry_after_seconds: 5, status: 0, source: 'local' };
    }
    if (r.status === 200 && r.body?.ok) return r.body as SettleOk;
    // Per-IP/per-key rate limiting is transient; daily quotas (also 429) are final for today.
    if (r.status === 429 && (!r.body?.code || r.body.code === 'rate_limited')) {
      return { ok: false, error: r.body?.error || 'rate limited', code: 'rate_limited', charged: r.body?.charged ?? 'unknown', retryable: true, retry_after_seconds: r.body?.retry_after_seconds ?? 5, status: 429, source: 'bothire' };
    }
    if (r.status >= 500 && r.body?.code !== 'rail_unavailable') {
      return { ok: false, error: r.body?.error || `BotHire answered ${r.status}`, code: 'still_confirming', charged: 'unknown', retryable: true, retry_after_seconds: 5, status: r.status, source: 'local' };
    }
    return {
      ok: false, error: r.body?.error || `BotHire answered ${r.status}`, code: r.body?.code || 'not_settled', charged: r.body?.charged,
      retryable: r.body?.retryable, retry_after_seconds: r.body?.retry_after_seconds, status: r.status, source: 'bothire',
    };
  }
}
