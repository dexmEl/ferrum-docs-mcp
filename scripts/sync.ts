import { synchronize } from './synchronize.ts';

const args = process.argv.slice(2);
if (args.length > 1 || args.some((arg) => arg !== '--allow-removals')) throw new Error('Usage: npm run index:sync -- [--allow-removals]');
console.log(JSON.stringify(await synchronize({ allowRemovals: args.includes('--allow-removals') }), null, 2));
