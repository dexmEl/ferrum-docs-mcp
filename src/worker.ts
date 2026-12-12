import snapshot from '../data/index.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };
import type { DocIndex } from './docs/index.ts';
import { makeWorker } from './mcp/http.ts';

export default makeWorker(snapshot as DocIndex, pkg.version);
