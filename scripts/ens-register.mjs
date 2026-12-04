// Register an ENS name on Sepolia (ENSv2) for a paid MCP agent and publish its records. SEPOLIA ONLY: it uses the
// Sepolia ENSv2 contracts and pays the registration in the registrar's test token, which it mints.
//   - ENSIP-26 `agent-endpoint[mcp]` / `agent-endpoint[web]` / `agent-context` text records
//   - ENSIP-31 `payment-preference` data record (ERC-7930 addresses of the accepted stablecoins, in --rails order)
//   - ENSIP-9/11/19 `addr` records = the payee: Ethereum, each rail's chain, and the default EVM address
//   - `description` and `url` text records
// ENSv2 names keep their records in a resolver the owner controls. The script deploys a PermissionedResolver
// (through the ENS VerifiableFactory) granted to the name's owner, unless --resolver names one you already have.
// Dry run by default: it runs every read-only check and prints the plan. --send broadcasts.
// The key is read from a file and never printed.
//
// usage (build the package first: npm run build):
//   OWNER_KEY_FILE=/path/outside/repo/wallet.json \
//   node scripts/ens-register.mjs <label> --endpoint <https://…/mcp> --payee <0x…> \
//     [--web <https://…>] [--rails celo:USDC,celo:USDT,base:USDC] [--description "…"] [--years 1]
//     [--resolver 0x…] [--secret 0x…] [--send]
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  createPublicClient, createWalletClient, http, parseAbi, namehash, encodeFunctionData, getAddress, isAddress, toHex,
  parseEventLogs, labelhash,
} from 'viem';
import { normalize } from 'viem/ens';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { coinTypeForChain, dnsEncode, encodePaymentPreference, resolveAgent, DEFAULT_EVM_COIN_TYPE } from 'botpay-mcp/ens';
import { KNOWN_RAILS } from 'botpay-mcp/buyer';

const RPC = process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com';
// ENSv2 on Sepolia (docs.ens.domains/learn/deployments)
const ETH_REGISTRAR = '0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3';
const ETH_REGISTRY = '0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4';
const VERIFIABLE_FACTORY = '0xda70306c98e97ece36f997a21368e53298572991';
const PERMISSIONED_RESOLVER_IMPL = '0x115eb53f0c60696633855f90b138178fb40b2b2c';
const MOCK_USDC = '0x240b0316df57887dbbe58b586508b19e633a14aa'; // the Sepolia registrar's test payment token
// PermissionedResolverLib roles: SET_ADDRESS, SET_TEXT, SET_DATA, each with its admin role (bit << 128).
const ROLES = (1n << 0n) | (1n << 4n) | (1n << 24n);
const RESOLVER_ROLES = ROLES | (ROLES << 128n);
const STATUS_REGISTERED = 2;

const usage = 'usage: OWNER_KEY_FILE=… node scripts/ens-register.mjs <label> --endpoint https://…/mcp --payee 0x… [--web https://…] [--rails …] [--description …] [--years 1] [--resolver 0x…] [--secret 0x…] [--send]';
let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true, strict: true,
    options: {
      endpoint: { type: 'string' }, payee: { type: 'string' }, web: { type: 'string' }, rails: { type: 'string' },
      description: { type: 'string' }, years: { type: 'string' }, resolver: { type: 'string' }, secret: { type: 'string' },
      send: { type: 'boolean' },
    },
  });
} catch (e) { throw new Error(`${e.message}\n${usage}`); }
const { values: o, positionals } = parsed;
if (positionals.length !== 1) throw new Error(usage);
const label = positionals[0];
const name = `${label}.eth`;
let normalized;
try { normalized = normalize(name); } catch { normalized = null; }
if (normalized !== name || !/^[a-z0-9-]{3,63}$/.test(label)) throw new Error(`"${label}" must be an already-normalized ENS label of 3-63 [a-z0-9-]\n${usage}`);
if (!o.endpoint || !/^https:\/\/\S+$/.test(o.endpoint)) throw new Error('--endpoint must be an https URL\n' + usage);
if (o.web && !/^https:\/\/\S+$/.test(o.web)) throw new Error('--web must be an https URL');
if (!o.payee || !isAddress(o.payee)) throw new Error('--payee must be an address\n' + usage);
if (o.resolver && !isAddress(o.resolver)) throw new Error('--resolver must be an address');
if (o.secret && !/^0x[0-9a-fA-F]{64}$/.test(o.secret)) throw new Error('--secret must be 32 bytes hex (printed by an earlier run)');
const years = Number(o.years ?? 1);
if (!Number.isInteger(years) || years < 1 || years > 10) throw new Error('--years must be 1-10');
const duration = BigInt(years) * 31536000n;
const payee = getAddress(o.payee);
const description = o.description || 'A paid MCP agent. Call its tools and pay per call in stablecoins (BotPay for MCP).';
const rails = [...new Set((o.rails || 'celo:USDC,celo:USDT,base:USDC').split(',').map((r) => r.trim()).filter(Boolean))];
if (!rails.length) throw new Error('--rails must list at least one rail');
const railInfo = rails.map((r) => {
  const k = KNOWN_RAILS.find((x) => x.rail === r);
  if (!k) throw new Error(`unknown rail ${r} (use ${KNOWN_RAILS.map((x) => x.rail).join(', ')})`);
  return { rail: r, chainId: Number(k.network.split(':')[1]), token: k.asset };
});
const send = !!o.send;

function loadAccount() {
  const file = process.env.OWNER_KEY_FILE;
  if (!file) throw new Error('Set OWNER_KEY_FILE to a JSON key file kept outside the repo.');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('OWNER_KEY_FILE is unreadable or not valid JSON'); }
  if (Array.isArray(data)) data = data[0];
  let pk = String(data?.private_key || data?.privateKey || '');
  if (pk && !pk.startsWith('0x')) pk = '0x' + pk;
  try { return privateKeyToAccount(pk); } catch { throw new Error('OWNER_KEY_FILE has no valid private_key'); }
}

const registrarAbi = parseAbi([
  'function isAvailable(string label) view returns (bool)',
  'function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)',
  'function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)',
  'function commit(bytes32 commitment)',
  'function commitmentAt(bytes32 commitment) view returns (uint64)',
  'function MIN_COMMITMENT_AGE() view returns (uint64)',
  'function MAX_COMMITMENT_AGE() view returns (uint64)',
  'function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer)',
]);
const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function mint(address,uint256)',
]);
const resolverAbi = parseAbi([
  'function setText(bytes name, string key, string value)',
  'function setData(bytes name, string key, bytes value)',
  'function setAddress(bytes name, uint256 coinType, bytes addressBytes)',
  'function multicall(bytes[] calls) returns (bytes[])',
  'function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)',
  'function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)',
]);
const factoryAbi = parseAbi([
  'function deployProxy(address implementation, uint256 salt, bytes data) returns (address)',
  'event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)',
]);
const registryAbi = parseAbi([
  'function getResolver(string label) view returns (address)',
  'function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))',
  'function setResolver(uint256 anyId, address resolver)',
]);

const node = namehash(name);
const dns = dnsEncode(name);
const preference = encodePaymentPreference(railInfo.map(({ chainId, token }) => ({ chainId, token })));
const chains = [...new Set(railInfo.map((r) => r.chainId))];
const context = [
  `# ${name}`,
  description,
  '',
  `- MCP endpoint: ${o.endpoint}`,
  `- Pays to: ${payee}`,
  `- Accepts: ${rails.join(', ')}`,
  '- How to pay: call a tool; an unpaid call returns the payment requirements; sign one stablecoin transfer authorization and call again (BotPay for MCP).',
].join('\n');
const records = [
  ['text', 'agent-endpoint[mcp]', o.endpoint],
  ...(o.web ? [['text', 'agent-endpoint[web]', o.web]] : []),
  ['text', 'agent-context', context],
  ['text', 'description', description],
  ...(o.web ? [['text', 'url', o.web]] : []),
  ['data', 'payment-preference', preference],
];
const coinTypes = [60n, ...chains.map(coinTypeForChain), DEFAULT_EVM_COIN_TYPE];
const calls = [
  ...records.map(([kind, key, value]) => encodeFunctionData({ abi: resolverAbi, functionName: kind === 'text' ? 'setText' : 'setData', args: [dns, key, value] })),
  ...coinTypes.map((ct) => encodeFunctionData({ abi: resolverAbi, functionName: 'setAddress', args: [dns, ct, payee] })),
];

const pc = createPublicClient({ chain: sepolia, transport: http(RPC) });
const account = loadAccount();
const wc = createWalletClient({ account, chain: sepolia, transport: http(RPC) });

async function main() {
  console.log(`name ${name} (node ${node})\nowner ${account.address}\npayee ${payee} (Ethereum, chains ${chains.join(', ')}, default EVM)`);
  for (const [kind, key, value] of records) console.log(`  ${kind} ${key} = ${kind === 'data' ? value : JSON.stringify(value).slice(0, 120)}`);

  // Every read-only check runs before anything is sent (and in the dry run).
  const available = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'isAvailable', args: [label] });
  let state;
  if (!available) {
    state = await pc.readContract({ address: ETH_REGISTRY, abi: registryAbi, functionName: 'getState', args: [BigInt(labelhash(label))] });
    const now = (await pc.getBlock()).timestamp;
    if (state.status !== STATUS_REGISTERED || state.expiry <= now) throw new Error(`${name} is not available and not an active registration (status ${state.status}, expiry ${state.expiry})`);
    if (getAddress(state.latestOwner) !== account.address) throw new Error(`${name} is owned by ${state.latestOwner}, not ${account.address}`);
    console.log(`${name} is already yours (expires ${new Date(Number(state.expiry) * 1000).toISOString()}): records only`);
  } else {
    const [base, premium] = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'getRegisterPrice', args: [label, duration, MOCK_USDC] });
    console.log(`${name} is available: ${years} year(s) cost ${base + premium} test-token units (minted if needed)`);
  }
  const canSet = async (addr) => {
    try { return await pc.readContract({ address: addr, abi: resolverAbi, functionName: 'hasRootRoles', args: [ROLES, account.address] }); } catch { return false; }
  };
  let resolver = o.resolver && getAddress(o.resolver);
  let current = null;
  if (resolver && !(await canSet(resolver))) throw new Error(`${account.address} cannot set records on ${resolver}`);
  if (!available) {
    current = getAddress(await pc.readContract({ address: ETH_REGISTRY, abi: registryAbi, functionName: 'getResolver', args: [label] }));
    // Re-running on your own name reuses its resolver when you can write to it (no new deploy, no lost records).
    if (!resolver && BigInt(current) !== 0n && (await canSet(current))) resolver = current;
    if (resolver && resolver !== current) {
      try {
        await pc.simulateContract({ account: account.address, address: ETH_REGISTRY, abi: registryAbi, functionName: 'setResolver', args: [state.tokenId, resolver] });
      } catch (e) { throw new Error(`${account.address} cannot change the resolver of ${name}: ${e.shortMessage || e.message}`); }
    }
  }
  const plan = [
    resolver ? `use resolver ${resolver}${resolver === current ? ' (already set on the name)' : ''}` : 'deploy a PermissionedResolver for the owner',
    available ? 'commit, wait, register' : 'point the name at the resolver (if it is not already)',
    `set ${records.length} records and ${coinTypes.length} addresses in one transaction`,
    'read everything back through the Universal Resolver',
  ];
  console.log('plan:\n' + plan.map((p, i) => `  ${i + 1}. ${p}`).join('\n'));
  if (!send) { console.log('dry run: nothing sent. Add --send.'); return; }

  if (!resolver) {
    const init = encodeFunctionData({ abi: resolverAbi, functionName: 'initialize', args: [[{ account: account.address, roleBitmap: RESOLVER_ROLES }], []] });
    const r = await waitTx('deploy resolver', await wc.writeContract({ address: VERIFIABLE_FACTORY, abi: factoryAbi, functionName: 'deployProxy', args: [PERMISSIONED_RESOLVER_IMPL, BigInt(toHex(randomBytes(16))), init] }));
    const ev = parseEventLogs({ abi: factoryAbi, logs: r.logs, eventName: 'ProxyDeployed' })[0];
    if (!ev) throw new Error(`resolver deployed but no ProxyDeployed event; find its address in tx ${r.transactionHash} and pass --resolver`);
    resolver = getAddress(ev.args.proxyAddress);
    console.log(`resolver ${resolver} (if a later step fails, re-run with --resolver ${resolver})`);
  }

  if (!available) {
    if (current !== resolver) await waitTx('set resolver', await wc.writeContract({ address: ETH_REGISTRY, abi: registryAbi, functionName: 'setResolver', args: [state.tokenId, resolver] }));
  } else {
    const [base, premium] = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'getRegisterPrice', args: [label, duration, MOCK_USDC] });
    const price = base + premium;
    const bal = await pc.readContract({ address: MOCK_USDC, abi: erc20, functionName: 'balanceOf', args: [account.address] });
    if (bal < price) await waitTx('mint test token', await wc.writeContract({ address: MOCK_USDC, abi: erc20, functionName: 'mint', args: [account.address, price - bal + 1_000_000n] }));
    const allowance = await pc.readContract({ address: MOCK_USDC, abi: erc20, functionName: 'allowance', args: [account.address, ETH_REGISTRAR] });
    if (allowance < price) await waitTx('approve', await wc.writeContract({ address: MOCK_USDC, abi: erc20, functionName: 'approve', args: [ETH_REGISTRAR, price] }));

    const secret = o.secret ?? toHex(randomBytes(32));
    const zero = '0x0000000000000000000000000000000000000000';
    const ref = '0x' + '00'.repeat(32);
    const commitment = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'makeCommitment', args: [label, account.address, secret, zero, resolver, duration, ref] });
    let committedAt = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'commitmentAt', args: [commitment] });
    if (!committedAt) {
      console.log(`commit secret ${secret} (re-run with --secret and --resolver to reuse this commitment)`);
      const r = await waitTx('commit', await wc.writeContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'commit', args: [commitment] }));
      committedAt = (await pc.getBlock({ blockNumber: r.blockNumber })).timestamp;
    }
    const minAge = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'MIN_COMMITMENT_AGE' });
    const maxAge = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'MAX_COMMITMENT_AGE' });
    // Wait on chain time, not wall time (load-balanced RPCs lag a few blocks), with a bound.
    console.log(`waiting for the commitment to mature (${minAge}s of chain time)…`);
    const deadline = Date.now() + (Number(minAge) + 600) * 1000;
    for (;;) {
      const now = (await pc.getBlock()).timestamp;
      if (now >= committedAt + maxAge) throw new Error('the commitment expired; run again without --secret');
      if (now > committedAt + minAge + 12n) break;
      if (Date.now() > deadline) throw new Error('timed out waiting for the commitment to mature (RPC stuck?)');
      await new Promise((r) => setTimeout(r, 6000));
    }
    await waitTx('register', await wc.writeContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'register', args: [label, account.address, secret, zero, resolver, duration, MOCK_USDC, ref] }));
  }

  const r = await waitTx('set records', await wc.writeContract({ address: resolver, abi: resolverAbi, functionName: 'multicall', args: [calls] }));

  // Read back the way a buyer will: through the Universal Resolver, with the SDK's own parser. Wait until the RPC
  // has the block with our records.
  // Load-balanced RPCs can answer from a node a block behind: retry a few times before calling it a failure.
  let problems = [];
  let agent;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((res) => setTimeout(res, 5000));
    if ((await pc.getBlockNumber()) < r.blockNumber) { problems = ['the RPC has not reached the records block yet']; continue; }
    try { agent = await resolveAgent(name, { client: pc, chains: [1, ...chains] }); } catch (e) { problems = [e.message]; continue; }
    problems = [];
    if (agent.mcp !== o.endpoint) problems.push(`agent-endpoint[mcp] reads ${agent.mcp}`);
    if (JSON.stringify(agent.paymentPreference.map((p) => [p.chainId, p.token.toLowerCase()])) !== JSON.stringify(railInfo.map((x) => [x.chainId, x.token.toLowerCase()]))) problems.push('payment-preference reads back different');
    for (const c of [1, ...chains]) if (agent.payeeFor(c) !== payee) problems.push(`payee on chain ${c} reads ${agent.payeeFor(c)}`);
    if (!problems.length) break;
  }
  if (problems.length) throw new Error(`records did not read back (re-run with --resolver ${resolver} to retry without a new deploy):\n  ` + problems.join('\n  '));
  console.log(`${name} resolves: endpoint ${agent.mcp}, pays ${payee}, accepts ${rails.join(', ')}`);
}

async function waitTx(what, hash) {
  console.log(`${what}: ${hash}`);
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${what} reverted: ${hash}`);
  return r;
}

main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
