#!/usr/bin/env node
/**
 * Copy the shared swap policy into the mobile app.
 *
 * apps/mobile is deliberately outside the pnpm workspace (EAS Build does not
 * handle workspace symlinks), so it cannot import @thanos/sdk-core. These
 * files are dependency-free and import only each other, so a directory copy
 * works as-is.
 *
 * Edit the originals under packages/sdk-core/src/swaps/ and re-run this; CI
 * runs it with --check and fails if a copy has drifted.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['amount.ts', 'validate.ts', 'messages.ts', 'provider-flags.ts', 'ignite-market-data.ts', 'ignite-routes.ts', 'ignite-trading.ts', 'ignite-escrow.ts', 'ignite-pricing.ts'];
const SRC_DIR = 'packages/sdk-core/src/swaps';
const DEST_DIR = 'apps/mobile/lib/swaps';

const check = process.argv.includes('--check');
let stale = 0;

mkdirSync(join(ROOT, DEST_DIR), { recursive: true });
for (const file of FILES) {
  const src = join(ROOT, SRC_DIR, file);
  const dest = join(ROOT, DEST_DIR, file);
  const expected = `// Copied from ${SRC_DIR}/${file} by scripts/sync-swap-core.mjs — edit the original and re-run it.\n${readFileSync(src, 'utf8')}`;
  const current = existsSync(dest) ? readFileSync(dest, 'utf8') : null;
  if (current === expected) continue;
  if (check) {
    console.error(`${DEST_DIR}/${file} is out of date — run node scripts/sync-swap-core.mjs`);
    stale++;
    continue;
  }
  writeFileSync(dest, expected);
  console.log(`Wrote ${DEST_DIR}/${file}.`);
}

if (check) {
  if (stale) process.exit(1);
  console.log(`Swap policy copies in sync (${FILES.length}).`);
}
