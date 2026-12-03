# Hosted demo of the paid translator. Build from the repo root:
#   docker build -f examples/paid-translator/deploy/Dockerfile -t botpay-demo:<tag> .
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/botpay-mcp/package.json packages/botpay-mcp/
COPY examples/paid-translator/package.json examples/paid-translator/
COPY examples/buyer/package.json examples/buyer/
RUN npm ci --ignore-scripts
COPY packages/botpay-mcp packages/botpay-mcp
RUN npm run build -w botpay-mcp
COPY examples/paid-translator examples/paid-translator
RUN cd examples/paid-translator/deploy && npm install --omit=dev --no-audit --no-fund
ENV NODE_ENV=production PORT=8787
USER node
EXPOSE 8787
WORKDIR /app/examples/paid-translator/deploy
CMD ["node", "boot.mjs"]
