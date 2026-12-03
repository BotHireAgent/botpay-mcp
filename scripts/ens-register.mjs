// Register an ENS name on Sepolia (ENSv2) for a paid MCP agent and publish its records:
//   - ENSIP-26 `agent-endpoint[mcp]` / `agent-endpoint[web]` / `agent-context` text records
//   - ENSIP-31 `payment-preference` data record (ERC-7930 interoperable addresses of the accepted stablecoins)
//   - ENSIP-11 per-chain `addr` records = the payee, so a buyer can check the server's payTo against the name
//   - `description` and `url` text records
// Dry run by default (prints what it would do). --send broadcasts. The key is read from a file and never printed.
//
// usage:
//   OWNER_KEY_FILE=/path/outside/repo/wallet.json \
//   node scripts/ens-register.mjs <label> --endpoint <https://…/mcp> --payee <0x…> \
//     [--web <https://…>] [--rails celo:USDC,celo:USDT,base:USDC] [--description "…"] [--send]
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  createPublicClient, createWalletClient, http, parseAbi, namehash, encodeFunctionData, getAddress, isAddress, toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

const RPC = process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com';
// ENSv2 on Sepolia (docs.ens.domains/learn/deployments)
const ETH_REGISTRAR = '0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3';
const PUBLIC_RESOLVER_V2 = '0xdc4a563d00f5c3012b699794eb9e13a561be386f';
const MOCK_USDC = '0x240b0316df57887dbbe58b586508b19e633a14aa'; // the Sepolia registrar's test payment token
const ONE_YEAR = 31536000n;

// Stablecoins BotPay settles, as (chainId, token). ENSIP-31 encodes each as an ERC-7930 interoperable address.
const RAILS = {
  'base:USDC': { chainId: 8453, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  'arbitrum:USDC': { chainId: 42161, token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
  'celo:USDC': { chainId: 42220, token: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C' },
  'celo:USDT': { chainId: 42220, token: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e' },
};

/** ERC-7930 v1 interoperable address for an EVM (eip155) chain + address. */
export function erc7930(chainId, address) {
  let ref = BigInt(chainId).toString(16);
  if (ref.length % 2) ref = '0' + ref;
  const refLen = (ref.length / 2).toString(16).padStart(2, '0');
  const addr = getAddress(address).slice(2).toLowerCase();
  return `0001` + `0000` + refLen + ref + '14' + addr;
}

/** ENSIP-11 coin type for an EVM chain (0x80000000 | chainId); Ethereum mainnet uses 60. */
const coinType = (chainId) => (chainId === 1 ? 60n : BigInt((0x80000000 | chainId) >>> 0));

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
const label = argv.find((a, i) => !a.startsWith('--') && !(argv[i - 1] || '').startsWith('--'));
const endpoint = flag('--endpoint');
const payee = flag('--payee');
const web = flag('--web');
const description = flag('--description') || 'A paid MCP agent. Call its tools and pay per call in stablecoins (BotPay for MCP).';
const rails = (flag('--rails') || 'celo:USDC,celo:USDT,base:USDC').split(',');
const send = argv.includes('--send');

const usage = 'usage: OWNER_KEY_FILE=… node scripts/ens-register.mjs <label> --endpoint https://…/mcp --payee 0x… [--web https://…] [--rails …] [--send]';
if (!label || !/^[a-z0-9-]{3,63}$/.test(label)) throw new Error(usage);
if (!endpoint || !/^https:\/\/[^\s]+$/.test(endpoint)) throw new Error('--endpoint must be an https URL\n' + usage);
if (!payee || !isAddress(payee)) throw new Error('--payee must be an address\n' + usage);
for (const r of rails) if (!RAILS[r]) throw new Error(`unknown rail ${r}`);

function loadAccount() {
  const file = process.env.OWNER_KEY_FILE;
  if (!file) throw new Error('Set OWNER_KEY_FILE to a JSON key file kept outside the repo.');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('OWNER_KEY_FILE is unreadable or not valid JSON'); }
  if (Array.isArray(data)) data = data[0];
  const pk = data?.private_key || data?.privateKey;
  try { return privateKeyToAccount(pk); } catch { throw new Error('OWNER_KEY_FILE has no valid private_key'); }
}

const registrarAbi = parseAbi([
  'function isAvailable(string label) view returns (bool)',
  'function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)',
  'function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)',
  'function commit(bytes32 commitment)',
  'function MIN_COMMITMENT_AGE() view returns (uint64)',
  'function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer)',
]);
const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function mint(address,uint256)',
]);
const resolverAbi = parseAbi([
  'function setText(bytes32 node, string key, string value)',
  'function setData(bytes32 node, string key, bytes value)',
  'function setAddr(bytes32 node, uint256 coinType, bytes addressBytes)',
  'function setAddr(bytes32 node, address a)',
  'function multicall(bytes[] data) returns (bytes[])',
  'function text(bytes32 node, string key) view returns (string)',
]);

const name = `${label}.eth`;
const node = namehash(name);
const preference = '0x' + [...new Set(rails)].map((r) => erc7930(RAILS[r].chainId, RAILS[r].token)).join('');
const chains = [...new Set(rails.map((r) => RAILS[r].chainId))];
const context = [
  `# ${name}`,
  description,
  '',
  `- MCP endpoint: ${endpoint}`,
  `- Pays to: ${getAddress(payee)}`,
  `- Accepts: ${rails.join(', ')}`,
  '- How to pay: call a tool; an unpaid call returns the payment requirements; sign one stablecoin transfer authorization and call again (BotPay for MCP).',
].join('\n');

const records = [
  ['text', 'agent-endpoint[mcp]', endpoint],
  ...(web ? [['text', 'agent-endpoint[web]', web]] : []),
  ['text', 'agent-context', context],
  ['text', 'description', description],
  ...(web ? [['text', 'url', web]] : []),
  ['data', 'payment-preference', preference],
];

const pc = createPublicClient({ chain: sepolia, transport: http(RPC) });
const account = loadAccount();
const wc = createWalletClient({ account, chain: sepolia, transport: http(RPC) });

async function main() {
  console.log(`name ${name} (node ${node})\nowner ${account.address}\npayee ${getAddress(payee)} on chains ${chains.join(', ')}`);
  for (const [kind, key, value] of records) console.log(`  ${kind} ${key} = ${kind === 'data' ? value : JSON.stringify(value).slice(0, 120)}`);

  const available = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'isAvailable', args: [label] });
  const calls = [
    ...records.map(([kind, key, value]) => kind === 'text'
      ? encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [node, key, value] })
      : encodeFunctionData({ abi: resolverAbi, functionName: 'setData', args: [node, key, value] })),
    encodeFunctionData({ abi: resolverAbi, functionName: 'setAddr', args: [node, getAddress(payee)] }),
    ...chains.map((c) => encodeFunctionData({ abi: resolverAbi, functionName: 'setAddr', args: [node, coinType(c), getAddress(payee)] })),
  ];

  if (!available) {
    console.log(`${name} is not available (already registered). Records only.`);
  } else {
    const [base, premium] = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'getRegisterPrice', args: [label, ONE_YEAR, MOCK_USDC] });
    const price = base + premium;
    console.log(`register price ${price} (test token units) for 1 year`);
    if (!send) { console.log('dry run; pass --send to register and set the records'); return; }

    const bal = await pc.readContract({ address: MOCK_USDC, abi: erc20, functionName: 'balanceOf', args: [account.address] });
    if (bal < price) await waitTx('mint test token', await wc.writeContract({ address: MOCK_USDC, abi: erc20, functionName: 'mint', args: [account.address, price - bal + 1_000_000n] }));
    const allowance = await pc.readContract({ address: MOCK_USDC, abi: erc20, functionName: 'allowance', args: [account.address, ETH_REGISTRAR] });
    if (allowance < price) await waitTx('approve', await wc.writeContract({ address: MOCK_USDC, abi: erc20, functionName: 'approve', args: [ETH_REGISTRAR, price] }));

    const secret = toHex(randomBytes(32));
    const zero = '0x0000000000000000000000000000000000000000';
    const ref = '0x' + '00'.repeat(32);
    const commitment = await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'makeCommitment', args: [label, account.address, secret, zero, PUBLIC_RESOLVER_V2, ONE_YEAR, ref] });
    const commitReceipt = await waitTx('commit', await wc.writeContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'commit', args: [commitment] }));
    const minAge = BigInt(await pc.readContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'MIN_COMMITMENT_AGE' }));
    const committedAt = (await pc.getBlock({ blockNumber: commitReceipt.blockNumber })).timestamp;
    // Wait on chain time, not wall time: the commitment must be older than MIN_COMMITMENT_AGE in a block the
    // registrar will see (load-balanced RPCs can lag a few blocks).
    console.log(`waiting for the commitment to mature (${minAge}s of chain time)…`);
    for (;;) {
      await new Promise((r) => setTimeout(r, 6000));
      const now = (await pc.getBlock()).timestamp;
      if (now > committedAt + minAge + 12n) break;
    }
    await waitTx('register', await wc.writeContract({ address: ETH_REGISTRAR, abi: registrarAbi, functionName: 'register', args: [label, account.address, secret, zero, PUBLIC_RESOLVER_V2, ONE_YEAR, MOCK_USDC, ref] }));
  }
  if (!send) { console.log('dry run; pass --send to set the records'); return; }
  await waitTx('set records', await wc.writeContract({ address: PUBLIC_RESOLVER_V2, abi: resolverAbi, functionName: 'multicall', args: [calls] }));
  const check = await pc.readContract({ address: PUBLIC_RESOLVER_V2, abi: resolverAbi, functionName: 'text', args: [node, 'agent-endpoint[mcp]'] });
  console.log(`resolver now says agent-endpoint[mcp] = ${check}`);
}

async function waitTx(what, hash) {
  console.log(`${what}: ${hash}`);
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${what} reverted: ${hash}`);
  return r;
}

main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
