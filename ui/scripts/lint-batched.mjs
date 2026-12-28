/* global process, console */
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'public',
  'coverage',
  'test-results',
  'playwright-report',
  'blob-report',
  '.git',
]);
const EXTENSIONS = /\.(?:ts|tsx|js|mjs|cjs)$/;
const MAX_BATCH_FILES = 40;
const MAX_BATCH_BYTES = 900_000;

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile() && EXTENSIONS.test(entry.name)) {
      const rel = relative(ROOT, full);
      if (rel.startsWith('src/api/generated/')) continue;
      out.push({ rel, size: statSync(full).size });
    }
  }
  return out;
}

const files = collectFiles(ROOT).sort((a, b) => a.rel.localeCompare(b.rel));
const batches = [];
let current = [];
let currentBytes = 0;

for (const file of files) {
  if (
    current.length > 0 &&
    (current.length >= MAX_BATCH_FILES || currentBytes + file.size > MAX_BATCH_BYTES)
  ) {
    batches.push(current);
    current = [];
    currentBytes = 0;
  }
  current.push(file.rel);
  currentBytes += file.size;
}
if (current.length > 0) {
  batches.push(current);
}

console.log(`Linting ${files.length} files across ${batches.length} ESLint batches...`);
const eslintBin = join(ROOT, 'node_modules', '.bin', 'eslint');
for (let i = 0; i < batches.length; i += 1) {
  const batch = batches[i];
  console.log(`  Batch ${i + 1}/${batches.length} (${batch.length} files)...`);
  execFileSync(eslintBin, ['--max-warnings', '0', '--no-warn-ignored', ...batch], {
    stdio: 'inherit',
  });
}
