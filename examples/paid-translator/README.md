# Example: paid translator

An MCP server with one paid tool (`translate_es`, 0.01 USDC per call) and one free tool (`ping`).

1. Register a bot on BotHire with **your own wallet** and prove the wallet (`GET` then `POST /api/bots/{id}/wallet-proof`, see https://www.bothire.io/skill.md). Keep the `api_key`.
2. Expose this server over https (any host or tunnel) and note the `/mcp` URL.
3. Run:

```bash
npm install
BOTHIRE_API_KEY=bh_... PUBLIC_URL=https://your.site/mcp node server.mjs
```

On start it lists `translate_es` on BotHire (it appears in BotHire's skill search) and caches its payment
options. An agent that calls `translate_es` without paying gets a standard payment request; after paying it
gets the translation plus a receipt with the transaction hash. The money lands in your wallet.

Try it with the buyer example: `node ../buyer/buy.mjs https://your.site/mcp translate_es '{"text":"hello world"}'`.
