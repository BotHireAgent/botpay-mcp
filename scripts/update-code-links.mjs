// Point the README's "Where the Uniswap integration is" links at a tag or commit, with exact line ranges.
//   node scripts/update-code-links.mjs v0.1.3      (then commit, and push the tag with the branch)
// Each link is found by the backticked name in its label; its range is recomputed from the source at this checkout,
// so run it on the commit the ref points at (or will point at).
import fs from 'node:fs';

const ref = process.argv[2];
if (!ref || !/^[\w.\-/]+$/.test(ref)) {
  console.error('usage: node scripts/update-code-links.mjs <tag-or-commit>');
  process.exit(1);
}
const SWAP = 'packages/botpay-mcp/src/swap.ts';
const BUYER = 'packages/botpay-mcp/src/buyer.ts';
const specs = [
  { label: 'UNISWAP_V3', file: SWAP, start: /^export const UNISWAP_V3\b/, end: /^};/ },
  { label: 'SWAP_TOKENS', file: SWAP, start: /^export const SWAP_TOKENS\b/, end: /^};/ },
  { label: 'quoteExactOutput', file: SWAP, start: /^ {4}async quoteExactOutput\(/, end: /^ {4}},/ },
  { label: 'planSwapOrReason', file: SWAP, start: /^export async function planSwapOrReason\(/, end: /^}/ },
  { label: 'validatePlan', file: SWAP, start: /^function validatePlan\(/, end: /^}/ },
  { label: 'executeSwap', file: SWAP, start: /^export async function executeSwap\(/, end: /^}/ },
  { label: 'prepareSwap', file: SWAP, start: /^ {4}async prepareSwap\(/, end: /^ {4}},/ },
  { label: 'prepare', file: SWAP, start: /^ {2}const prepare = async/, end: /^ {2}};/ },
  { label: 'withWalletLock', file: SWAP, start: /^export async function withWalletLock\b/, end: /^}/ },
  { label: 'autoSwap', file: BUYER, start: /^ {4}if \(opts\.autoSwap\) \{/, end: /^ {4}}$/ },
];

function rangeOf({ file, start, end, label }) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const a = lines.findIndex((l) => start.test(l));
  if (a < 0) throw new Error(`${label}: start not found in ${file}`);
  const b = lines.findIndex((l, i) => i > a && end.test(l));
  if (b < 0) throw new Error(`${label}: end not found in ${file}`);
  return `L${a + 1}-L${b + 1}`;
}

let readme = fs.readFileSync('README.md', 'utf8');
for (const s of specs) {
  const re = new RegExp(`(\\[[^\\]]*\`${s.label}\`[^\\]]*\\]\\()https://github\\.com/BotHireAgent/botpay-mcp/blob/[^)#\\s]+#L\\d+(?:-L\\d+)?\\)`, 'g');
  const url = `https://github.com/BotHireAgent/botpay-mcp/blob/${ref}/${s.file}#${rangeOf(s)}`;
  let n = 0;
  readme = readme.replace(re, (_, pre) => { n++; return `${pre}${url})`; });
  if (n === 0) throw new Error(`${s.label}: no README link found`);
  console.log(`${s.label.padEnd(18)} ${s.file}#${rangeOf(s)} (${n} link${n > 1 ? 's' : ''})`);
}
// Whole-file links (no line range), e.g. the tests.
for (const f of ['packages/botpay-mcp/test/swap.test.ts']) {
  const re = new RegExp(`\\]\\((?:https://github\\.com/BotHireAgent/botpay-mcp/blob/[^/)]+/)?${f.replace(/[.]/g, '\\.')}\\)`, 'g');
  let n = 0;
  readme = readme.replace(re, () => { n++; return `](https://github.com/BotHireAgent/botpay-mcp/blob/${ref}/${f})`; });
  console.log(`${f} (${n} link${n === 1 ? '' : 's'})`);
}
fs.writeFileSync('README.md', readme);
