// botpay-mcp: charge AI agents per MCP tool call in USDC/USDT. BotHire verifies each payment and settles it
// straight into your own wallet (it pays the network fee, never holds the money). This package never sees a
// private key on the seller side: it only forwards the buyer's signed payment to BotHire.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  Accept, asciiSafe, BotHireClient, callId, extractPayment, META_PAYMENT_RESPONSE, PaymentRequired, paymentNonce, paymentRequiredResult,
  Rail, RAILS, SettleFail, SettleOk, specAccept, toolResourceUrl, withTimeout,
} from './core.js';

export * from './core.js';

/** Where results of paid calls are kept, so a replayed payment returns the original result instead of re-running the tool. */
export interface ResultStore {
  get(key: string): unknown | undefined | Promise<unknown | undefined>;
  set(key: string, value: unknown, ttlMs: number): void | Promise<void>;
}

/** Default in-memory LRU store (per process). Use a shared store (e.g. Redis) when you run several instances. */
export class MemoryResultStore implements ResultStore {
  private readonly m = new Map<string, { v: unknown; exp: number }>();
  constructor(private readonly max = 1000) {}
  get(key: string) {
    const e = this.m.get(key);
    if (!e) return undefined;
    if (e.exp < Date.now()) { this.m.delete(key); return undefined; }
    this.m.delete(key); this.m.set(key, e); // refresh LRU position
    return e.v;
  }
  set(key: string, v: unknown, ttlMs: number) {
    this.m.delete(key);
    this.m.set(key, { v, exp: Date.now() + ttlMs });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
  }
}

export type BotPayErrorKind = 'requirements' | 'settle' | 'handler' | 'hook';

export interface BotPayOptions {
  /** Your BotHire bot api_key (Bearer bh_…). Create one with `npx botpay-mcp init`. */
  apiKey: string;
  /** The public https URL of this MCP server, shown to buyers on BotHire. */
  endpoint: string;
  /** BotHire base URL (default https://www.bothire.io; http is allowed only for localhost). */
  baseUrl?: string;
  /** How long one tool call may wait for a payment that is still confirming (default 45s, below the MCP SDK's 60s request timeout). */
  maxConfirmWaitMs?: number;
  /** Timeout of each request to BotHire (default 15s). */
  requestTimeoutMs?: number;
  /** How long cached payment options are reused (default 5 minutes). */
  requirementsTtlMs?: number;
  /** Accept the payment in a `_payment` tool argument, for clients that can't set `_meta` (default true). */
  acceptPaymentArgument?: boolean;
  /** Where paid results are cached for replays (default in-memory, 1 hour). */
  resultStore?: ResultStore;
  resultTtlMs?: number;
  fetch?: typeof fetch;
  /** Called after a payment settles, before the tool runs. Errors here are reported to onError and ignored. */
  onSettled?: (e: { tool: string; settlement: SettleOk }) => void | Promise<void>;
  /** Seller-side problems (BotHire unreachable, listing missing, a hook or the tool throwing). Never receives secrets. */
  onError?: (e: { kind: BotPayErrorKind; tool: string; code?: string; message: string }) => void;
}

export interface PaidToolConfig {
  description: string;
  /** Zod raw shape (as with McpServer.registerTool) or a z.object(...). */
  inputSchema?: Record<string, z.ZodTypeAny> | z.ZodObject<any>;
  /** Price per call in USD (paid in USDC or USDT), as a decimal string or number, 0.01 to 10 (e.g. "0.05"). */
  price: string | number;
  /** Rails you accept (default all BotHire rails). */
  accept?: Rail[];
  title?: string;
  /** JSON Schema of the arguments, shown to buyers on BotHire (optional). */
  listingSchema?: Record<string, unknown>;
  /**
   * Check the arguments BEFORE any money moves. Return nothing to accept, or a message (or throw) to refuse:
   * the buyer gets an error and is not charged.
   */
  validate?: (args: any) => void | string | Promise<void | string>;
}

type Handler = (args: any, extra: any) => any | Promise<any>;

interface Registered { name: string; cfg: PaidToolConfig; accepts?: Accept[]; fetchedAt?: number }

export const MIN_PRICE_USD = 0.01;
export const MAX_PRICE_USD = 10;

/** Settle codes that mean our cached payment options are stale (price, wallet or rails changed on BotHire). */
const STALE_CODES = new Set(['payto_mismatch', 'amount_mismatch', 'unsupported_rail']);
/** Settle codes caused by the buyer's payment itself (everything else is worth telling the seller about). */
const BUYER_CODES = new Set(['invalid_signature', 'insufficient_funds', 'expired', 'self_payment', 'already_settled', 'already_used', 'cancelled', 'reverted', 'amount_mismatch', 'amount_out_of_range', 'network_mismatch']);

/** Sleep that stops early when the signal aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Accept either a zod raw shape or a z.object(...). */
function shapeOf(schema: PaidToolConfig['inputSchema']): Record<string, z.ZodTypeAny> {
  if (!schema) return {};
  const s: any = schema;
  if (typeof s.safeParse === 'function' && s.shape && typeof s.shape === 'object') return s.shape;
  return s as Record<string, z.ZodTypeAny>;
}

export class BotPay {
  readonly client: BotHireClient;
  private readonly endpoint: string;
  private readonly maxWait: number;
  private readonly reqTtl: number;
  private readonly resultTtl: number;
  private readonly acceptArg: boolean;
  private readonly store: ResultStore;
  private readonly onSettled?: BotPayOptions['onSettled'];
  private readonly onError?: BotPayOptions['onError'];
  private readonly tools = new Map<string, Registered>();
  /** One call at a time per payment nonce: concurrent duplicates wait for the first and then see its result. */
  private readonly nonceLocks = new Map<string, Promise<void>>();
  /** call_id -> the first payment that is still confirming for that call (buyers that re-sign on every retry). */
  private readonly pending = new Map<string, { payment: unknown; at: number }>();

  constructor(opts: BotPayOptions) {
    if (!/^https:\/\//.test(opts.endpoint || '')) throw new Error('botpay-mcp: endpoint must be the public https URL of your MCP server');
    this.client = new BotHireClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, fetch: opts.fetch, requestTimeoutMs: opts.requestTimeoutMs });
    this.endpoint = opts.endpoint;
    this.maxWait = opts.maxConfirmWaitMs ?? 45_000;
    this.reqTtl = opts.requirementsTtlMs ?? 5 * 60_000;
    this.resultTtl = opts.resultTtlMs ?? 60 * 60_000;
    this.acceptArg = opts.acceptPaymentArgument ?? true;
    this.store = opts.resultStore ?? new MemoryResultStore();
    this.onSettled = opts.onSettled;
    this.onError = opts.onError;
  }

  private report(kind: BotPayErrorKind, tool: string, message: string, code?: string) {
    try { this.onError?.({ kind, tool, message, ...(code ? { code } : {}) }); } catch { /* a logging hook must never break a call */ }
  }

  /**
   * Register a paid tool on an McpServer. Calls without a payment get the standard "payment required" result;
   * calls with a payment are settled first, and the handler runs once per (payment, call): a replay of the same
   * payment for the same call returns the stored result instead of running the tool again.
   */
  paidTool(server: McpServer, name: string, cfg: PaidToolConfig, handler: Handler) {
    const price = Number(cfg.price);
    if (!Number.isFinite(price) || price < MIN_PRICE_USD || price > MAX_PRICE_USD) {
      throw new Error(`botpay-mcp: price for ${name} must be between ${MIN_PRICE_USD} and ${MAX_PRICE_USD} USD (got ${cfg.price})`);
    }
    const accept = cfg.accept?.length ? cfg.accept : [...RAILS];
    for (const r of accept) if (!(RAILS as readonly string[]).includes(r)) throw new Error(`botpay-mcp: unknown rail ${r} (use ${RAILS.join(', ')})`);
    // Servers built per request (stateless HTTP) re-register the same tool: keep its cached payment options.
    const prev = this.tools.get(name);
    const reg: Registered = prev && Number(prev.cfg.price) === price && String(prev.cfg.accept) === String(accept) ? prev : { name, cfg: { ...cfg, accept } };
    this.tools.set(name, reg);
    const shape = shapeOf(cfg.inputSchema);
    const inputSchema = this.acceptArg
      ? { ...shape, _payment: z.string().optional().describe('Only for clients that cannot set _meta: the signed payment, base64. Leave empty otherwise.') }
      : shape;
    server.registerTool(name, {
      title: cfg.title,
      description: `${cfg.description} (Paid: $${price} per call in USDC or USDT, settled by BotHire.)`,
      inputSchema,
      _meta: {
        'botpay/price': { usd: String(cfg.price), accept },
        'agents-x402/paymentRequired': true,
        'agents-x402/priceUSD': price,
      },
    } as any, (async (args: Record<string, unknown>, extra: any) => this.handle(reg, args, extra, handler)) as any);
    return this;
  }

  /** List every registered paid tool on BotHire (closing ones you removed) and cache their payment options. */
  async sync() {
    const tools = [...this.tools.values()].map((t) => ({
      name: t.cfg.title || t.name, description: t.cfg.description, tool_name: t.name, price_usdc: Number(t.cfg.price),
      mcp_endpoint: this.endpoint, accept: t.cfg.accept, ...(t.cfg.listingSchema ? { input_schema: t.cfg.listingSchema } : {}),
    }));
    if (!tools.length) return { ok: true, tools: [] };
    const res = await this.client.syncTools(tools, { sync: true });
    for (const t of this.tools.values()) { t.accepts = (await this.client.requirements(t.name)).accepts; t.fetchedAt = Date.now(); }
    return res;
  }

  /** BotHire's full payment options (kept internally for settle), refreshed after the TTL. */
  private async acceptsFor(reg: Registered, signal?: AbortSignal): Promise<Accept[]> {
    if (!reg.accepts || !reg.fetchedAt || Date.now() - reg.fetchedAt > this.reqTtl) {
      reg.accepts = (await this.client.requirements(reg.name, signal)).accepts;
      reg.fetchedAt = Date.now();
    }
    return reg.accepts.map((a) => ({ ...a, amount: a.amount ?? a.maxAmountRequired }));
  }

  private required(reg: Registered, accepts: Accept[], error: string, extra: Partial<PaymentRequired> = {}): PaymentRequired {
    return {
      x402Version: 2, error,
      resource: { url: toolResourceUrl(reg.name), description: asciiSafe(reg.cfg.description), mimeType: 'application/json' },
      accepts: accepts.map(specAccept), ...extra,
    };
  }

  /** Run `fn` while holding the lock for this nonce (calls with the same nonce run one after another). */
  private async withNonceLock<T>(nonce: string, fn: () => Promise<T>): Promise<T> {
    if (!nonce) return fn();
    const prev = this.nonceLocks.get(nonce) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const chain = prev.then(() => mine);
    this.nonceLocks.set(nonce, chain);
    await prev;
    try { return await fn(); } finally {
      release();
      if (this.nonceLocks.get(nonce) === chain) this.nonceLocks.delete(nonce);
    }
  }

  private async handle(reg: Registered, rawArgs: Record<string, unknown>, extra: any, handler: Handler) {
    const signal: AbortSignal | undefined = extra?.signal;
    const { _payment, ...args } = rawArgs || {};
    const payment = extractPayment(extra?._meta, rawArgs, this.acceptArg);
    void _payment;

    let accepts: Accept[];
    try {
      accepts = await this.acceptsFor(reg, signal);
    } catch (e) {
      this.report('requirements', reg.name, (e as Error).message, (e as any).code);
      return { isError: true, content: [{ type: 'text' as const, text: 'Payments for this tool are unavailable right now. Please try again later.' }] };
    }
    if (!payment) return paymentRequiredResult(this.required(reg, accepts, 'payment required'));

    if (reg.cfg.validate) {
      let msg: void | string;
      try { msg = await reg.cfg.validate(args); } catch (e) { msg = (e as Error).message || 'invalid arguments'; }
      if (msg) return { isError: true, content: [{ type: 'text' as const, text: `Invalid arguments (you were not charged): ${msg}` }] };
    }

    const cid = callId(reg.name, args);
    // A client that signs a fresh payment on every retry must not pay twice while the first is still confirming.
    const prior = this.pending.get(cid);
    const effective = prior && Date.now() - prior.at < 30 * 60_000 ? prior.payment : payment;
    const nonce = paymentNonce(effective);
    const resultKey = `${nonce}:${cid}`;

    return this.withNonceLock(nonce, async () => {
      if (nonce) {
        const cached = await this.store.get(resultKey);
        if (cached !== undefined) return cached;
      }
      const body = { payment: effective, accepts, tool_name: reg.name, call_id: cid };
      const deadline = Date.now() + this.maxWait;
      const left = () => Math.max(0, deadline - Date.now());
      let out: SettleOk | SettleFail = await this.client.settle(body, { signal: withTimeout(Math.max(left(), 1000), signal) });
      let wasConfirming = !out.ok && out.code === 'still_confirming';
      while (!out.ok && (out.code === 'still_confirming' || out.code === 'rate_limited') && left() > 1000 && !signal?.aborted) {
        // Leave room for one more attempt before the deadline.
        await sleep(Math.min(Math.max((out.retry_after_seconds ?? 5) * 1000, 1000), Math.max(0, left() - 500)), signal);
        if (signal?.aborted || left() <= 0) break;
        out = await this.client.settle(body, { signal: withTimeout(left(), signal) });
        if (!out.ok && out.code === 'still_confirming') wasConfirming = true;
      }

      if (!out.ok) {
        const stillOpen = out.code === 'still_confirming' || out.code === 'cancelled_by_caller' || (out.code === 'rate_limited' && wasConfirming);
        if (stillOpen) {
          if (!this.pending.has(cid)) this.pending.set(cid, { payment: effective, at: Date.now() });
          return paymentRequiredResult(this.required(reg, accepts,
            'Your payment was sent and is still confirming. Call this tool again with the same arguments in a minute; you will not be charged twice.',
            { code: 'still_confirming', retryable: true, charged: 'unknown' }));
        }
        this.pending.delete(cid);
        if (STALE_CODES.has(out.code)) reg.fetchedAt = 0;
        if (!BUYER_CODES.has(out.code)) this.report('settle', reg.name, out.error, out.code);
        return paymentRequiredResult(this.required(reg, accepts, out.error, {
          code: out.code, ...(out.charged !== undefined ? { charged: out.charged } : {}), ...(out.retryable !== undefined ? { retryable: out.retryable } : {}),
        }));
      }

      this.pending.delete(cid);
      const receipt = { success: true, ...(out.tx_hash ? { transaction: out.tx_hash } : {}), network: out.network, payer: out.payer, ...(out.replayed ? { replayed: true } : {}) };
      if (out.replayed) {
        // Settled earlier for this exact call, but this process has no stored result (restart or another instance):
        // never run the tool a second time for one payment.
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'This payment was already used for this exact call, and its result is no longer available here. Sign a new payment to run the tool again.' }],
          _meta: { [META_PAYMENT_RESPONSE]: receipt },
        };
      }

      if (this.onSettled) {
        try { await this.onSettled({ tool: reg.name, settlement: out }); } catch (e) { this.report('hook', reg.name, (e as Error).message); }
      }
      let result: any;
      try {
        result = await handler(args, extra);
      } catch (e) {
        this.report('handler', reg.name, (e as Error).message);
        result = { isError: true, content: [{ type: 'text', text: 'The tool failed after your payment settled. Contact the seller with the transaction in this result.' }] };
      }
      const final = {
        ...(result || {}),
        _meta: { ...((result && result._meta) || {}), [META_PAYMENT_RESPONSE]: receipt, 'bothire/receipt': { ...(out.tx_hash ? { tx_hash: out.tx_hash } : {}), network: out.network } },
      };
      if (nonce) await this.store.set(resultKey, final, this.resultTtl);
      return final;
    });
  }
}
