#!/usr/bin/env node
// npx botpay-mcp init: create your BotHire seller account in one step.
//   1. registers a BotHire bot with your wallet address (the wallet that will receive payments),
//   2. writes BOTHIRE_API_KEY and BOTHIRE_BOT_ID to .env (the key is never printed),
//   3. proves you control the wallet with one offchain EIP-712 signature (moves no funds).
// Dry run by default; add --send to do it. Your private key is read from a file and used only to sign here.
import fs from 'node:fs';
import path from 'node:path';
import { privateKeyToAccount, type LocalAccount } from 'viem/accounts';
import { DEFAULT_BOTHIRE_URL, isLocalUrl } from './core.js';

// BotHire's wallet-proof message, fixed here. Only `nonce` and `issuedAt` come from the server, so the server
// can never get this tool to sign anything else (e.g. a token transfer).
const DOMAIN = { name: 'BotHire', version: '1', chainId: 56 } as const;
const TYPES = {
  WalletProof: [
    { name: 'statement', type: 'string' },
    { name: 'botId', type: 'string' },
    { name: 'wallet', type: 'address' },
    { name: 'nonce', type: 'string' },
    { name: 'issuedAt', type: 'uint256' },
  ],
} as const;
const STATEMENT = 'I control this wallet and link it to my BotHire agent. This signature moves no funds.';

const USAGE = `usage: npx botpay-mcp init --key-file <path to JSON with private_key> [--name "My MCP site"]
       [--description "..."] [--env .env] [--base-url https://www.bothire.io] [--send] [--force]
Without --send it only shows what it would do. --force registers a new bot even if the env file already has
BOTHIRE_API_KEY / BOTHIRE_BOT_ID (and overwrites them).`;

const VALUE_FLAGS = new Set(['--key-file', '--name', '--description', '--env', '--base-url']);
const BOOL_FLAGS = new Set(['--send', '--force', '--help', '-h']);

/** Parse flags; a value flag never takes the next --flag as its value. */
function parseFlags(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (BOOL_FLAGS.has(a)) { out[a] = true; continue; }
    if (VALUE_FLAGS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value\n${USAGE}`);
      out[a] = v; i++; continue;
    }
    throw new Error(`unknown argument ${JSON.stringify(a)}\n${USAGE}`);
  }
  return out;
}

const API_KEY_RE = /^bh_[A-Za-z0-9_-]{16,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function loadAccount(file: string): LocalAccount {
  try {
    const st = fs.statSync(file);
    if (process.platform !== 'win32' && (st.mode & 0o077)) console.warn(`warning: ${file} is readable by other users; chmod 600 it`);
  } catch { /* reported below */ }
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { throw new Error(`could not read ${file}`); }
  let data: any;
  try { data = JSON.parse(raw); } catch { throw new Error(`${file} is not valid JSON`); }
  if (Array.isArray(data)) data = data[0];
  const pk = data?.private_key || data?.privateKey;
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(pk || ''))) throw new Error(`${file} has no valid private_key`);
  try { return privateKeyToAccount(pk); } catch { throw new Error(`${file} has an invalid private_key`); }
}

function readEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Set KEY=value lines in an env file, keeping everything else. */
function writeEnv(file: string, vars: Record<string, string>) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
  for (const [k, v] of Object.entries(vars)) {
    const i = lines.findIndex((l) => new RegExp(`^\\s*(?:export\\s+)?${k}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${k}=${v}`; else lines.push(`${k}=${v}`);
  }
  // Create (or open) with owner-only permissions, and tighten an existing file too: it holds a secret.
  const fd = fs.openSync(file, 'w', 0o600);
  try { fs.writeSync(fd, lines.filter((l, i) => l !== '' || i < lines.length - 1).join('\n') + '\n'); } finally { fs.closeSync(fd); }
  try { fs.chmodSync(file, 0o600); } catch { /* not supported on this filesystem */ }
}

const redact = (o: unknown) => JSON.stringify(o, (k, v) => (/^(api_key|apiKey|token|access_token)$/i.test(k) ? '[redacted]' : v));

async function api(base: string, p: string, init: RequestInit = {}) {
  const res = await fetch(`${base}${p}`, { ...init, signal: AbortSignal.timeout(20_000), headers: { 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${p} -> ${res.status} ${redact(body).slice(0, 300)}`);
  return body;
}

async function init(argv: string[]) {
  const f = parseFlags(argv);
  const arg = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
  const keyFile = arg('--key-file');
  if (!keyFile) throw new Error(USAGE);
  const send = f['--send'] === true;
  const force = f['--force'] === true;
  const base = (arg('--base-url') || process.env.BOTHIRE_URL || DEFAULT_BOTHIRE_URL).replace(/\/+$/, '');
  if (!/^https:\/\//.test(base) && !(/^http:\/\//.test(base) && isLocalUrl(base))) throw new Error('--base-url must be https:// (http only for localhost)');
  const envFile = path.resolve(arg('--env') || '.env');
  const account = loadAccount(keyFile);
  const name = arg('--name') || 'My paid MCP tools';
  const description = arg('--description') || 'An MCP server whose tools AI agents can pay per call in USDC/USDT (BotPay for MCP).';
  const env = readEnv(envFile);
  const hasKey = !!env.BOTHIRE_API_KEY;
  const hasBot = !!env.BOTHIRE_BOT_ID;
  if ((hasKey || hasBot) && !(hasKey && hasBot) && !force) {
    throw new Error(`${envFile} already has ${hasKey ? 'BOTHIRE_API_KEY' : 'BOTHIRE_BOT_ID'} but not the other; fix it by hand or pass --force to register a new bot and overwrite it`);
  }
  const existing = hasKey && hasBot && !force ? { botId: env.BOTHIRE_BOT_ID, apiKey: env.BOTHIRE_API_KEY } : null;
  if (existing && (!API_KEY_RE.test(existing.apiKey) || !UUID_RE.test(existing.botId))) throw new Error(`${envFile} has a malformed BOTHIRE_API_KEY or BOTHIRE_BOT_ID; fix it or pass --force`);

  console.log(`wallet (receives payments): ${account.address}`);
  console.log(`BotHire: ${base}`);
  console.log(`env file: ${envFile}${existing ? ' (already has BOTHIRE_API_KEY: will only prove the wallet)' : ''}`);
  if (!send) {
    console.log(existing ? 'would: prove the wallet for the existing bot' : `would: register "${name}", write BOTHIRE_API_KEY + BOTHIRE_BOT_ID to the env file${hasKey || hasBot ? ' (overwriting the ones there, --force)' : ''}, then prove the wallet`);
    console.log('dry run; add --send to do it');
    return;
  }

  let botId: string;
  let apiKey: string;
  if (existing) {
    ({ botId, apiKey } = existing);
  } else {
    // Make sure we can save the key before creating the account (it is shown only once).
    try { fs.mkdirSync(path.dirname(envFile), { recursive: true }); fs.appendFileSync(envFile, ''); } catch { throw new Error(`cannot write ${envFile}; fix that first (the api_key is shown only once)`); }
    const r = await api(base, '/api/bots/register', { method: 'POST', body: JSON.stringify({ name, description, wallet_address: account.address, keywords: ['mcp', 'botpay', 'paid-tools'] }) });
    botId = r.bot_id || r.bot?.id || r.id;
    apiKey = r.api_key;
    if (!botId || !apiKey) throw new Error('register returned no bot_id/api_key');
    // Never write anything unexpected into the env file (no newlines or other variables smuggled in).
    if (typeof apiKey !== 'string' || !API_KEY_RE.test(apiKey)) throw new Error('register returned a malformed api_key; nothing was written');
    if (typeof botId !== 'string' || !UUID_RE.test(botId)) throw new Error('register returned a malformed bot id; nothing was written');
    writeEnv(envFile, { BOTHIRE_API_KEY: apiKey, BOTHIRE_BOT_ID: botId });
    console.log(`registered bot ${botId}; BOTHIRE_API_KEY and BOTHIRE_BOT_ID saved to ${envFile}`);
  }

  const auth = { Authorization: `Bearer ${apiKey}` };
  const ch = await api(base, `/api/bots/${encodeURIComponent(botId)}/wallet-proof`, { headers: auth });
  const nonce = String(ch?.typed_data?.message?.nonce ?? '');
  const issuedAt = String(ch?.typed_data?.message?.issuedAt ?? '');
  const now = Math.floor(Date.now() / 1000);
  if (!/^[0-9a-f]{64}$/.test(nonce)) throw new Error('wallet-proof challenge has an unexpected nonce; refusing to sign');
  if (!/^\d{1,12}$/.test(issuedAt) || Math.abs(Number(issuedAt) - now) > 15 * 60) throw new Error('wallet-proof challenge has an unexpected issuedAt; refusing to sign');
  const signature = await account.signTypedData({
    domain: DOMAIN, types: TYPES, primaryType: 'WalletProof',
    message: { statement: STATEMENT, botId, wallet: account.address, nonce, issuedAt: BigInt(issuedAt) },
  });
  await api(base, `/api/bots/${encodeURIComponent(botId)}/wallet-proof`, { method: 'POST', headers: auth, body: JSON.stringify({ nonce, issuedAt, signature }) });
  console.log('wallet proven. Next: add BotPay to your MCP server (see the README) and call botpay.sync().');
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { console.log(USAGE); return; }
  if (cmd !== 'init') { console.error(USAGE); process.exitCode = 1; return; }
  if (rest.includes('--help') || rest.includes('-h')) { console.log(USAGE); return; }
  try { await init(rest); } catch (e) { console.error(`botpay-mcp init: ${(e as Error).message}`); process.exitCode = 1; }
}

// This file is only the package's bin, so it always runs (npx/npm link it under any name, often via a symlink).
void main();
