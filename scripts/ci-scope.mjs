import { readFileSync } from 'node:fs';

const input = readFileSync(0, 'utf8');
const paths = input.endsWith('\0') ? input.slice(0, -1).split('\0') : [];
const docsOnly =
  paths.length > 0 &&
  paths.every((path) => path === 'README.md' || /^specs\/(?:[\w-]+\/)*[\w-]+\.md$/.test(path));
process.stdout.write(`qa_required=${!docsOnly}\n`);
