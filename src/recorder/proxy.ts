import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isBinaryContentType } from './template.ts';
import type { RecordedCase, ReplayCorpus } from '../types.ts';

export const DEFAULT_REDACT_HEADERS = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
];

export const DEFAULT_REDACT_FIELDS = [
  'password',
  'passwd',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'apiKey',
  'ssn',
  'creditCard',
];

export interface RecordingProxyOptions {
  targetUrl: string;
  listenHost?: string;
  listenPort?: number;
  outPath?: string;
  redactHeaders?: string[];
  redactFields?: string[];
  mask?: string;
}

export interface RecordingProxyHandle {
  url: string;
  host: string;
  port: number;
  getCases(): RecordedCase[];
  flush(): Promise<ReplayCorpus>;
  stop(): Promise<ReplayCorpus>;
}

const HOP_BY_HOP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'content-length',
]);

const STRIP_UPSTREAM_RES_HEADERS = new Set([
  'content-encoding',
  'transfer-encoding',
  'content-length',
  'connection',
  'keep-alive',
]);

function redactValueRecursively(val: unknown, redactFieldsLower: Set<string>, mask: string): unknown {
  if (Array.isArray(val)) {
    return val.map((item) => redactValueRecursively(item, redactFieldsLower, mask));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (redactFieldsLower.has(k.toLowerCase())) {
        out[k] = mask;
      } else {
        out[k] = redactValueRecursively(v, redactFieldsLower, mask);
      }
    }
    return out;
  }
  return val;
}

export function redactJsonPayload(
  rawBody: string,
  redactFields: Set<string>,
  mask = '[REDACTED]',
): string {
  const trimmed = rawBody.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return rawBody;
  }
  try {
    const lowerSet = new Set([...redactFields].map((f) => f.toLowerCase()));
    const parsed = JSON.parse(trimmed) as unknown;
    return JSON.stringify(redactValueRecursively(parsed, lowerSet, mask));
  } catch {
    return rawBody;
  }
}

function redactHeadersRecord(
  headers: Record<string, string>,
  redactHeadersLower: Set<string>,
  mask: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = redactHeadersLower.has(k.toLowerCase()) ? mask : v;
  }
  return out;
}

export async function startRecordingProxy(options: RecordingProxyOptions): Promise<RecordingProxyHandle> {
  const targetBase = options.targetUrl.replace(/\/+$/, '');
  const listenHost = options.listenHost ?? '127.0.0.1';
  const listenPort = options.listenPort ?? 8786;
  const mask = options.mask ?? '[REDACTED]';
  const redactHeadersLower = new Set(
    (options.redactHeaders ?? DEFAULT_REDACT_HEADERS).map((h) => h.trim().toLowerCase()).filter(Boolean),
  );
  const redactFieldsSet = new Set(
    (options.redactFields ?? DEFAULT_REDACT_FIELDS).map((f) => f.trim().toLowerCase()).filter(Boolean),
  );

  const cases: RecordedCase[] = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const pathWithQuery = req.url ?? '/';
      const method = (req.method ?? 'GET').toUpperCase();
      const targetFullUrl = `${targetBase}${pathWithQuery.startsWith('/') ? '' : '/'}${pathWithQuery}`;

      const chunks: Buffer[] = [];
      if (method !== 'GET' && method !== 'HEAD') {
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      }
      const reqBuffer = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

      const forwardHeaders = new Headers();
      const recordedReqHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        const joined = Array.isArray(v) ? v.join(', ') : v;
        if (!HOP_BY_HOP_REQ_HEADERS.has(lower)) {
          forwardHeaders.set(lower, joined);
          recordedReqHeaders[lower] = joined;
        }
      }

      const started = performance.now();
      const upstreamRes = await fetch(targetFullUrl, {
        method,
        headers: forwardHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : reqBuffer,
        redirect: 'manual',
      });
      const resBytes = new Uint8Array(await upstreamRes.arrayBuffer());
      const durationMs = Number((performance.now() - started).toFixed(3));

      const recordedResHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (!STRIP_UPSTREAM_RES_HEADERS.has(lower)) {
          recordedResHeaders[lower] = value;
        }
      });

      // Record redacted case BEFORE flushing response so stop()/flush() right after client response sees it
      seq += 1;
      const reqContentType = recordedReqHeaders['content-type'] ?? '';
      const reqText = reqBuffer ? reqBuffer.toString('utf8') : undefined;
      const redactedReqBody =
        reqText !== undefined && (reqContentType.includes('json') || reqText.trim().startsWith('{') || reqText.trim().startsWith('['))
          ? redactJsonPayload(reqText, redactFieldsSet, mask)
          : reqText;

      const resContentType = recordedResHeaders['content-type'] ?? '';
      const isBase64 = isBinaryContentType(resContentType);
      const resBodyRaw = isBase64
        ? Buffer.from(resBytes).toString('base64')
        : Buffer.from(resBytes).toString('utf8');
      const redactedResBody = !isBase64
        ? redactJsonPayload(resBodyRaw, redactFieldsSet, mask)
        : resBodyRaw;

      cases.push({
        request: {
          id: `proxy_${String(seq).padStart(3, '0')}`,
          label: `${method} ${pathWithQuery}`,
          method,
          pathWithQuery,
          headers: redactHeadersRecord(recordedReqHeaders, redactHeadersLower, mask),
          ...(redactedReqBody !== undefined ? { body: redactedReqBody } : {}),
        },
        response: {
          status: upstreamRes.status,
          headers: redactHeadersRecord(recordedResHeaders, redactHeadersLower, mask),
          body: redactedResBody,
          ...(isBase64 ? { isBase64: true } : {}),
          durationMs,
        },
      });

      res.statusCode = upstreamRes.status;
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (!STRIP_UPSTREAM_RES_HEADERS.has(lower)) {
          res.setHeader(key, value);
        }
      });
      res.end(Buffer.from(resBytes));
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: `Proxy upstream error: ${err instanceof Error ? err.message : String(err)}` }));
      } else {
        res.destroy();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const boundHost = addr.address === '::' || addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
  const url = `http://${boundHost}:${boundPort}`;

  async function buildAndWriteCorpus(): Promise<ReplayCorpus> {
    const snapshot = structuredClone(cases);
    const sha256 = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
    const corpus: ReplayCorpus = {
      version: '1.0',
      createdAt: new Date().toISOString(),
      originUrl: targetBase,
      sha256,
      cases: snapshot,
    };
    if (options.outPath) {
      const absOut = path.resolve(options.outPath);
      await mkdir(path.dirname(absOut), { recursive: true });
      await writeFile(absOut, `${JSON.stringify(corpus, null, 2)}\n`, 'utf8');
    }
    return corpus;
  }

  return {
    url,
    host: boundHost,
    port: boundPort,
    getCases: () => structuredClone(cases),
    flush: buildAndWriteCorpus,
    async stop() {
      await new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      return buildAndWriteCorpus();
    },
  };
}
