import type { SourceFileEntry } from '../types.ts';

export interface OpenApiRouteSpec {
  method: string;
  path: string;
  file: string;
  line: number;
  sampleBody?: unknown;
  queryParams?: string[];
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head']);

function normalizeOpenApiPath(rawPath: string): string {
  const clean = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return clean.replace(/\{([^}]+)\}/g, ':$1');
}

function findLineNumber(content: string, needle: string): number {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.includes(needle)) {
      return i + 1;
    }
  }
  return 1;
}

function resolveLocalRef(doc: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref.slice(2).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cursor: unknown = doc;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function synthesizeSchemaSample(
  schema: unknown,
  doc: Record<string, unknown>,
  seenRefs = new Set<string>(),
): unknown {
  if (!schema || typeof schema !== 'object') return undefined;
  const obj = schema as Record<string, unknown>;

  if (obj.example !== undefined) return obj.example;
  if (obj.default !== undefined) return obj.default;
  if (Array.isArray(obj.enum) && obj.enum.length > 0) return obj.enum[0];

  if (typeof obj.$ref === 'string') {
    if (seenRefs.has(obj.$ref)) return {};
    seenRefs.add(obj.$ref);
    const resolved = resolveLocalRef(doc, obj.$ref);
    return synthesizeSchemaSample(resolved, doc, seenRefs);
  }

  if (Array.isArray(obj.allOf) && obj.allOf.length > 0) {
    const merged: Record<string, unknown> = {};
    for (const part of obj.allOf) {
      const sample = synthesizeSchemaSample(part, doc, new Set(seenRefs));
      if (sample && typeof sample === 'object' && !Array.isArray(sample)) {
        Object.assign(merged, sample);
      }
    }
    return merged;
  }

  if (Array.isArray(obj.oneOf) && obj.oneOf.length > 0) {
    return synthesizeSchemaSample(obj.oneOf[0], doc, new Set(seenRefs));
  }
  if (Array.isArray(obj.anyOf) && obj.anyOf.length > 0) {
    return synthesizeSchemaSample(obj.anyOf[0], doc, new Set(seenRefs));
  }

  const schemaType = typeof obj.type === 'string' ? obj.type : obj.properties ? 'object' : undefined;
  if (schemaType === 'object') {
    const out: Record<string, unknown> = {};
    const props = obj.properties;
    if (props && typeof props === 'object') {
      for (const [key, propSchema] of Object.entries(props as Record<string, unknown>)) {
        const val = synthesizeSchemaSample(propSchema, doc, new Set(seenRefs));
        out[key] = val !== undefined ? val : 'sample';
      }
    }
    return out;
  }
  if (schemaType === 'array') {
    const itemSample = obj.items ? synthesizeSchemaSample(obj.items, doc, new Set(seenRefs)) : 'sample';
    return itemSample !== undefined ? [itemSample] : [];
  }
  if (schemaType === 'integer' || schemaType === 'number') return 1;
  if (schemaType === 'boolean') return true;
  if (schemaType === 'string') {
    if (obj.format === 'email') return 'user@example.com';
    if (obj.format === 'uuid') return '00000000-0000-4000-8000-000000000001';
    if (obj.format === 'uri' || obj.format === 'url') return 'https://example.com';
    return 'sample';
  }
  return undefined;
}

function extractQueryParams(paramsList: unknown, doc: Record<string, unknown>): string[] {
  if (!Array.isArray(paramsList)) return [];
  const names: string[] = [];
  for (const rawParam of paramsList) {
    let param = rawParam;
    if (param && typeof param === 'object' && typeof (param as Record<string, unknown>).$ref === 'string') {
      param = resolveLocalRef(doc, (param as Record<string, string>).$ref!);
    }
    if (!param || typeof param !== 'object') continue;
    const rec = param as Record<string, unknown>;
    if (rec.in === 'query' && typeof rec.name === 'string') {
      names.push(rec.name);
    }
  }
  return names;
}

function parseOpenApiJson(file: SourceFileEntry): OpenApiRouteSpec[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(file.content) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const isSpec =
    typeof parsed.openapi === 'string' ||
    typeof parsed.swagger === 'string' ||
    /(?:openapi|swagger)\.json$/i.test(file.relPath);
  if (!isSpec || !parsed.paths || typeof parsed.paths !== 'object') return [];

  const specs: OpenApiRouteSpec[] = [];
  for (const [rawPath, pathItemRaw] of Object.entries(parsed.paths as Record<string, unknown>)) {
    if (!rawPath.startsWith('/') || !pathItemRaw || typeof pathItemRaw !== 'object') continue;
    const pathItem = pathItemRaw as Record<string, unknown>;
    const pathQueryParams = extractQueryParams(pathItem.parameters, parsed);
    const line = findLineNumber(file.content, rawPath);
    const normalizedPath = normalizeOpenApiPath(rawPath);

    for (const [methodKey, opRaw] of Object.entries(pathItem)) {
      const lowerMethod = methodKey.toLowerCase();
      if (!HTTP_METHODS.has(lowerMethod) || !opRaw || typeof opRaw !== 'object') continue;
      const op = opRaw as Record<string, unknown>;
      const queryParams = [...new Set([...pathQueryParams, ...extractQueryParams(op.parameters, parsed)])];

      let sampleBody: unknown;
      const reqBody = op.requestBody as { content?: Record<string, Record<string, unknown>> } | undefined;
      const jsonMedia = reqBody?.content?.['application/json'];
      if (jsonMedia) {
        if (jsonMedia.example !== undefined) {
          sampleBody = jsonMedia.example;
        } else if (jsonMedia.examples && typeof jsonMedia.examples === 'object') {
          const firstEx = Object.values(jsonMedia.examples)[0] as { value?: unknown } | undefined;
          if (firstEx && firstEx.value !== undefined) {
            sampleBody = firstEx.value;
          }
        } else if (jsonMedia.schema) {
          sampleBody = synthesizeSchemaSample(jsonMedia.schema, parsed);
        }
      } else if (Array.isArray(op.parameters)) {
        // Swagger 2.0 body parameter fallback
        const bodyParam = op.parameters.find(
          (p) => p && typeof p === 'object' && (p as Record<string, unknown>).in === 'body',
        ) as Record<string, unknown> | undefined;
        if (bodyParam?.schema) {
          sampleBody = synthesizeSchemaSample(bodyParam.schema, parsed);
        }
      }

      specs.push({
        method: lowerMethod.toUpperCase(),
        path: normalizedPath,
        file: file.relPath,
        line,
        ...(sampleBody !== undefined ? { sampleBody } : {}),
        ...(queryParams.length > 0 ? { queryParams } : {}),
      });
    }
  }
  return specs;
}

function parseOpenApiYaml(file: SourceFileEntry): OpenApiRouteSpec[] {
  const looksLikeOpenApi =
    /(?:openapi|swagger)\.ya?ml$/i.test(file.relPath) ||
    (/^(?:openapi|swagger)\s*:/m.test(file.content) && /^paths\s*:/m.test(file.content));
  if (!looksLikeOpenApi) return [];

  const specs: OpenApiRouteSpec[] = [];
  const lines = file.content.split(/\r?\n/);

  let pathsIndent = -1;
  let pathIndent = -1;
  let methodIndent = -1;
  let currentPath: string | null = null;
  let currentPathLine = 1;
  let currentSpec: OpenApiRouteSpec | null = null;
  let pendingParamName: string | null = null;
  let pendingParamInQuery = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const stripped = raw.replace(/\s+#.*$/, '').trimEnd();
    if (!stripped.trim() || stripped.trim().startsWith('#')) continue;

    const indent = raw.length - raw.trimStart().length;
    const trimmed = stripped.trim();

    if (pathsIndent === -1) {
      if (/^paths\s*:/.test(trimmed)) {
        pathsIndent = indent;
      }
      continue;
    }

    if (indent <= pathsIndent && !trimmed.startsWith('-')) {
      break;
    }

    const pathMatch = trimmed.match(/^['"]?(\/[^'":\s]*)['"]?\s*:/);
    if (pathMatch?.[1] && (pathIndent === -1 || indent <= pathIndent)) {
      pathIndent = indent;
      methodIndent = -1;
      currentPath = normalizeOpenApiPath(pathMatch[1]);
      currentPathLine = i + 1;
      currentSpec = null;
      pendingParamName = null;
      pendingParamInQuery = false;
      continue;
    }

    const methodMatch = trimmed.match(/^(get|post|put|patch|delete|options|head)\s*:/i);
    if (currentPath && methodMatch?.[1] && (methodIndent === -1 || indent <= methodIndent)) {
      methodIndent = indent;
      currentSpec = {
        method: methodMatch[1].toUpperCase(),
        path: currentPath,
        file: file.relPath,
        line: i + 1 || currentPathLine,
      };
      specs.push(currentSpec);
      pendingParamName = null;
      pendingParamInQuery = false;
      continue;
    }

    if (currentSpec && indent > methodIndent) {
      if (trimmed.startsWith('-')) {
        pendingParamName = null;
        pendingParamInQuery = false;
      }
      if (/^-?\s*in\s*:\s*['"]?query['"]?\s*$/.test(trimmed)) {
        pendingParamInQuery = true;
      } else {
        const nameMatch = trimmed.match(/^-?\s*name\s*:\s*['"]?([a-zA-Z0-9_.-]+)['"]?\s*$/);
        if (nameMatch?.[1]) {
          pendingParamName = nameMatch[1];
        } else if (/^-?\s*in\s*:/.test(trimmed)) {
          // Non-query param (e.g. path/header/cookie)
          pendingParamInQuery = false;
          pendingParamName = null;
        }
      }
      if (pendingParamInQuery && pendingParamName) {
        currentSpec.queryParams = [...new Set([...(currentSpec.queryParams ?? []), pendingParamName])];
        pendingParamName = null;
        pendingParamInQuery = false;
      }
    }
  }

  return specs;
}

export function discoverOpenApiSpecs(files: SourceFileEntry[]): OpenApiRouteSpec[] {
  const discovered: OpenApiRouteSpec[] = [];
  for (const file of files) {
    if (file.ext === '.json') {
      discovered.push(...parseOpenApiJson(file));
    } else if (file.ext === '.yaml' || file.ext === '.yml') {
      discovered.push(...parseOpenApiYaml(file));
    }
  }
  return discovered;
}
