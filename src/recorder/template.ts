import type { RecordedRequest, RequestTemplate } from '../types.ts';

export interface StepOutput {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  bodyJson?: unknown;
}

const TEMPLATE_PATTERN = /\{\{\s*steps\.([a-zA-Z0-9_-]+)\.([^}]+?)\s*\}\}/g;
const TEMPLATE_CHECK = /\{\{\s*steps\.[^}]+\}\}/;

export function isBinaryContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  if (!lower) return false;
  if (
    lower.startsWith('text/') ||
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('javascript') ||
    lower.includes('form-urlencoded')
  ) {
    return false;
  }
  return (
    lower.startsWith('application/octet-stream') ||
    lower.startsWith('image/') ||
    lower.startsWith('audio/') ||
    lower.startsWith('video/') ||
    lower.startsWith('application/pdf') ||
    lower.startsWith('application/zip')
  );
}

export function hasTemplateExpressions(value: string | undefined): boolean {
  return typeof value === 'string' && TEMPLATE_CHECK.test(value);
}

export function buildStepOutput(
  status: number,
  headers: Record<string, string>,
  rawBytes: Uint8Array,
  isBinary = false,
): StepOutput {
  if (isBinary) {
    return { status, headers, bodyText: '' };
  }
  const bodyText = Buffer.from(rawBytes).toString('utf8');
  let bodyJson: unknown;
  const trimmed = bodyText.trim();
  const ctype = (headers['content-type'] ?? '').toLowerCase();
  if (ctype.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      bodyJson = JSON.parse(trimmed);
    } catch {
      bodyJson = undefined;
    }
  }
  return {
    status,
    headers,
    bodyText,
    ...(bodyJson !== undefined ? { bodyJson } : {}),
  };
}

function readJsonPath(root: unknown, expr: string, stepId: string, fullPath: string): unknown {
  const segments = expr.match(/[^.[\]]+/g) ?? [];
  let cursor: unknown = root;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined) {
      throw new Error(`Cannot read "${seg}" for template "{{steps.${stepId}.${fullPath}}}" (null/undefined parent).`);
    }
    if (Array.isArray(cursor)) {
      const idx = Number.parseInt(seg, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) {
        throw new Error(`Array index "${seg}" out of range in template "{{steps.${stepId}.${fullPath}}}".`);
      }
      cursor = cursor[idx];
    } else if (typeof cursor === 'object') {
      const obj = cursor as Record<string, unknown>;
      if (!(seg in obj)) {
        throw new Error(`Property "${seg}" missing in template "{{steps.${stepId}.${fullPath}}}".`);
      }
      cursor = obj[seg];
    } else {
      throw new Error(`Cannot traverse non-object value at "${seg}" in "{{steps.${stepId}.${fullPath}}}".`);
    }
  }
  return cursor;
}

export function resolveTemplateString(input: string, steps: Map<string, StepOutput>): string {
  return input.replace(TEMPLATE_PATTERN, (_full, stepId: string, rawFieldPath: string) => {
    const step = steps.get(stepId);
    if (!step) {
      throw new Error(`Scenario template references unexecuted or unknown step "${stepId}".`);
    }
    const fieldPath = rawFieldPath.trim();
    if (fieldPath === 'status') {
      return String(step.status);
    }
    if (fieldPath.startsWith('headers.')) {
      const headerName = fieldPath.slice('headers.'.length).trim().toLowerCase();
      const val = step.headers[headerName];
      if (val === undefined) {
        throw new Error(`Header "${headerName}" missing on step "${stepId}" for template expression.`);
      }
      return val;
    }
    if (fieldPath === 'body') {
      return step.bodyText;
    }
    if (fieldPath.startsWith('body.')) {
      if (step.bodyJson === undefined) {
        throw new Error(`Step "${stepId}" response body is not valid JSON for "{{steps.${stepId}.${fieldPath}}}".`);
      }
      const val = readJsonPath(step.bodyJson, fieldPath.slice('body.'.length), stepId, fieldPath);
      if (val === null || val === undefined) {
        throw new Error(`Template "{{steps.${stepId}.${fieldPath}}}" resolved to ${String(val)}.`);
      }
      return typeof val === 'object' ? JSON.stringify(val) : String(val);
    }
    throw new Error(`Unsupported template reference "{{steps.${stepId}.${fieldPath}}}".`);
  });
}

export function renderRequestTemplate(req: RecordedRequest, steps: Map<string, StepOutput>): RecordedRequest {
  const sourcePath = req.template?.pathWithQuery ?? req.pathWithQuery;
  const sourceHeaders = req.template?.headers ?? req.headers;
  const sourceBody = req.template?.body ?? req.body;

  const pathTpl = hasTemplateExpressions(sourcePath);
  const headerTpl = Object.values(sourceHeaders).some((v) => hasTemplateExpressions(v));
  const bodyTpl = hasTemplateExpressions(sourceBody);

  if (!pathTpl && !headerTpl && !bodyTpl && !req.template) {
    return req;
  }

  const nextPath = pathTpl ? resolveTemplateString(sourcePath, steps) : sourcePath;
  const nextHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceHeaders)) {
    nextHeaders[k] = hasTemplateExpressions(v) ? resolveTemplateString(v, steps) : v;
  }
  const nextBody =
    sourceBody !== undefined
      ? bodyTpl
        ? resolveTemplateString(sourceBody, steps)
        : sourceBody
      : undefined;

  const templateMeta: RequestTemplate | undefined = req.template
    ? req.template
    : {
        ...(pathTpl ? { pathWithQuery: sourcePath } : {}),
        ...(headerTpl ? { headers: { ...sourceHeaders } } : {}),
        ...(bodyTpl && sourceBody !== undefined ? { body: sourceBody } : {}),
      };

  return {
    ...req,
    pathWithQuery: nextPath,
    headers: nextHeaders,
    ...(nextBody !== undefined ? { body: nextBody } : {}),
    ...(templateMeta && (templateMeta.pathWithQuery !== undefined || templateMeta.headers !== undefined || templateMeta.body !== undefined)
      ? { template: templateMeta }
      : {}),
  };
}
