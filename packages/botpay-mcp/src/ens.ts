// ENS identity for paid MCP agents.
//
// A seller publishes, on its ENS name:
//   agent-endpoint[mcp]   (ENSIP-26)  the MCP server URL
//   agent-context         (ENSIP-26)  a short description agents can read
//   payment-preference    (ENSIP-31)  the stablecoins it takes, as ERC-7930 addresses, most preferred first
//   addr(coinType)        (ENSIP-9/11) the wallet it is paid to, per chain
// A buyer resolves the name, connects to the endpoint it names, and pays only when the server's payTo equals the
// address the name publishes for that chain. A server that is swapped or misconfigured can't redirect payment.
//
// Reads go through the ENS Universal Resolver (ENSIP-10), so they work for ENSv2 names and any resolver.
import { createPublicClient, decodeFunctionResult, encodeFunctionData, getAddress, http, isAddress, namehash, parseAbi, stringToBytes, toHex, type PublicClient } from 'viem';
import { normalize } from 'viem/ens';
import { sepolia } from 'viem/chains';

/** The ENS Universal Resolver (same address on mainnet and Sepolia). */
export const UNIVERSAL_RESOLVER = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
export const ENS_KEYS = { mcp: 'agent-endpoint[mcp]', web: 'agent-endpoint[web]', context: 'agent-context', payment: 'payment-preference' } as const;

const resolverAbi = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function data(bytes32 node, string key) view returns (bytes)',
  'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
]);
const universalAbi = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes, address)']);

/** ENSIP-11 coin type for an EVM chain id (Ethereum mainnet is 60). */
export function coinTypeForChain(chainId: number): bigint {
  if (!Number.isInteger(chainId) || chainId <= 0 || chainId >= 0x80000000) throw new Error(`bad chain id ${chainId}`);
  return chainId === 1 ? 60n : BigInt((0x80000000 | chainId) >>> 0);
}
/** ENSIP-19 default EVM coin type: an address valid on every EVM chain. */
export const DEFAULT_EVM_COIN_TYPE = 0x80000000n;

/** DNS wire-format name (what the Universal Resolver takes). */
export function dnsEncode(name: string): `0x${string}` {
  const out: number[] = [];
  for (const label of name.split('.')) {
    const b = stringToBytes(label);
    if (!b.length || b.length > 63) throw new Error(`bad ENS label in ${name}`);
    out.push(b.length, ...b);
  }
  out.push(0);
  return toHex(Uint8Array.from(out));
}

export interface PaymentPreference { chainId: number; token: `0x${string}` }

/**
 * Parse an ENSIP-31 payment-preference value: ERC-7930 v1 interoperable addresses, concatenated. Only EIP-155
 * (EVM) token entries are returned; native-asset and non-EVM entries are skipped. Throws on malformed bytes.
 */
export function parsePaymentPreference(hex: string): PaymentPreference[] {
  const b = hex.replace(/^0x/, '');
  if (!/^([0-9a-fA-F]{2})*$/.test(b)) throw new Error('payment-preference is not hex');
  const out: PaymentPreference[] = [];
  let i = 0;
  const take = (n: number) => { if (i + n * 2 > b.length) throw new Error('payment-preference is truncated'); const s = b.slice(i, i + n * 2); i += n * 2; return s; };
  while (i < b.length) {
    const version = take(2);
    if (version !== '0001') throw new Error(`unsupported ERC-7930 version 0x${version}`);
    const chainType = take(2);
    const refLen = parseInt(take(1), 16);
    const ref = refLen ? take(refLen) : '';
    const addrLen = parseInt(take(1), 16);
    const addr = addrLen ? take(addrLen) : '';
    if (chainType !== '0000' || !ref || addrLen !== 20) continue; // not an EVM token entry
    const chainId = Number(BigInt('0x' + ref));
    if (!Number.isSafeInteger(chainId) || chainId <= 0) continue;
    out.push({ chainId, token: getAddress('0x' + addr) });
  }
  return out;
}

export interface ResolvedAgent {
  name: string;
  /** agent-endpoint[mcp], https only. */
  mcp: string | null;
  web: string | null;
  context: string | null;
  description: string | null;
  /** ENSIP-31 payment preference, most preferred first (empty if the name doesn't publish one). */
  paymentPreference: PaymentPreference[];
  /** The address the name says it is paid to on a chain (chain-specific record, else the default EVM record). */
  payeeFor(chainId: number): `0x${string}` | null;
}

export interface ResolveOptions {
  /** A viem public client on the chain that holds the ENS registry (default: Sepolia via a public RPC). */
  client?: PublicClient;
  rpcUrl?: string;
  universalResolver?: `0x${string}`;
  /** Chains to look up payee addresses for (default: the ones in payment-preference, plus BotHire's rails). */
  chains?: number[];
}

const BOTHIRE_CHAINS = [8453, 42161, 42220];

/** Resolve an agent's ENS name to its MCP endpoint, payment preference and payee addresses. */
export async function resolveAgent(ensName: string, opts: ResolveOptions = {}): Promise<ResolvedAgent> {
  const name = normalize(ensName);
  const client = opts.client ?? (createPublicClient({ chain: sepolia, transport: http(opts.rpcUrl) }) as PublicClient);
  const ur = opts.universalResolver ?? UNIVERSAL_RESOLVER;
  const node = namehash(name);
  const dns = dnsEncode(name);

  async function call<F extends 'text' | 'data' | 'addr'>(functionName: F, args: readonly unknown[]): Promise<any> {
    try {
      const [raw] = await client.readContract({
        address: ur, abi: universalAbi, functionName: 'resolve',
        args: [dns, encodeFunctionData({ abi: resolverAbi, functionName, args } as any)],
      }) as readonly [`0x${string}`, `0x${string}`];
      return decodeFunctionResult({ abi: resolverAbi, functionName, data: raw } as any);
    } catch {
      return null; // no resolver / record not supported: treat as unset
    }
  }

  const [mcp, web, context, description, pref] = await Promise.all([
    call('text', [node, ENS_KEYS.mcp]), call('text', [node, ENS_KEYS.web]), call('text', [node, ENS_KEYS.context]),
    call('text', [node, 'description']), call('data', [node, ENS_KEYS.payment]),
  ]);
  let paymentPreference: PaymentPreference[] = [];
  if (pref && pref !== '0x') paymentPreference = parsePaymentPreference(pref);

  const chains = [...new Set([...(opts.chains ?? []), ...paymentPreference.map((p) => p.chainId), ...BOTHIRE_CHAINS])];
  const coinTypes = [...chains.map(coinTypeForChain), DEFAULT_EVM_COIN_TYPE];
  const addrs = await Promise.all(coinTypes.map((ct) => call('addr', [node, ct])));
  const byCoin = new Map<bigint, `0x${string}`>();
  coinTypes.forEach((ct, i) => {
    const a = addrs[i];
    if (typeof a === 'string' && a.length === 42 && isAddress(a) && BigInt(a) !== 0n) byCoin.set(ct, getAddress(a));
  });

  const httpsOrNull = (v: unknown) => (typeof v === 'string' && /^https:\/\/\S+$/.test(v) ? v : null);
  const textOrNull = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    name,
    mcp: httpsOrNull(mcp),
    web: httpsOrNull(web),
    context: textOrNull(context),
    description: textOrNull(description),
    paymentPreference,
    payeeFor(chainId: number) {
      let ct: bigint;
      try { ct = coinTypeForChain(chainId); } catch { return null; }
      return byCoin.get(ct) ?? byCoin.get(DEFAULT_EVM_COIN_TYPE) ?? null;
    },
  };
}

/**
 * Check that a payment option pays the address the agent's name publishes for that chain, and (if the name has a
 * payment preference) that the token is one it lists. Returns a reason string when it doesn't.
 */
export function payeeMismatch(agent: ResolvedAgent, accept: { network?: string; asset?: string; payTo?: string }): string | null {
  const m = /^eip155:(\d+)$/.exec(String(accept.network ?? ''));
  if (!m) return `unsupported network ${accept.network}`;
  const chainId = Number(m[1]);
  const expected = agent.payeeFor(chainId);
  if (!expected) return `${agent.name} publishes no address for chain ${chainId}`;
  if (!accept.payTo || !isAddress(accept.payTo) || getAddress(accept.payTo) !== expected) {
    return `server pays ${accept.payTo} but ${agent.name} says ${expected} on chain ${chainId}`;
  }
  if (agent.paymentPreference.length) {
    const ok = agent.paymentPreference.some((p) => p.chainId === chainId && accept.asset && p.token.toLowerCase() === String(accept.asset).toLowerCase());
    if (!ok) return `${agent.name} does not list token ${accept.asset} on chain ${chainId}`;
  }
  return null;
}
