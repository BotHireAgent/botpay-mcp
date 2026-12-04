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
import {
  createPublicClient, decodeFunctionResult, encodeFunctionData, getAddress, http,
  isAddress, namehash, parseAbi, stringToBytes, toHex, type PublicClient,
} from 'viem';
import { normalize } from 'viem/ens';

/** The ENS Universal Resolver (same address on mainnet and Sepolia). */
export const UNIVERSAL_RESOLVER = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
export const ENS_KEYS = { mcp: 'agent-endpoint[mcp]', web: 'agent-endpoint[web]', context: 'agent-context', payment: 'payment-preference' } as const;

const resolverAbi = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function data(bytes32 node, string key) view returns (bytes)',
  'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
]);
const universalAbi = parseAbi([
  'function resolve(bytes name, bytes data) view returns (bytes, address)',
  'error ResolverNotFound(bytes name)',
  'error ResolverNotContract(bytes name, address resolver)',
  'error UnsupportedResolverProfile(bytes4 selector)',
  'error ResolverError(bytes errorData)',
]);
/** Universal Resolver reverts that mean "this name has no such record". Anything else (RPC down, rate limit,
 * a resolver that errors) fails the whole lookup: a missing read must never relax a payment check.
 * UnsupportedResolverProfile on `data()` means "no token restriction": the payee is still enforced, and only the
 * four built-in USDC/USDT rails can be paid at all. */
const NO_RECORD_ERRORS = new Set(['ResolverNotFound', 'ResolverNotContract', 'UnsupportedResolverProfile']);

/** ENSIP-11 coin type for an EVM chain id (Ethereum mainnet is 60). */
export function coinTypeForChain(chainId: number): bigint {
  if (!Number.isInteger(chainId) || chainId <= 0 || chainId >= 0x80000000) throw new Error(`bad chain id ${chainId}`);
  return chainId === 1 ? 60n : BigInt((0x80000000 | chainId) >>> 0);
}
/** ENSIP-19 default EVM coin type: an address valid on every EVM chain. */
export const DEFAULT_EVM_COIN_TYPE = 0x80000000n;

/** DNS wire-format name (what the Universal Resolver takes). Labels are 1-255 bytes. */
export function dnsEncode(name: string): `0x${string}` {
  const out: number[] = [];
  for (const label of name.split('.')) {
    const b = stringToBytes(label);
    if (!b.length || b.length > 255) throw new Error(`bad ENS label in ${name}`);
    out.push(b.length, ...b);
  }
  out.push(0);
  return toHex(Uint8Array.from(out));
}

export interface PaymentPreference { chainId: number; token: `0x${string}` }

/** ERC-7930 v1 interoperable address of a token on an EVM (eip155) chain. */
export function erc7930(chainId: number, token: string): `0x${string}` {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`bad chain id ${chainId}`);
  if (!isAddress(token)) throw new Error(`bad token address ${token}`);
  let ref = BigInt(chainId).toString(16);
  if (ref.length % 2) ref = '0' + ref;
  return `0x0001` + `0000` + (ref.length / 2).toString(16).padStart(2, '0') + ref + '14' + getAddress(token).slice(2).toLowerCase() as `0x${string}`;
}

/** ENSIP-31 payment-preference value: the entries' ERC-7930 addresses, concatenated, most preferred first. */
export function encodePaymentPreference(prefs: PaymentPreference[]): `0x${string}` {
  return ('0x' + prefs.map((p) => erc7930(p.chainId, p.token).slice(2)).join('')) as `0x${string}`;
}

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
  /** ENSIP-31 payment preference (EVM token entries), most preferred first. */
  paymentPreference: PaymentPreference[];
  /** True when the name publishes a payment-preference record at all (then only listed tokens are paid). */
  hasPaymentPreference: boolean;
  /** The address the name says it is paid to on a chain (chain-specific record, else the default EVM record). */
  payeeFor(chainId: number): `0x${string}` | null;
}

export interface ResolveOptions {
  /** Which ENS to read (default 'mainnet'). Names on Sepolia are free to register: use them for testing only. */
  network?: 'mainnet' | 'sepolia';
  /** A viem public client on the chain that holds the ENS registry (overrides `network` and `rpcUrl`). */
  client?: PublicClient;
  /** RPC URL for `network` (default: viem's public RPC for that chain). */
  rpcUrl?: string;
  universalResolver?: `0x${string}`;
  /** Chains to look up payee addresses for (default: the ones in payment-preference, plus BotHire's rails). */
  chains?: number[];
}

/** Chains whose payee is always looked up: every chain BotPay settles on. */
const BOTHIRE_CHAINS = [8453, 42161, 42220];

/** Resolve an agent's ENS name to its MCP endpoint, payment preference and payee addresses. */
export async function resolveAgent(ensName: string, opts: ResolveOptions = {}): Promise<ResolvedAgent> {
  const name = normalize(ensName);
  const network = opts.network ?? 'mainnet';
  if (network !== 'mainnet' && network !== 'sepolia') throw new Error(`unknown ENS network ${network}`);
  let client = opts.client;
  if (!client) {
    const { mainnet, sepolia } = await import('viem/chains');
    client = createPublicClient({ chain: network === 'sepolia' ? sepolia : mainnet, transport: http(opts.rpcUrl) }) as PublicClient;
  }
  const rpc = client;
  const ur = opts.universalResolver ?? UNIVERSAL_RESOLVER;
  const node = namehash(name);
  const dns = dnsEncode(name);

  async function call<F extends 'text' | 'data' | 'addr'>(functionName: F, args: readonly unknown[], displayOnly = false): Promise<any> {
    try {
      const [raw] = await rpc.readContract({
        address: ur, abi: universalAbi, functionName: 'resolve',
        args: [dns, encodeFunctionData({ abi: resolverAbi, functionName, args } as any)],
      }) as readonly [`0x${string}`, `0x${string}`];
      return decodeFunctionResult({ abi: resolverAbi, functionName, data: raw } as any);
    } catch (e) {
      // Match by name, not instanceof: a client from another viem copy throws that copy's error classes.
      let errorName: string | undefined;
      for (let x: any = e, i = 0; x && i < 10; x = x.cause, i++) {
        if (x?.name === 'ContractFunctionRevertedError') { errorName = x.data?.errorName; break; }
      }
      if (errorName && NO_RECORD_ERRORS.has(errorName)) return null;
      // A resolver that reverts on a display-only record (web link, context, description) doesn't loosen any check.
      if (displayOnly && errorName === 'ResolverError') return null;
      throw new Error(`ENS lookup for ${name} failed (${functionName}): ${(e as Error)?.message?.split('\n')[0] ?? e}`);
    }
  }

  const [mcp, web, context, description, pref] = await Promise.all([
    call('text', [node, ENS_KEYS.mcp]), call('text', [node, ENS_KEYS.web], true), call('text', [node, ENS_KEYS.context], true),
    call('text', [node, 'description'], true), call('data', [node, ENS_KEYS.payment]),
  ]);
  const hasPaymentPreference = typeof pref === 'string' && pref !== '0x';
  const paymentPreference = hasPaymentPreference ? parsePaymentPreference(pref) : [];

  // ENSIP-11 coin types only exist for chain ids below 2^31; larger ones simply get no payee (payeeFor -> null).
  const chains = [...new Set([...(opts.chains ?? []), ...paymentPreference.map((p) => p.chainId), ...BOTHIRE_CHAINS])]
    .filter((c) => Number.isInteger(c) && c > 0 && c < 0x80000000);
  const coinTypes = [...chains.map(coinTypeForChain), DEFAULT_EVM_COIN_TYPE];
  const addrs = await Promise.all(coinTypes.map((ct) => call('addr', [node, ct])));
  // Per coin type: an address, 'unset' (empty record: ENSIP-19 falls back to the default), or 'invalid'.
  const byCoin = new Map<bigint, `0x${string}` | 'unset' | 'invalid'>();
  coinTypes.forEach((ct, i) => {
    const a = addrs[i];
    if (a == null || a === '0x') byCoin.set(ct, 'unset');
    else if (typeof a === 'string' && a.length === 42 && isAddress(a, { strict: false }) && BigInt(a) !== 0n) byCoin.set(ct, getAddress(a));
    else byCoin.set(ct, 'invalid');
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
    hasPaymentPreference,
    payeeFor(chainId: number) {
      let ct: bigint;
      try { ct = coinTypeForChain(chainId); } catch { return null; }
      const own = byCoin.get(ct);
      if (own === undefined || own === 'invalid') return null; // not looked up, or a malformed record: no fallback
      if (own !== 'unset') return own;
      const dflt = byCoin.get(DEFAULT_EVM_COIN_TYPE);
      return dflt && dflt !== 'unset' && dflt !== 'invalid' ? dflt : null;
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
  if (agent.hasPaymentPreference) {
    const ok = agent.paymentPreference.some((p) => p.chainId === chainId && accept.asset && p.token.toLowerCase() === String(accept.asset).toLowerCase());
    if (!ok) return `${agent.name} does not list token ${accept.asset} on chain ${chainId}`;
  }
  return null;
}
