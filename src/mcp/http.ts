import { createMcpHandler } from '@modelcontextprotocol/server';
import type { DocIndex } from '../docs/index.ts';
import { makeDocs } from '../docs/retrieve.ts';
import { makeServer } from './tools.ts';

export interface Env { FERRUM_PUBLIC_ARTICLES?: string }
const MCP_PATH = '/ferrum';
const HEALTH_PATH = '/ferrum/health';
const MAX_REQUEST_BYTES = 16 * 1024;
const LIMIT = Symbol('request byte limit');

const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const problem = (status: number, code: number, message: string, extra?: HeadersInit) => {
  const outputHeaders = new Headers(extra);
  for (const [name, value] of Object.entries(headers)) outputHeaders.set(name, value);
  return Response.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status, headers: outputHeaders });
};

async function requestBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_REQUEST_BYTES) {
    await request.body?.cancel();
    throw LIMIT;
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Error('No body');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let size = 0;
  let output = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(output + decoder.decode());
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) throw LIMIT;
      output += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function makeWorker(index: DocIndex, version: string, fetcher?: typeof fetch) {
  const docs = makeDocs(index, version, fetcher);
  const options = {
    maxRequestBodySize: MAX_REQUEST_BYTES,
    // SDK diagnostics are never sent to Worker logs (may contain client data).
    logger: { warn() {}, debug() {} },
    responseMode: 'json',
  } as const;
  const linksHandler = createMcpHandler(() => makeServer(docs, version, false), options);
  const articleHandler = createMcpHandler(() => makeServer(docs, version, true), options);
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === HEALTH_PATH) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD' } });
        }
        return new Response(request.method === 'HEAD' ? null : '{"status":"ok"}',
          { headers: { ...headers, 'content-type': 'application/json' } });
      }
      if (url.pathname !== MCP_PATH) return new Response(null, { status: 404, headers });
      const origin = request.headers.get('origin');
      if (origin !== null && origin !== url.origin) return problem(403, -32000, 'Origin is not allowed');
      // Tools return one result per POST; the Worker offers no session or
      // unsolicited server-to-client event stream.
      if (request.method !== 'POST') return problem(405, -32000, 'Method not allowed', { allow: 'POST' });
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
        return problem(415, -32600, 'Content-Type must be application/json');
      }
      let parsedBody: unknown;
      try {
        parsedBody = await requestBody(request);
      } catch (error) {
        return error === LIMIT ? problem(413, -32600, 'Request body exceeds 16 KiB') : problem(400, -32700, 'Invalid JSON body');
      }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        return problem(400, -32600, 'Expected one JSON-RPC message object (batching is not supported)');
      }
      const handler = env.FERRUM_PUBLIC_ARTICLES === 'true' ? articleHandler : linksHandler;
      const response = await handler.fetch(request, { parsedBody });
      const outputHeaders = new Headers(response.headers);
      for (const [name, value] of Object.entries(headers)) outputHeaders.set(name, value);
      return new Response(response.body, { status: response.status, headers: outputHeaders });
    },
  };
}
