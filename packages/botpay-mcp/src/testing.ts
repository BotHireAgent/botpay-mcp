// A local stand-in for BotHire's BotPay for MCP endpoints, for development and tests (no real money moves).
// It mirrors the real contract closely enough that code which passes against it should behave the same in
// production: listings, payment options for live rails only, and settle with payTo binding, EIP-3009 signature
// checks per rail domain, amount == listed price, validity windows, quotas, and the claim -> pending -> served
// lifecycle (a payment that BotHire is still relaying answers `still_confirming`; a served one answers
// `replayed: true` for the same call and 409 for any other). Start it, point BotPay's `baseUrl` at it, and use any
// api key "bh_…".
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress, verifyTypedData } from 'viem';
import { decodePayment, TOOL_NAME_RE } from './core.js';

const TOKENS: Record<string, { caip: string; chainId: number; asset: `0x${string}`; name: string; version: string }> = {
  'celo:USDC': { caip: 'eip155:42220', chainId: 42220, asset: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', name: 'USDC', version: '2' },
  'celo:USDT': { caip: 'eip155:42220', chainId: 42220, asset: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', name: 'Tether USD', version: '1' },
  'base:USDC': { caip: 'eip155:8453', chainId: 8453, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', name: 'USD Coin', version: '2' },
  'arbitrum:USDC': { caip: 'eip155:42161', chainId: 42161, asset: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', name: 'USD Coin', version: '2' },
};
const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export interface MockBotHireOptions {
  port?: number;
  /** The wallet payments must go to (the seller's proven wallet). */
  seller?: string;
  /** Rails BotHire can settle right now (default all four). Others answer 503 rail_unavailable. */
  liveRails?: string[];
  /**
   * How long a settle takes to answer. The payment is relayed (and counted as settled) immediately, but the HTTP
   * answer comes this many ms later; retries of the same payment meanwhile answer `still_confirming`.
   */
  settleLatencyMs?: number;
  /** `retry_after_seconds` in still_confirming answers (default 30, as production). */
  retryAfterSeconds?: number;
  /** Settle requests allowed per minute before a 429 rate_limited (default unlimited). */
  rateLimitPerMinute?: number;
  /** Payments one paying wallet may make per day (429 payer_limit); default unlimited. */
  maxPerPayerPerDay?: number;
}

export interface MockBotHire {
  url: string;
  /** Every settle request body received, in order. */
  settles: any[];
  /** Nonces BotHire has actually relayed (money moved), in order. */
  relayed: string[];
  close(): Promise<void>;
}

/** Start the mock on 127.0.0.1 (port 0 = any free port). */
export async function startMockBotHire(opts: MockBotHireOptions = {}): Promise<MockBotHire> {
  const seller = (opts.seller || '0x1111111111111111111111111111111111111111').toLowerCase();
  const live = new Set(opts.liveRails ?? Object.keys(TOKENS));
  const latency = opts.settleLatencyMs ?? 0;
  const retryAfter = opts.retryAfterSeconds ?? 30;
  const listings = new Map<string, any>();
  const claims = new Map<string, { argsHash: string; tx: string; status: 'pending' | 'served' }>();
  const perPayer = new Map<string, number>();
  const settles: any[] = [];
  const relayed: string[] = [];
  let window = { start: Date.now(), n: 0 };
  const atomic = (u: number) => String(Math.round(u * 1e6));
  const railOf = (net: string, asset: string) => Object.entries(TOKENS).find(([, t]) => t.caip === net && t.asset.toLowerCase() === asset.toLowerCase())?.[0];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url || '/', 'http://x');
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const fail = (status: number, error: string, code: string, extra: object = {}) => send(status, { ok: false, error, code, ...extra });
    if (!/^Bearer bh_/.test(String(req.headers.authorization || ''))) return fail(401, 'missing or bad api key', 'unauthorized');
    if (Buffer.byteLength(raw) > 16 * 1024) return fail(400, 'body too large', 'bad_request');
    let body: any = {};
    try { body = JSON.parse(raw || '{}'); } catch { return fail(400, 'invalid JSON', 'bad_request'); }

    if (req.method === 'POST' && url.pathname === '/api/pay/tools') {
      const errors: string[] = [];
      for (const t of body.tools || []) {
        if (!TOOL_NAME_RE.test(String(t.tool_name || ''))) errors.push(`${t.tool_name}: tool_name must be 1-64 of [A-Za-z0-9_.-]`);
        if (!t.name || !t.description) errors.push(`${t.tool_name}: name and description are required`);
        const p = Number(t.price_usdc);
        if (!(p >= 0.01 && p <= 10)) errors.push(`${t.tool_name}: price must be between 0.01 and 10 USDC`);
        for (const r of t.accept || []) if (!live.has(r)) errors.push(`${t.tool_name}: ${r} is not available right now`);
      }
      if (errors.length) return fail(400, 'some tools are invalid; nothing was saved', 'invalid_tools', { errors });
      for (const t of body.tools || []) listings.set(t.tool_name, t);
      return send(200, { ok: true, tools: (body.tools || []).map((t: any) => ({ tool_name: t.tool_name, status: 'active' })) });
    }
    if (req.method === 'GET' && url.pathname === '/api/pay/requirements') {
      const name = url.searchParams.get('tool_name') || '';
      if (!name) return send(200, { ok: true, live_rails: [...live], accepts: [] });
      const l = listings.get(name);
      if (!l) return fail(404, `no active listed tool named ${name}`, 'not_found');
      const rails = (l.accept as string[]).filter((r) => live.has(r));
      if (!rails.length) return fail(503, 'none of this tool\'s rails is available right now', 'rail_unavailable');
      const accepts = rails.map((r) => {
        const t = TOKENS[r];
        return { scheme: 'exact', network: t.caip, maxAmountRequired: atomic(l.price_usdc), resource: `${l.mcp_endpoint}#${name}`, description: l.name, mimeType: 'application/json', payTo: seller, maxTimeoutSeconds: 600, asset: t.asset, extra: { name: t.name, version: t.version }, rail: r };
      });
      return send(200, { ok: true, tool_name: name, pay_to: seller, price_usdc: l.price_usdc, accepts, live_rails: [...live] });
    }
    if (req.method === 'POST' && url.pathname === '/api/pay/settle') {
      settles.push(body);
      if (opts.rateLimitPerMinute) {
        if (Date.now() - window.start > 60_000) window = { start: Date.now(), n: 0 };
        if (++window.n > opts.rateLimitPerMinute) return fail(429, 'Too Many Requests', 'rate_limited', { retry_after_seconds: 1 });
      }
      if (!Array.isArray(body.accepts) || !body.accepts.length || body.accepts.length > 8) return fail(400, 'accepts must have 1-8 entries', 'bad_request');
      if (body.call_id != null && String(body.call_id).length > 128) return fail(400, 'call_id must be at most 128 characters', 'bad_request');
      if (body.tool_name && !TOOL_NAME_RE.test(String(body.tool_name))) return fail(400, 'bad tool_name', 'bad_request');
      const payment = decodePayment(body.payment);
      if (!payment) return fail(402, 'payment must carry a signed transfer authorization', 'invalid_signature', { charged: false });
      const flat = !payment.payload?.authorization;
      const a: any = payment.payload?.authorization ?? (payment as any).authorization;
      const sig = payment.payload?.signature ?? (payment as any).signature;
      const entries = body.accepts.map((r: any) => ({ network: r.network, asset: String(r.asset).toLowerCase(), payTo: String(r.payTo).toLowerCase(), amount: String(r.amount ?? r.maxAmountRequired) }));
      if (entries.some((e: any) => e.payTo !== seller)) return fail(403, 'every requirement must pay your proven wallet', 'payto_mismatch');
      const l = listings.get(body.tool_name);
      if (!l) return fail(404, 'no active listed tool', 'not_found');
      const nonce = String(a.nonce).toLowerCase();
      const prior = claims.get(nonce);
      let picked: { e: any; rail: string } | null = null;
      for (const e of entries) {
        const rail = railOf(e.network, e.asset);
        if (!rail) continue;
        const t = TOKENS[rail];
        const ok = await verifyTypedData({
          address: getAddress(a.from), domain: { name: t.name, version: t.version, chainId: t.chainId, verifyingContract: t.asset }, types: TYPES, primaryType: 'TransferWithAuthorization',
          message: { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
          signature: sig,
        }).catch(() => false);
        if (ok && getAddress(a.to).toLowerCase() === e.payTo) { picked = { e, rail }; break; }
      }
      if (!picked) return fail(402, 'signature does not recover to authorization.from', 'invalid_signature', { charged: false });
      // Base/Arbitrum payments go to the settlement service as `payload` only: a flat payment can't settle there.
      if (flat && picked.rail !== 'celo:USDC' && picked.rail !== 'celo:USDT') return fail(402, 'payment must carry payload.authorization', 'invalid_signature', { charged: false });
      if (!live.has(picked.rail)) return fail(503, `${picked.rail} is not available right now`, 'rail_unavailable', { charged: false });
      if (BigInt(a.value) !== BigInt(picked.e.amount) || picked.e.amount !== atomic(l.price_usdc)) return fail(402, 'the amount must equal the listed price', 'amount_mismatch', { charged: false });
      if (!(l.accept as string[]).includes(picked.rail)) return fail(400, `${body.tool_name} does not accept ${picked.rail}`, 'unsupported_rail', { charged: false });
      if (getAddress(a.from).toLowerCase() === seller) return fail(400, 'a wallet cannot pay itself', 'self_payment', { charged: false });
      const argsHash = JSON.stringify([picked.e, body.tool_name, body.call_id]);
      if (prior) {
        if (prior.argsHash !== argsHash) {
          return prior.status === 'served'
            ? fail(409, 'this payment has already been settled and served for another call', 'already_settled', { charged: false })
            : fail(409, 'this payment authorization is already being used for another call', 'already_used', { charged: false });
        }
        if (prior.status === 'pending') {
          return fail(402, 'the payment was sent and is still confirming', 'still_confirming', { retryable: true, retry_after_seconds: retryAfter, charged: 'unknown' });
        }
        return send(200, { ok: true, replayed: true, tx_hash: prior.tx, network: picked.e.network, payer: getAddress(a.from), pay_to: seller, asset: picked.e.asset, amount: picked.e.amount, settled_at: null });
      }
      // New payments: validity window (Celo needs at least 45s left), then quotas.
      const now = Math.floor(Date.now() / 1000);
      const minLeft = picked.rail.startsWith('celo:') ? 45 : 0;
      if (BigInt(a.validBefore) <= BigInt(now + minLeft) || BigInt(a.validAfter) > BigInt(now)) return fail(402, 'the authorization has expired or is not valid yet', 'expired', { charged: false });
      if (opts.maxPerPayerPerDay != null) {
        const n = perPayer.get(a.from.toLowerCase()) ?? 0;
        if (n >= opts.maxPerPayerPerDay) return fail(429, 'this wallet reached its daily limit', 'payer_limit', { charged: false });
        perPayer.set(a.from.toLowerCase(), n + 1);
      }
      const tx = `0x${nonce.slice(2).split('').reverse().join('')}`;
      const claim = { argsHash, tx, status: 'pending' as 'pending' | 'served' };
      claims.set(nonce, claim);
      relayed.push(nonce); // the money moves now; the answer may come later
      if (latency) await sleep(latency);
      claim.status = 'served';
      return send(200, { ok: true, tx_hash: tx, network: picked.e.network, payer: getAddress(a.from), pay_to: seller, asset: picked.e.asset, amount: picked.e.amount, settled_at: new Date().toISOString() });
    }
    return fail(404, 'not found', 'not_found');
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`, settles, relayed,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
