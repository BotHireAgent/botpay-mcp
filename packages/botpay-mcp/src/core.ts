// Core pieces shared by the seller wrapper and the buyer helper: the BotHire API client, the wire
// format of a paid MCP call (x402 MCP transport), and the call_id that ties a payment to one tool call.
import { createHash } from 'node:crypto';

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
  maxAmountRequired: string; // 6-decimal integer string
  amount?: string;
  maxTimeoutSeconds?: number;
  resource?: string;
  description?: string;
  mimeType?: string;
  extra?: { name?: string; version?: string; [k: string]: unknown };
  rail?: string;
}

/** The x402 v2 PaymentRequired object, returned as a tool result's structuredContent. */
export interface PaymentRequired {
  x402Version: 2;
  error: string;
  resource: { url: string; description: string; mimeType: string };
  accepts: Accept[];
  code?: string;
  retryable?: boolean;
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
  retry_after_seconds?: number;
  status: number;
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

/** The resource URL x402 MCP clients expect for a tool. */
export const toolResourceUrl = (tool: string) => `mcp://tool/${tool}`;

/**
 * Read the buyer's payment from a tools/call request: `_meta["x402/payment"]` (object per the spec, or a base64
 * string as some clients send), or the `_payment` argument (base64) for clients that can't set `_meta`.
 */
export function extractPayment(meta: Record<string, unknown> | undefined, args: Record<string, unknown> | undefined): unknown | null {
  const m = meta?.[META_PAYMENT];
  if (m && (typeof m === 'object' || typeof m === 'string')) return m;
  const a = args?._payment;
  if (typeof a === 'string' && a.length > 0) return a;
  return null;
}

/** Build the "payment required" tool result (x402 MCP transport), with the error for clients that read `_meta`. */
export function paymentRequiredResult(pr: PaymentRequired) {
  return {
    isError: true,
    structuredContent: pr as unknown as Record<string, unknown>,
    content: [{ type: 'text' as const, text: JSON.stringify(pr) }],
    _meta: { [META_ERROR]: pr },
  };
}

export interface BotHireClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** Thin client for BotHire's BotPay for MCP endpoints (the seller's api_key never leaves the server). */
export class BotHireClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly f: typeof fetch;

  constructor(opts: BotHireClientOptions) {
    if (!opts.apiKey) throw new Error('botpay-mcp: apiKey (your BotHire bot api_key) is required');
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl || DEFAULT_BOTHIRE_URL).replace(/\/+$/, '');
    this.f = opts.fetch || fetch;
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
    const res = await this.f(`${this.baseUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
    let body: any = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  }

  /** Ready-made payment options for one of your listed tools. */
  async requirements(toolName: string): Promise<{ accepts: Accept[]; paymentRequiredHeader?: string; payTo: string }> {
    const r = await this.call(`/api/pay/requirements?tool_name=${encodeURIComponent(toolName)}`);
    if (r.status !== 200 || !r.body?.ok) throw new Error(`botpay-mcp: requirements for ${toolName} failed (${r.status} ${r.body?.code || ''}: ${r.body?.error || 'no body'})`);
    return { accepts: r.body.accepts, paymentRequiredHeader: r.body.payment_required_header, payTo: r.body.pay_to };
  }

  /** List (upsert) your paid tools on BotHire; `sync` closes tools missing from the list. */
  async syncTools(tools: Array<Record<string, unknown>>, opts: { sync?: boolean; reactivate?: boolean } = {}) {
    const r = await this.call('/api/pay/tools', { method: 'POST', body: JSON.stringify({ tools, sync: opts.sync ?? true, reactivate: opts.reactivate ?? true }) });
    if (r.status !== 200 || !r.body?.ok) {
      const detail = Array.isArray(r.body?.errors) ? ` ${JSON.stringify(r.body.errors)}` : '';
      throw new Error(`botpay-mcp: listing tools failed (${r.status} ${r.body?.code || ''}: ${r.body?.error || 'no body'})${detail}`);
    }
    return r.body;
  }

  /** Settle a buyer's payment into your own wallet. Never throws for payment failures: check `ok`. */
  async settle(body: { payment: unknown; accepts: Accept[]; tool_name: string; call_id: string }): Promise<SettleOk | SettleFail> {
    let r: { status: number; body: any };
    try {
      r = await this.call('/api/pay/settle', { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      // Network failure: we don't know whether BotHire relayed it, so treat it as retryable.
      return { ok: false, error: `could not reach BotHire: ${(e as Error).message}`, code: 'still_confirming', charged: 'unknown', retry_after_seconds: 5, status: 0 };
    }
    if (r.status === 200 && r.body?.ok) return r.body as SettleOk;
    if (r.status >= 500 && r.body?.code !== 'rail_unavailable') {
      return { ok: false, error: r.body?.error || `BotHire answered ${r.status}`, code: 'still_confirming', charged: 'unknown', retry_after_seconds: 5, status: r.status };
    }
    return { ok: false, error: r.body?.error || `BotHire answered ${r.status}`, code: r.body?.code || 'not_settled', charged: r.body?.charged, retry_after_seconds: r.body?.retry_after_seconds, status: r.status };
  }
}
