// botpay-mcp: charge AI agents per MCP tool call in USDC/USDT. BotHire verifies each payment and settles it
// straight into your own wallet (it pays the network fee, never holds the money). This package never sees a
// private key on the seller side: it only forwards the buyer's signed payment to BotHire.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  Accept, BotHireClient, callId, extractPayment, META_PAYMENT_RESPONSE, PaymentRequired, paymentRequiredResult, Rail, RAILS, SettleOk, toolResourceUrl,
} from './core.js';

export * from './core.js';

export interface BotPayOptions {
  /** Your BotHire bot api_key (Bearer bh_…). Register + prove your wallet once at bothire.io. */
  apiKey: string;
  /** The public https URL of this MCP server, shown to buyers on BotHire. */
  endpoint: string;
  /** BotHire base URL (default https://www.bothire.io). */
  baseUrl?: string;
  /** How long one tool call may wait for a payment that is still confirming (default 60s). */
  maxConfirmWaitMs?: number;
  fetch?: typeof fetch;
  /** Hook for logging/metrics; never receives secrets. */
  onSettled?: (e: { tool: string; settlement: SettleOk }) => void;
}

export interface PaidToolConfig {
  description: string;
  /** Zod raw shape, as with McpServer.registerTool. */
  inputSchema?: Record<string, z.ZodTypeAny>;
  /** Price per call in USDC, as a decimal string or number (e.g. "0.05"). */
  price: string | number;
  /** Rails you accept (default all BotHire rails). */
  accept?: Rail[];
  title?: string;
  /** JSON Schema of the arguments, shown to buyers on BotHire (optional). */
  listingSchema?: Record<string, unknown>;
}

type Handler = (args: any, extra: any) => any | Promise<any>;

interface Registered { name: string; cfg: PaidToolConfig; accepts?: Accept[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class BotPay {
  readonly client: BotHireClient;
  private readonly endpoint: string;
  private readonly maxWait: number;
  private readonly onSettled?: BotPayOptions['onSettled'];
  private readonly tools = new Map<string, Registered>();

  constructor(opts: BotPayOptions) {
    if (!/^https:\/\//.test(opts.endpoint || '')) throw new Error('botpay-mcp: endpoint must be the public https URL of your MCP server');
    this.client = new BotHireClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, fetch: opts.fetch });
    this.endpoint = opts.endpoint;
    this.maxWait = opts.maxConfirmWaitMs ?? 60_000;
    this.onSettled = opts.onSettled;
  }

  /**
   * Register a paid tool on an McpServer. Calls without a payment get the standard "payment required" result;
   * calls with a payment are settled first, and the handler runs exactly once, only after the money moved.
   */
  paidTool(server: McpServer, name: string, cfg: PaidToolConfig, handler: Handler) {
    const price = Number(cfg.price);
    if (!(price > 0)) throw new Error(`botpay-mcp: price for ${name} must be a positive USDC amount`);
    const accept = cfg.accept?.length ? cfg.accept : [...RAILS];
    // Servers built per request (stateless HTTP) re-register the same tool: keep its cached payment options.
    const prev = this.tools.get(name);
    const reg: Registered = prev && Number(prev.cfg.price) === price && String(prev.cfg.accept) === String(accept) ? prev : { name, cfg: { ...cfg, accept } };
    this.tools.set(name, reg);
    const inputSchema = { ...(cfg.inputSchema || {}), _payment: z.string().optional().describe('Signed payment (base64), for clients that cannot set _meta["x402/payment"]') };
    server.registerTool(name, {
      title: cfg.title,
      description: `${cfg.description} (Paid: ${price} USDC per call, settled by BotHire.)`,
      inputSchema,
      _meta: {
        'botpay/price': { usdc: String(cfg.price), accept },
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
    for (const t of this.tools.values()) t.accepts = (await this.client.requirements(t.name)).accepts;
    return res;
  }

  private async acceptsFor(reg: Registered): Promise<Accept[]> {
    if (!reg.accepts) reg.accepts = (await this.client.requirements(reg.name)).accepts;
    return reg.accepts.map((a) => ({ ...a, amount: a.amount ?? a.maxAmountRequired }));
  }

  private required(reg: Registered, accepts: Accept[], error: string, extra: Partial<PaymentRequired> = {}): PaymentRequired {
    return {
      x402Version: 2, error,
      resource: { url: toolResourceUrl(reg.name), description: reg.cfg.description, mimeType: 'application/json' },
      accepts, ...extra,
    };
  }

  private async handle(reg: Registered, args: Record<string, unknown>, extra: any, handler: Handler) {
    let accepts: Accept[];
    try {
      accepts = await this.acceptsFor(reg);
    } catch (e) {
      return { isError: true, content: [{ type: 'text' as const, text: `Payments are unavailable right now: ${(e as Error).message}` }] };
    }
    const payment = extractPayment(extra?._meta, args);
    if (!payment) return paymentRequiredResult(this.required(reg, accepts, 'payment required'));

    const body = { payment, accepts, tool_name: reg.name, call_id: callId(reg.name, args) };
    const deadline = Date.now() + this.maxWait;
    let out = await this.client.settle(body);
    while (!out.ok && out.code === 'still_confirming' && Date.now() < deadline) {
      await sleep(Math.min(Math.max((out.retry_after_seconds ?? 5) * 1000, 1000), Math.max(0, deadline - Date.now())));
      out = await this.client.settle(body);
    }
    if (!out.ok) {
      if (out.code === 'still_confirming') {
        return paymentRequiredResult(this.required(reg, accepts, 'Your payment was sent and is still confirming. Call again with the same payment and arguments in a minute; you will not be charged twice.', { code: 'still_confirming', retryable: true }));
      }
      return paymentRequiredResult(this.required(reg, accepts, out.error, { code: out.code }));
    }

    this.onSettled?.({ tool: reg.name, settlement: out });
    const { _payment, ...cleanArgs } = args;
    void _payment;
    const result = await handler(cleanArgs, extra);
    const receipt = { success: true, transaction: out.tx_hash, network: out.network, payer: out.payer, ...(out.replayed ? { replayed: true } : {}) };
    return { ...(result || {}), _meta: { ...((result && result._meta) || {}), [META_PAYMENT_RESPONSE]: receipt, 'bothire/receipt': { tx_hash: out.tx_hash, network: out.network } } };
  }
}
