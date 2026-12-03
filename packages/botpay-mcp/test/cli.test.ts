// The bin, run the way npx runs it: through a file named `botpay-mcp` (not cli.js).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

const CLI = path.resolve(__dirname, '../dist/cli.js');
let dir: string;
let wrapper: string;
let keyFile: string;

function run(args: string[], cwd = dir): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [wrapper, ...args], { cwd, env: { ...process.env, BOTHIRE_URL: '' } });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

beforeAll(() => {
  if (!fs.existsSync(CLI)) throw new Error('run npm run build first');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botpay-cli-'));
  wrapper = path.join(dir, 'botpay-mcp');
  fs.writeFileSync(wrapper, `import(${JSON.stringify(pathToFileURL(CLI).href)});\n`);
  keyFile = path.join(dir, 'key.json');
  fs.writeFileSync(keyFile, JSON.stringify({ private_key: generatePrivateKey() }), { mode: 0o600 });
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('botpay-mcp bin', () => {
  it('--help prints usage and exits 0 when run under its bin name', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/usage: npx botpay-mcp init/);
  });

  it('an unknown command exits 1', async () => {
    expect((await run(['nope'])).code).toBe(1);
  });

  it('a value flag never swallows the next flag', async () => {
    const r = await run(['init', '--key-file', '--send']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--key-file needs a value/);
  });

  it('refuses a half-filled env file (export lines too) unless --force', async () => {
    const env = path.join(dir, 'half.env');
    fs.writeFileSync(env, 'export BOTHIRE_API_KEY=bh_aaaaaaaaaaaaaaaaaaaa\n');
    const r = await run(['init', '--key-file', keyFile, '--env', env]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/already has BOTHIRE_API_KEY/);
    const f = await run(['init', '--key-file', keyFile, '--env', env, '--force']);
    expect(f.code).toBe(0);
    expect(f.out).toMatch(/overwriting/);
  });

  it('never writes a malformed api_key from the server into the env file', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bot_id: '11111111-2222-3333-4444-555555555555', api_key: 'bh_x\nEVIL=1' }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const { port } = srv.address() as AddressInfo;
    const env = path.join(dir, 'new.env');
    const r = await run(['init', '--key-file', keyFile, '--env', env, '--base-url', `http://127.0.0.1:${port}`, '--send']);
    srv.close();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/malformed api_key/);
    expect(fs.readFileSync(env, 'utf8')).not.toMatch(/EVIL|BOTHIRE_API_KEY/);
  });

  it('writes the env file owner-only', async () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/bots/register') return res.end(JSON.stringify({ bot_id: id, api_key: 'bh_' + 'k'.repeat(24) }));
      res.end(JSON.stringify({ typed_data: { message: { nonce: 'x', issuedAt: '0' } } }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const { port } = srv.address() as AddressInfo;
    const env = path.join(dir, 'ok.env');
    const r = await run(['init', '--key-file', keyFile, '--env', env, '--base-url', `http://127.0.0.1:${port}`, '--send']);
    srv.close();
    // Saved before the (deliberately bad) wallet-proof challenge is refused.
    expect(r.err).toMatch(/unexpected nonce/);
    expect(fs.readFileSync(env, 'utf8')).toContain(`BOTHIRE_BOT_ID=${id}`);
    if (process.platform !== 'win32') expect(fs.statSync(env).mode & 0o777).toBe(0o600);
  });
});
