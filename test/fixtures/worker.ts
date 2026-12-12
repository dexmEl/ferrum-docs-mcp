import type { DocIndex } from '../../src/docs/index.ts';
import { makeWorker, type Env } from '../../src/mcp/http.ts';
import { source } from './source.ts';

let worker: ReturnType<typeof makeWorker> | undefined;
export default {
  fetch(request: Request, env: Env & { FIXTURE_INDEX: DocIndex }) {
    worker ??= makeWorker(env.FIXTURE_INDEX, 'test', source());
    return worker.fetch(request, env);
  },
};
