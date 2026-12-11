/**
 * Writes the frozen SafePulse contract documents for intent contract version 1.
 *
 * This script owns the artifacts in `packages/schema/contracts`. It reads the
 * built package and writes JSON with a fixed serialization so the committed
 * artifacts and the in-memory builders can be compared byte for byte. The script
 * is deliberately dumb: it contains no contract logic, only file I/O.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const contractsDirectory = join(packageRoot, 'contracts');
const builtEntrypoint = pathToFileURL(join(packageRoot, 'dist', 'index.js')).href;

const { CONTRACT_DOCUMENTS, serializeContractDocument } = await import(builtEntrypoint);

await mkdir(contractsDirectory, { recursive: true });

for (const document of CONTRACT_DOCUMENTS) {
  const target = join(contractsDirectory, document.fileName);
  await writeFile(target, serializeContractDocument(document.build()), 'utf8');
  process.stdout.write(`generated ${document.id} -> ${document.fileName}\n`);
}
