# Example: paid translator

An MCP server with one paid tool (`translate_es`, 0.01 USD per call, paid in USDC or USDT) and one free tool (`ping`).

1. Create your BotHire seller account with **your own wallet**: `npx botpay-mcp init --key-file ./wallet.json --send`
   (registers, writes `BOTHIRE_API_KEY` to `.env`, proves the wallet; run it without `--send` first to see what it does).
2. Expose this server over https (any host or tunnel) and note the `/mcp` URL.
3. Run:

```bash
npm install
PUBLIC_URL=https://your.site/mcp node --env-file=.env server.mjs
```

On start it lists `translate_es` on BotHire (it appears in BotHire's skill search) and caches its payment
options. An agent that calls `translate_es` without paying gets a standard payment request; after paying it
gets the translation plus a receipt with the transaction hash. The money lands in your wallet.

Try it with the buyer example: `node ../buyer/buy.mjs https://your.site/mcp translate_es '{"text":"hello world"}'`.
