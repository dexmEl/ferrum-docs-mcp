import { readFile } from 'node:fs/promises';
import { snapshotPath, validate } from './synchronize.ts';

const raw = await readFile(snapshotPath, 'utf8');
const index = await validate(raw);
console.log(`${index.pages.length} pages, ${Buffer.byteLength(raw)} bytes, SHA-256 ${index.contentHash}`);
