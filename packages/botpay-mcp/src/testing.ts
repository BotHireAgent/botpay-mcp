// A local stand-in for BotHire's BotPay for MCP endpoints, for development and tests (no real money moves).
// It mirrors the real contract: listings, payment options, and settle with payTo binding, EIP-3009 signature
// checks per rail domain, amount == listed price, and one payment per call (replays of the same call answer
// `replayed: true`, other calls 409). Start it, point BotPay's `baseUrl` at it, and use any api key "bh_…".
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress, verifyTypedData } from 'viem';
import { decodePayment } from './core.js';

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

export interface MockBotHire {
  url: string;
  /** Every settle request body received, in order. */
  settles: any[];
  close(): Promise<void>;
}

/** Start the mock on 127.0.0.1 (port 0 = any free port). `seller` is the wallet payments must go to. */
export async function startMockBotHire(opts: { port?: number; seller?: string } = {}): Promise<MockBotHire> {
  const seller = (opts.seller || '0x1111111111111111111111111111111111111111').toLowerCase();
  const listings = new Map<string, any>();
  const settled = new Map<string, { argsHash: string; tx: string }>();
  const settles: any[] = [];
  const atomic = (u: number) => String(Math.round(u * 1e6));
  const railOf = (net: string, asset: string) => Object.entries(TOKENS).find(([, t]) => t.caip === net && t.asset.toLowerCase() === asset.toLowerCase())?.[0];

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url || '/', 'http://x');
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const fail = (status: number, error: string, code: string, extra: object = {}) => send(status, { ok: false, error, code, ...extra });
    if (!/^Bearer bh_/.test(String(req.headers.authorization || ''))) return fail(401, 'missing or bad api key', 'unauthorized');

    if (req.method === 'POST' && url.pathname === '/api/pay/tools') {
      const b = JSON.parse(raw || '{}');
      for (const t of b.tools || []) listings.set(t.tool_name, t);
      return send(200, { ok: true, tools: (b.tools || []).map((t: any) => ({ tool_name: t.tool_name, status: 'active' })) });
    }
    if (req.method === 'GET' && url.pathname === '/api/pay/requirements') {
      const name = url.searchParams.get('tool_name') || '';
      const l = listings.get(name);
      if (!l) return fail(404, `no active listed tool named ${name}`, 'not_found');
      const accepts = (l.accept as string[]).map((r) => {
        const t = TOKENS[r];
        return { scheme: 'exact', network: t.caip, maxAmountRequired: atomic(l.price_usdc), resource: `${l.mcp_endpoint}#${name}`, description: l.name, mimeType: 'application/json', payTo: seller, maxTimeoutSeconds: 600, asset: t.asset, extra: { name: t.name, version: t.version }, rail: r };
      });
      return send(200, { ok: true, tool_name: name, pay_to: seller, price_usdc: l.price_usdc, accepts });
    }
    if (req.method === 'POST' && url.pathname === '/api/pay/settle') {
      const body = JSON.parse(raw || '{}');
      settles.push(body);
      const payment = decodePayment(body.payment);
      if (!payment) return fail(402, 'payment must carry a signed transfer authorization', 'invalid_signature', { charged: false });
      const a: any = payment.payload?.authorization ?? (payment as any).authorization;
      const sig = payment.payload?.signature ?? (payment as any).signature;
      const entries = (body.accepts || []).map((r: any) => ({ network: r.network, asset: String(r.asset).toLowerCase(), payTo: String(r.payTo).toLowerCase(), amount: String(r.amount ?? r.maxAmountRequired) }));
      if (!entries.length) return fail(400, 'accepts required', 'bad_request');
      if (entries.some((e: any) => e.payTo !== seller)) return fail(403, 'every requirement must pay your proven wallet', 'payto_mismatch');
      const l = listings.get(body.tool_name);
      if (!l) return fail(404, 'no active listed tool', 'not_found');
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
      if (BigInt(a.value) !== BigInt(picked.e.amount) || picked.e.amount !== atomic(l.price_usdc)) return fail(402, 'the amount must equal the listed price', 'amount_mismatch', { charged: false });
      if (!(l.accept as string[]).includes(picked.rail)) return fail(400, `${body.tool_name} does not accept ${picked.rail}`, 'unsupported_rail', { charged: false });
      const nonce = String(a.nonce).toLowerCase();
      const argsHash = JSON.stringify([picked.e, body.tool_name, body.call_id]);
      const prior = settled.get(nonce);
      if (prior) {
        if (prior.argsHash !== argsHash) return fail(409, 'this payment has already been settled and served for another call', 'already_settled', { charged: false });
        return send(200, { ok: true, replayed: true, tx_hash: prior.tx, network: picked.e.network, payer: getAddress(a.from), pay_to: seller, asset: picked.e.asset, amount: picked.e.amount, settled_at: null });
      }
      const tx = `0x${nonce.slice(2).split('').reverse().join('')}`;
      settled.set(nonce, { argsHash, tx });
      return send(200, { ok: true, tx_hash: tx, network: picked.e.network, payer: getAddress(a.from), pay_to: seller, asset: picked.e.asset, amount: picked.e.amount, settled_at: new Date().toISOString() });
    }
    return fail(404, 'not found', 'not_found');
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, settles, close: () => new Promise<void>((r) => server.close(() => r())) };
}
