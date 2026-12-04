// botpay-mcp: charge AI agents per MCP tool call in USDC/USDT. BotHire verifies each payment and settles it
// straight into your own wallet (it pays the network fee, never holds the money). This package never sees a
// private key on the seller side: it only forwards the buyer's signed payment to BotHire.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  Accept, asciiSafe, BotHireClient, callId, decodePayment, extractPayment, META_PAYMENT_RESPONSE, PaymentRequired, paymentNonce, paymentRequiredResult, paymentSignedByPayer,
  Rail, RAILS, SettleFail, SettleOk, specAccept, TOOL_NAME_RE, toolResourceUrl, withTimeout,
} from './core.js';

export * from './core.js';
import type { ResolveOptions } from './ens.js';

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
  /**
   * Total time one paid call may take before answering "still confirming", counted from when the request arrives
   * (default 45s, below the MCP SDK's 60s request timeout).
   */
  maxConfirmWaitMs?: number;
  /** Timeout of each request to BotHire (default 15s). */
  requestTimeoutMs?: number;
  /** How long cached payment options are reused (default 5 minutes). */
  requirementsTtlMs?: number;
  /** Accept the payment in a `_payment` tool argument, for clients that can't set `_meta` (default true). */
  acceptPaymentArgument?: boolean;
  /**
   * Where paid results are kept, so a retry of a call that already ran gets its result back (default in-memory).
   * Results are bound to the MCP session when the transport has one. On a server without sessions, someone who
   * copies the full signed payment from the chain AND sends the exact same arguments within the TTL can read the
   * same result; keep the TTL short if results are sensitive.
   */
  resultStore?: ResultStore;
  /** How long paid results are kept (default 10 minutes). */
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
const BUYER_CODES = new Set(['invalid_signature', 'insufficient_funds', 'expired', 'self_payment', 'already_settled', 'already_used', 'cancelled', 'reverted', 'amount_mismatch', 'amount_out_of_range', 'network_mismatch', 'payer_limit']);
/** Pending payments are remembered this long, and at most this many at once. */
const PENDING_TTL_MS = 30 * 60_000;
const PENDING_MAX = 1000;
const STARTED_SUFFIX = ':started';

/** Human label for the tokens a tool accepts: "USDC", "USDT" or "USDC or USDT". */
function tokenLabel(accept: readonly string[]): string {
  const t = new Set(accept.map((r) => r.split(':')[1]));
  return [...t].sort().join(' or ');
}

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
  /**
   * (payer, call_id) -> the first payment BotHire said is still confirming for that call, so a buyer that re-signs
   * on every retry pays once. Keyed by the payer, so one buyer's payment is never reused for another.
   */
  private readonly pending = new Map<string, { payment: unknown; at: number }>();

  constructor(opts: BotPayOptions) {
    if (!/^https:\/\//.test(opts.endpoint || '')) throw new Error('botpay-mcp: endpoint must be the public https URL of your MCP server');
    this.client = new BotHireClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, fetch: opts.fetch, requestTimeoutMs: opts.requestTimeoutMs });
    this.endpoint = opts.endpoint;
    this.maxWait = opts.maxConfirmWaitMs ?? 45_000;
    this.reqTtl = opts.requirementsTtlMs ?? 5 * 60_000;
    this.resultTtl = opts.resultTtlMs ?? 10 * 60_000;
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
    if (!TOOL_NAME_RE.test(name)) throw new Error(`botpay-mcp: tool name ${JSON.stringify(name)} must be 1-64 of [A-Za-z0-9_.-]`);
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
      description: `${cfg.description} (Paid: $${price} per call in ${tokenLabel(accept)}, settled by BotHire.)`,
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
    let res: any;
    try {
      res = await this.client.syncTools(tools, { sync: true });
    } catch (e) {
      // A rail you accept may be switched off on BotHire right now: list the tools on the rails that are live.
      const live = await this.client.liveRails().catch(() => [] as string[]);
      if (!live.length) throw e;
      const narrowed = tools.map((t) => ({ ...t, accept: (t.accept as string[]).filter((r) => live.includes(r)) }));
      if (narrowed.some((t) => !t.accept.length) || narrowed.every((t, i) => t.accept.length === (tools[i].accept as string[]).length)) throw e;
      res = await this.client.syncTools(narrowed, { sync: true });
      this.report('requirements', '*', `some rails are not live on BotHire; listed only on ${live.join(', ')}`);
    }
    for (const t of this.tools.values()) { t.accepts = (await this.client.requirements(t.name)).accepts; t.fetchedAt = Date.now(); }
    return res;
  }

  /**
   * Check that your ENS name points buyers here: its `agent-endpoint[mcp]` record must equal this server's endpoint,
   * and every payment option BotHire builds for your tools must pay the address the name publishes for that chain
   * (and use a token its payment-preference lists). Buyers who connect by name refuse to pay otherwise, so run this
   * at startup after sync(). Returns the problems found (empty when the name and the server agree).
   */
  async verifyEns(ensName: string, opts: ResolveOptions = {}): Promise<{ ok: boolean; name: string; problems: string[] }> {
    const { resolveAgent, payeeMismatch } = await import('./ens.js'); // loaded only by sellers that use ENS
    const all: Accept[][] = [];
    const loadErrors: string[] = [];
    for (const reg of this.tools.values()) {
      try { all.push(await this.acceptsFor(reg)); } catch (e) { all.push([]); loadErrors.push(`${reg.name}: could not load payment options (${(e as Error).message})`); }
    }
    const chains = [...new Set(all.flat().map((a) => Number(/^eip155:(\d+)$/.exec(a.network)?.[1])).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const agent = await resolveAgent(ensName, { ...opts, chains: [...(opts.chains ?? []), ...chains] });
    const problems: string[] = [...loadErrors];
    if (!this.tools.size) problems.push('no paid tools are registered yet: call verifyEns after paidTool()');
    const sameUrl = (a: string | null, b: string) => { try { return !!a && new URL(a).href.replace(/\/$/, '') === new URL(b).href.replace(/\/$/, ''); } catch { return false; } };
    if (!sameUrl(agent.mcp, this.endpoint)) problems.push(`${agent.name} agent-endpoint[mcp] is ${agent.mcp ?? '(unset)'}, this server is ${this.endpoint}`);
    [...this.tools.values()].forEach((reg, i) => {
      for (const a of all[i]) {
        const why = payeeMismatch(agent, a);
        if (why) problems.push(`${reg.name}: ${why}`);
      }
    });
    return { ok: problems.length === 0, name: agent.name, problems };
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
  private async withNonceLock<T>(nonce: string, signal: AbortSignal | undefined, fn: () => Promise<T>, onAbort: () => T): Promise<T> {
    if (!nonce) return fn();
    const prev = this.nonceLocks.get(nonce) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const chain = prev.then(() => mine);
    this.nonceLocks.set(nonce, chain);
    try {
      // Wait for an earlier call with this payment, unless our caller gives up first.
      if (signal) {
        if (signal.aborted) return onAbort();
        let off!: () => void;
        const aborted = new Promise<'aborted'>((r) => { off = () => r('aborted'); signal.addEventListener('abort', off, { once: true }); });
        const won = await Promise.race([prev.then(() => 'ok' as const), aborted]);
        signal.removeEventListener('abort', off);
        if (won === 'aborted') return onAbort();
      } else {
        await prev;
      }
      return await fn();
    } finally {
      release();
      if (this.nonceLocks.get(nonce) === chain) this.nonceLocks.delete(nonce);
    }
  }

  private rememberPending(key: string, payment: unknown) {
    const now = Date.now();
    this.pending.delete(key);
    this.pending.set(key, { payment, at: now });
    if (this.pending.size > PENDING_MAX) {
      for (const [k, v] of this.pending) if (now - v.at > PENDING_TTL_MS) this.pending.delete(k);
      while (this.pending.size > PENDING_MAX) this.pending.delete(this.pending.keys().next().value as string);
    }
  }

  private async storeGet(key: string, tool: string): Promise<unknown | undefined> {
    try { return await this.store.get(key); } catch (e) { this.report('hook', tool, `result store read failed: ${(e as Error).message}`); return undefined; }
  }

  private async storeSet(key: string, value: unknown, tool: string) {
    try { await this.store.set(key, value, this.resultTtl); } catch (e) { this.report('hook', tool, `result store write failed: ${(e as Error).message}`); }
  }

  private async handle(reg: Registered, rawArgs: Record<string, unknown>, extra: any, handler: Handler) {
    const arrived = Date.now();
    const deadline = arrived + this.maxWait;
    const left = () => Math.max(0, deadline - Date.now());
    const signal: AbortSignal | undefined = extra?.signal;
    const sessionId = typeof extra?.sessionId === 'string' ? extra.sessionId : '';
    const { _payment, ...args } = rawArgs || {};
    const payment = extractPayment(extra?._meta, rawArgs, this.acceptArg);
    void _payment;

    let accepts: Accept[];
    try {
      accepts = await this.acceptsFor(reg, withTimeout(Math.max(left(), 1000), signal));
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
    const decoded = decodePayment(payment);
    const auth: any = decoded ? (decoded.payload?.authorization ?? (decoded as any).authorization) : null;
    const from = typeof auth?.from === 'string' ? auth.from.toLowerCase() : '';
    // A client that signs a fresh payment on every retry must not pay twice while its first is still confirming:
    // reuse that first payment, but only for the same payer and the same call.
    const pendingKey = from ? `${from}:${cid}` : '';
    const prior = pendingKey ? this.pending.get(pendingKey) : undefined;
    let effective: unknown = payment;
    if (prior) {
      if (Date.now() - prior.at >= PENDING_TTL_MS) this.pending.delete(pendingKey);
      // Only the real payer may pick up their own pending payment: check this payment's signature locally first.
      else if (await paymentSignedByPayer(payment, accepts)) effective = prior.payment;
    }
    const nonce = paymentNonce(effective);

    const cancelled = () => paymentRequiredResult(this.required(reg, accepts, 'The call was cancelled before the payment was processed.', { code: 'cancelled_by_caller', retryable: true, charged: 'unknown' }));

    return this.withNonceLock(nonce, signal, async () => {
      // BotHire re-verifies the payment (signature, payee, amount, tool and call) on every request, so a stored result
      // is only ever handed out after BotHire has accepted this exact payment for this exact call.
      const body = { payment: effective, accepts, tool_name: reg.name, call_id: cid };
      let out: SettleOk | SettleFail = await this.client.settle(body, { signal, timeoutMs: Math.max(left(), 1000) });
      while (!out.ok && (out.code === 'still_confirming' || out.code === 'rate_limited') && left() > 1000 && !signal?.aborted) {
        // Leave room for one more attempt before the deadline.
        await sleep(Math.min(Math.max((out.retry_after_seconds ?? 5) * 1000, 1000), Math.max(0, left() - 500)), signal);
        if (signal?.aborted || left() <= 0) break;
        out = await this.client.settle(body, { signal, timeoutMs: Math.max(left(), 1000) });
      }

      if (!out.ok) {
        if (out.code === 'still_confirming' || out.code === 'rate_limited' || out.code === 'cancelled_by_caller') {
          // Remember the payment so a buyer that re-signs on retry pays once. Only when BotHire said it is
          // confirming, or we lost its answer (it may have relayed the payment), and only a payment whose signature
          // really comes from its payer: a junk payment can never be pinned for anyone, and the key is per payer.
          const maybeSent = out.code === 'still_confirming' && (out.source === 'bothire' || out.source === 'local');
          if (maybeSent && pendingKey && await paymentSignedByPayer(effective, accepts)) this.rememberPending(pendingKey, effective);
          return paymentRequiredResult(this.required(reg, accepts,
            'Your payment is still confirming. Call this tool again with the same arguments in a minute; you will not be charged twice.',
            { code: 'still_confirming', retryable: true, charged: 'unknown' }));
        }
        if (pendingKey) this.pending.delete(pendingKey);
        if (STALE_CODES.has(out.code)) reg.fetchedAt = 0;
        if (!BUYER_CODES.has(out.code)) this.report('settle', reg.name, out.error, out.code);
        return paymentRequiredResult(this.required(reg, accepts, out.error, {
          code: out.code, ...(out.charged !== undefined ? { charged: out.charged } : {}), ...(out.retryable !== undefined ? { retryable: out.retryable } : {}),
        }));
      }

      if (pendingKey) this.pending.delete(pendingKey);
      const receipt = { success: true, ...(out.tx_hash ? { transaction: out.tx_hash } : {}), network: out.network, payer: out.payer, ...(out.replayed ? { replayed: true } : {}) };
      // Results are bound to the payment, the call and (when the transport has one) the MCP session.
      const base = `${nonce || 'nononce'}:${cid}`;
      const resultKey = `${base}:${sessionId}`;
      const startedKey = `${base}${STARTED_SUFFIX}`;
      const cached = await this.storeGet(resultKey, reg.name);
      if (cached !== undefined) return cached;
      if (await this.storeGet(startedKey, reg.name) !== undefined) {
        // The tool already ran (or is running) for this payment and call: never run it twice.
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'This payment was already used for this exact call. Sign a new payment to run the tool again.' }],
          _meta: { [META_PAYMENT_RESPONSE]: receipt },
        };
      }
      // First delivery (also after a lost answer from BotHire: "replayed" means settled before, not "already ran").
      await this.storeSet(startedKey, { sessionId, at: Date.now() }, reg.name);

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
      await this.storeSet(resultKey, final, reg.name);
      return final;
    }, cancelled);
  }
}
