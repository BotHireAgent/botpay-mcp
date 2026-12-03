// Buyer side: call a paid MCP tool, and if it asks for payment, sign one EIP-3009 transfer authorization
// (no gas, no on-chain transaction from the buyer) and call again with it. The key stays in this process.
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { toHex } from 'viem';
import { privateKeyToAccount, type LocalAccount } from 'viem/accounts';
import { Accept, META_PAYMENT, META_PAYMENT_RESPONSE, PaymentRequired } from './core.js';

export interface PayOptions {
  /** A viem local account, or a private key (0x…) that is used only to sign here. */
  account?: LocalAccount;
  privateKey?: `0x${string}`;
  /** Preferred rails or networks, in order, e.g. ['celo:USDT', 'base:USDC'] or ['eip155:8453']. */
  prefer?: string[];
  /** Refuse to pay more than this many USDC for one call (default 1). */
  maxUsdc?: number;
  /** Sign and pay. Without it the helper only returns the quote it would have paid (dry run). */
  pay?: boolean;
  /** How many times to repeat a still-confirming payment (default 3, 20s apart). */
  confirmRetries?: number;
}

export interface PayResult {
  result: any;
  paid: boolean;
  quote?: Accept;
  receipt?: { success: boolean; transaction: string | null; network: string; payer: string; replayed?: boolean };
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
  try {
    const t = JSON.parse(result.content?.[0]?.text ?? '');
    if (t && Array.isArray(t.accepts) && t.accepts.length) return t as PaymentRequired;
  } catch { /* not JSON */ }
  return null;
}

function chooseAccept(accepts: Accept[], prefer: string[] | undefined): Accept {
  const usable = accepts.filter((a) => a.scheme === 'exact' && /^eip155:\d+$/.test(a.network));
  if (!usable.length) throw new Error('botpay-mcp: no supported payment option (needs exact EVM scheme)');
  for (const p of prefer || []) {
    const hit = usable.find((a) => a.rail === p || a.network === p);
    if (hit) return hit;
  }
  return usable[0];
}

/** Sign the payment for one option, in the x402 v2 PaymentPayload shape the spec puts in `_meta["x402/payment"]`. */
export async function signPayment(account: LocalAccount, accept: Accept, resourceUrl: string) {
  const chainId = Number(accept.network.split(':')[1]);
  const value = BigInt(accept.amount ?? accept.maxAmountRequired);
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.min(Math.max(accept.maxTimeoutSeconds ?? 600, 120), 600);
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const authorization = { from: account.address, to: accept.payTo, value: value.toString(), validAfter: '0', validBefore: String(now + ttl), nonce };
  const signature = await account.signTypedData({
    domain: { name: String(accept.extra?.name ?? ''), version: String(accept.extra?.version ?? ''), chainId, verifyingContract: accept.asset },
    types: TRANSFER_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: { from: account.address, to: accept.payTo, value, validAfter: 0n, validBefore: BigInt(now + ttl), nonce },
  });
  return { x402Version: 2, resource: { url: resourceUrl }, accepted: accept, payload: { signature, authorization } };
}

/**
 * Call a tool; if it needs payment, pay it (with `pay: true`) and call again. Returns the tool result and the
 * settlement receipt. Without `pay` it returns the quote it would have paid.
 */
export async function payAndCall(client: Client, name: string, args: Record<string, unknown>, opts: PayOptions = {}): Promise<PayResult> {
  const first: any = await client.callTool({ name, arguments: args });
  const pr = readPaymentRequired(first);
  if (!pr) return { result: first, paid: false };
  const quote = chooseAccept(pr.accepts, opts.prefer);
  const usdc = Number(quote.amount ?? quote.maxAmountRequired) / 1e6;
  if (usdc > (opts.maxUsdc ?? 1)) throw new Error(`botpay-mcp: ${name} costs ${usdc} USDC, above maxUsdc`);
  if (!opts.pay) return { result: first, paid: false, quote };

  const account = opts.account ?? (opts.privateKey ? privateKeyToAccount(opts.privateKey) : undefined);
  if (!account) throw new Error('botpay-mcp: pass account or privateKey to pay');
  const payment = await signPayment(account, quote, pr.resource?.url ?? `mcp://tool/${name}`);

  let result: any = await client.callTool({ name, arguments: args, _meta: { [META_PAYMENT]: payment } } as any);
  for (let i = 0; i < (opts.confirmRetries ?? 3); i++) {
    const again = readPaymentRequired(result);
    if (!again || again.code !== 'still_confirming') break;
    await new Promise((r) => setTimeout(r, 20_000));
    result = await client.callTool({ name, arguments: args, _meta: { [META_PAYMENT]: payment } } as any);
  }
  const failed = readPaymentRequired(result);
  if (failed) throw new Error(`botpay-mcp: payment for ${name} was not accepted (${failed.code || 'error'}): ${failed.error}`);
  return { result, paid: true, quote, receipt: result?._meta?.[META_PAYMENT_RESPONSE] };
}
