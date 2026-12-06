import { access, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { LintFinding, LintReport } from '../types.ts';

const FORBIDDEN_MODULES = new Set([
  'child_process',
  'cluster',
  'dgram',
  'vm',
  'worker_threads',
  'inspector',
  'repl',
  'tls',
  'http2',
]);

const NODE_COMPAT_BUILTINS = new Set([
  'crypto',
  'buffer',
  'events',
  'stream',
  'util',
  'path',
  'url',
  'assert',
  'async_hooks',
  'querystring',
  'string_decoder',
  'zlib',
  'fs',
  'fs/promises',
  'os',
  'http',
  'https',
  'net',
  'dns',
  'timers',
  'process',
  'perf_hooks',
  'module',
]);

const FS_WRITE_CALL =
  /\b(?:fs|fsPromises)\.(?:writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdir|rmSync|unlinkSync|createWriteStream)\s*\(|(?<![.\w$])(?:writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|createWriteStream)\s*\(/;
const GLOBAL_SIDE_EFFECT_CALL = /\b(?:fetch|setTimeout|setInterval)\s*\(|\bDate\.now\s*\(|\bMath\.random\s*\(|\bcrypto\.randomUUID\s*\(/;

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function stripTrailingCommas(json: string): string {
  let out = '';
  let inString = false;
  let quoteChar = '';
  let escaped = false;

  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quoteChar) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j]!)) {
        j += 1;
      }
      const nextToken = json[j];
      if (nextToken === '}' || nextToken === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

export function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let quoteChar = '';
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quoteChar) {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return stripTrailingCommas(out);
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function countTomlBracketDepth(text: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '[' || ch === '{') depth += 1;
    else if ((ch === ']' || ch === '}') && depth > 0) depth -= 1;
  }
  return depth;
}

function splitTomlPath(rawPath: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < rawPath.length; i += 1) {
    const ch = rawPath[i]!;
    if (inDouble) {
      if (escaped) {
        cur += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '.') {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function splitTopLevelCommas(raw: string): string[] {
  const items: string[] = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inDouble) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      cur += ch;
    } else if (ch === ']' || ch === '}') {
      if (depth > 0) depth -= 1;
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      if (cur.trim()) items.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function findUnquotedEquals(raw: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '=') return i;
  }
  return -1;
}

function parseTomlValue(rawValue: string): unknown {
  const val = rawValue.trim();
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    let out = '';
    for (let i = 1; i < val.length - 1; i += 1) {
      const ch = val[i]!;
      if (ch === '\\' && i + 1 < val.length - 1) {
        const next = val[i + 1]!;
        i += 1;
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '"') out += '"';
        else if (next === '\\') out += '\\';
        else out += next;
      } else {
        out += ch;
      }
    }
    return out;
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1);
  }
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?(?:0|[1-9][0-9_]*)(?:\.[0-9_]+)?$/.test(val)) {
    return Number(val.replace(/_/g, ''));
  }
  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner).map((item) => parseTomlValue(item));
  }
  if (val.startsWith('{') && val.endsWith('}')) {
    const inner = val.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) return obj;
    for (const pair of splitTopLevelCommas(inner)) {
      const eq = findUnquotedEquals(pair);
      if (eq <= 0) continue;
      const kParts = splitTomlPath(pair.slice(0, eq));
      const v = parseTomlValue(pair.slice(eq + 1));
      setNestedTomlValue(obj, kParts, v);
    }
    return obj;
  }
  return val;
}

function descendTomlTable(root: Record<string, unknown>, segments: string[]): Record<string, unknown> {
  let cursor = root;
  for (const seg of segments) {
    const existing = cursor[seg];
    if (Array.isArray(existing)) {
      if (existing.length === 0 || typeof existing[existing.length - 1] !== 'object' || existing[existing.length - 1] === null) {
        const created: Record<string, unknown> = {};
        existing.push(created);
        cursor = created;
      } else {
        cursor = existing[existing.length - 1] as Record<string, unknown>;
      }
    } else if (existing && typeof existing === 'object') {
      cursor = existing as Record<string, unknown>;
    } else {
      const created: Record<string, unknown> = {};
      cursor[seg] = created;
      cursor = created;
    }
  }
  return cursor;
}

function setNestedTomlValue(target: Record<string, unknown>, keyParts: string[], value: unknown): void {
  if (keyParts.length === 0) return;
  const parent = keyParts.length > 1 ? descendTomlTable(target, keyParts.slice(0, -1)) : target;
  parent[keyParts[keyParts.length - 1]!] = value;
}

export function parseWranglerToml(raw: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    let stmt = stripTomlComment(lines[i]!).trim();
    if (!stmt) continue;

    while (countTomlBracketDepth(stmt) > 0 && i + 1 < lines.length) {
      i += 1;
      const nextPart = stripTomlComment(lines[i]!).trim();
      if (nextPart) {
        stmt = `${stmt} ${nextPart}`;
      }
    }

    if (stmt.startsWith('[[') && stmt.endsWith(']]')) {
      const pathParts = splitTomlPath(stmt.slice(2, -2));
      if (pathParts.length > 0) {
        const parent = descendTomlTable(root, pathParts.slice(0, -1));
        const leaf = pathParts[pathParts.length - 1]!;
        let arr = parent[leaf];
        if (!Array.isArray(arr)) {
          arr = [];
          parent[leaf] = arr;
        }
        const entry: Record<string, unknown> = {};
        (arr as Array<Record<string, unknown>>).push(entry);
        current = entry;
      }
      continue;
    }

    if (stmt.startsWith('[') && stmt.endsWith(']')) {
      const pathParts = splitTomlPath(stmt.slice(1, -1));
      if (pathParts.length > 0) {
        current = descendTomlTable(root, pathParts);
      }
      continue;
    }

    const eqIdx = findUnquotedEquals(stmt);
    if (eqIdx > 0) {
      const keyParts = splitTomlPath(stmt.slice(0, eqIdx));
      const val = parseTomlValue(stmt.slice(eqIdx + 1));
      setNestedTomlValue(current, keyParts, val);
    }
  }

  return root;
}

export interface ParsedWranglerConfig {
  configFile: string | null;
  mainFile: string;
  hasNodejsCompat: boolean;
  declaredBindings: string[];
  d1Databases: Array<{ binding: string; migrationsDir?: string }>;
  durableObjects: Array<{ name: string; className: string }>;
  queueConsumers: Array<{ queue: string }>;
  rawConfig: Record<string, unknown> | null;
}

export async function parseWranglerConfig(targetDir: string): Promise<ParsedWranglerConfig> {
  const absDir = path.resolve(targetDir);
  const candidates = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];

  for (const name of candidates) {
    const filePath = path.join(absDir, name);
    if (!(await pathExists(filePath))) continue;
    const raw = await readFile(filePath, 'utf8');
    const parsed =
      name === 'wrangler.toml'
        ? parseWranglerToml(raw)
        : (JSON.parse(stripJsonComments(raw)) as Record<string, unknown>);

    const flags = Array.isArray(parsed.compatibility_flags)
      ? parsed.compatibility_flags.map(String)
      : [];
    const hasNodejsCompat = flags.includes('nodejs_compat');
    const mainFile = typeof parsed.main === 'string' ? parsed.main : 'src/index.ts';

    const bindings = new Set<string>();
    const arraySections: Array<[string, string]> = [
      ['d1_databases', 'binding'],
      ['kv_namespaces', 'binding'],
      ['r2_buckets', 'binding'],
      ['hyperdrive', 'binding'],
      ['vectorize', 'binding'],
      ['services', 'binding'],
      ['analytics_engine_datasets', 'binding'],
      ['containers', 'binding'],
      ['workflows', 'binding'],
      ['send_email', 'name'],
      ['ratelimits', 'name'],
    ];
    for (const [section, key] of arraySections) {
      const list = parsed[section];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)[key] === 'string') {
            bindings.add((item as Record<string, string>)[key]!);
          }
        }
      }
    }

    const d1Databases: Array<{ binding: string; migrationsDir?: string }> = [];
    if (Array.isArray(parsed.d1_databases)) {
      for (const item of parsed.d1_databases) {
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.binding === 'string') {
            d1Databases.push({
              binding: rec.binding,
              ...(typeof rec.migrations_dir === 'string' ? { migrationsDir: rec.migrations_dir } : {}),
            });
          }
        }
      }
    }

    const queues = parsed.queues as
      | { producers?: Array<{ binding?: string }>; consumers?: Array<{ queue?: string }> }
      | undefined;
    if (queues?.producers && Array.isArray(queues.producers)) {
      for (const p of queues.producers) {
        if (typeof p.binding === 'string') bindings.add(p.binding);
      }
    }
    const queueConsumers: Array<{ queue: string }> = [];
    if (queues?.consumers && Array.isArray(queues.consumers)) {
      for (const c of queues.consumers) {
        if (typeof c.queue === 'string') queueConsumers.push({ queue: c.queue });
      }
    }

    const durableObjects: Array<{ name: string; className: string }> = [];
    const dos = parsed.durable_objects as { bindings?: Array<{ name?: string; class_name?: string }> } | undefined;
    if (dos?.bindings && Array.isArray(dos.bindings)) {
      for (const b of dos.bindings) {
        if (typeof b.name === 'string') {
          bindings.add(b.name);
          if (typeof b.class_name === 'string') {
            durableObjects.push({ name: b.name, className: b.class_name });
          }
        }
      }
    }

    const ai = parsed.ai as { binding?: string } | undefined;
    if (ai && typeof ai.binding === 'string') bindings.add(ai.binding);

    const browser = parsed.browser as { binding?: string } | undefined;
    if (browser && typeof browser.binding === 'string') bindings.add(browser.binding);

    const assets = parsed.assets as { binding?: string } | undefined;
    if (assets && typeof assets.binding === 'string') bindings.add(assets.binding);

    const vars = parsed.vars as Record<string, unknown> | undefined;
    if (vars && typeof vars === 'object') {
      for (const k of Object.keys(vars)) bindings.add(k);
    }

    return {
      configFile: name,
      mainFile,
      hasNodejsCompat,
      declaredBindings: [...bindings],
      d1Databases,
      durableObjects,
      queueConsumers,
      rawConfig: parsed,
    };
  }

  return {
    configFile: null,
    mainFile: 'src/index.ts',
    hasNodejsCompat: false,
    declaredBindings: [],
    d1Databases: [],
    durableObjects: [],
    queueConsumers: [],
    rawConfig: null,
  };
}

async function collectWorkerFiles(targetDir: string): Promise<Array<{ relPath: string; content: string; bytes: number }>> {
  const results: Array<{ relPath: string; content: string; bytes: number }> = [];
  const absRoot = path.resolve(targetDir);

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (['node_modules', '.git', '.wrangler', '.edge-anything', 'dist'].includes(entry.name)) continue;
        await walk(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'].includes(ext)) continue;
      if (entry.name.endsWith('.d.ts')) continue;

      const absPath = path.join(dir, entry.name);
      const relPath = path.relative(absRoot, absPath).split(path.sep).join('/');
      const s = await stat(absPath);
      const content = await readFile(absPath, 'utf8');
      results.push({ relPath, content, bytes: s.size });
    }
  }

  const srcDir = path.join(absRoot, 'src');
  if (await pathExists(srcDir)) {
    await walk(srcDir);
  } else {
    await walk(absRoot);
  }
  return results;
}

function stripCommentsPreserveLines(code: string): string[] {
  let out = '';
  let inString = false;
  let quote = '';
  let escaped = false;
  let i = 0;

  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1];

    if (inString) {
      out += ch === '\n' ? '\n' : ' ';
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      inString = true;
      quote = ch;
      out += ' ';
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.split(/\r?\n/);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function lintEdgeProject(targetDir: string): Promise<LintReport> {
  const absDir = path.resolve(targetDir);
  const findings: LintFinding[] = [];
  const config = await parseWranglerConfig(absDir);
  const files = await collectWorkerFiles(absDir);

  if (!config.rawConfig) {
    findings.push({
      severity: 'error',
      rule: 'ERR_MISSING_WRANGLER_CONFIG',
      file: 'wrangler.jsonc',
      line: 1,
      message: 'No wrangler.jsonc, wrangler.json, or wrangler.toml found in target edge directory.',
      fixHint: 'Run `edge-anything port` or create wrangler.jsonc / wrangler.toml with Worker bindings.',
    });
  }

  const entryNorm = config.mainFile.replace(/^\.\//, '');
  const entryFile = files.find((f) => f.relPath === entryNorm) ?? files.find((f) => f.relPath === 'src/index.ts');

  if (!entryFile) {
    findings.push({
      severity: 'error',
      rule: 'ERR_MISSING_ENTRY',
      file: entryNorm,
      line: 1,
      message: `Entrypoint "${entryNorm}" does not exist.`,
      fixHint: `Create ${entryNorm} exporting a default { fetch(request, env, ctx) } handler.`,
    });
  } else {
    const hasDefaultExport = /\bexport\s+default\b/.test(entryFile.content);
    const hasFetchHandler = /\bfetch\s*(?:\(|:)|\bexport\s+default\s+[a-zA-Z0-9_]+\b/.test(entryFile.content);
    if (!hasDefaultExport || !hasFetchHandler) {
      findings.push({
        severity: 'error',
        rule: 'ERR_MISSING_DEFAULT_EXPORT',
        file: entryFile.relPath,
        line: 1,
        message: 'Worker entrypoint must export a default module with a fetch handler.',
        fixHint: 'Export `export default { async fetch(request: Request, env: Env): Promise<Response> { ... } };`.',
      });
    }
  }

  const declaredSet = new Set(config.declaredBindings);
  const referencedSet = new Set<string>();
  const strippedFiles: string[] = [];
  let bundleBytes = 0;

  for (const file of files) {
    bundleBytes += file.bytes;
    const rawLines = file.content.split(/\r?\n/);
    const codeLines = stripCommentsPreserveLines(file.content);
    strippedFiles.push(codeLines.join('\n'));

    let braceDepth = 0;

    for (let i = 0; i < rawLines.length; i += 1) {
      const rawLine = rawLines[i]!;
      const strippedLine = codeLines[i] ?? '';
      const lineNum = i + 1;

      // 1. Check imports (skip type-only imports)
      if (!/^\s*import\s+type\b/.test(rawLine)) {
        const importMatch = rawLine.match(/(?:from\s+|require\s*\(\s*)['"](node:)?([a-zA-Z0-9_/-]+)['"]/);
        if (importMatch?.[2]) {
          const hasNodePrefix = Boolean(importMatch[1]);
          const modName = importMatch[2];
          if (FORBIDDEN_MODULES.has(modName)) {
            findings.push({
              severity: 'error',
              rule: 'ERR_FORBIDDEN_NODE_BUILTIN',
              file: file.relPath,
              line: lineNum,
              message: `Module "${hasNodePrefix ? 'node:' : ''}${modName}" is disallowed in Cloudflare Workers isolates.`,
              fixHint: 'Remove OS process/socket dependencies or route workload to Cloudflare Containers.',
            });
          } else if ((hasNodePrefix || NODE_COMPAT_BUILTINS.has(modName)) && !config.hasNodejsCompat) {
            const label = hasNodePrefix ? `node:${modName}` : modName;
            const cfgName = config.configFile ?? 'wrangler.jsonc';
            findings.push({
              severity: 'error',
              rule: 'ERR_MISSING_NODEJS_COMPAT',
              file: file.relPath,
              line: lineNum,
              message: `Import "${label}" requires \`compatibility_flags: ["nodejs_compat"]\` in ${cfgName}.`,
              fixHint: `Add \`"compatibility_flags": ["nodejs_compat"]\` to ${cfgName} or use Web APIs.`,
            });
          }
        }
      }

      if (FS_WRITE_CALL.test(strippedLine)) {
        findings.push({
          severity: 'error',
          rule: 'ERR_FORBIDDEN_FS_WRITE',
          file: file.relPath,
          line: lineNum,
          message: 'Filesystem mutation is unsupported inside Workers isolates.',
          fixHint: 'Persist binary objects in R2 (env.BUCKET) or rows in D1 (env.DB).',
        });
      }

      // 2. Check env.<BINDING> references
      const envRefs = strippedLine.matchAll(/\benv\.([A-Z][A-Z0-9_]{1,})\b/g);
      for (const ref of envRefs) {
        const binding = ref[1]!;
        referencedSet.add(binding);
        if (config.rawConfig && !declaredSet.has(binding)) {
          findings.push({
            severity: 'error',
            rule: 'ERR_UNDECLARED_BINDING',
            file: file.relPath,
            line: lineNum,
            message: `Binding "env.${binding}" is referenced in code but not declared in ${config.configFile ?? 'wrangler.jsonc'}.`,
            fixHint: `Declare "${binding}" under the appropriate binding section in ${config.configFile ?? 'wrangler.jsonc'}.`,
          });
        }
      }

      // 3. Top-level global scope side-effect & mutable state checks (braceDepth === 0)
      if (braceDepth === 0) {
        if (GLOBAL_SIDE_EFFECT_CALL.test(strippedLine)) {
          findings.push({
            severity: 'error',
            rule: 'ERR_GLOBAL_SCOPE_SIDE_EFFECT',
            file: file.relPath,
            line: lineNum,
            message: 'Top-level I/O, timers, Date.now(), or random generation cannot execute in Worker global scope.',
            fixHint: 'Move this call inside `fetch()`, `scheduled()`, or `queue()`.',
          });
        }

        if (
          !rawLine.includes('edge-anything-ignore') &&
          (/^\s*(?:export\s+)?let\s+[a-zA-Z0-9_]+/.test(strippedLine) ||
            /^\s*(?:export\s+)?const\s+[a-zA-Z0-9_]+\s*=\s*new\s+(?:Map|Set)\s*\(/.test(strippedLine))
        ) {
          findings.push({
            severity: 'warning',
            rule: 'WARN_MUTABLE_GLOBAL_STATE',
            file: file.relPath,
            line: lineNum,
            message: 'Mutable module-level state leaks across requests within the same isolate and is lost on eviction.',
            fixHint: 'Move mutable state to KV, D1, or Durable Objects.',
          });
        }
      }

      for (const ch of strippedLine) {
        if (ch === '{') braceDepth += 1;
        else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
      }
    }
  }

  if (config.durableObjects.length > 0) {
    const checkedClasses = new Set<string>();
    const combinedStripped = strippedFiles.join('\n');
    for (const dob of config.durableObjects) {
      if (checkedClasses.has(dob.className)) continue;
      checkedClasses.add(dob.className);
      const escaped = escapeRegExp(dob.className);
      const classDeclRe = new RegExp(`\\bexport\\s+(?:default\\s+)?class\\s+${escaped}\\b`);
      const reexportRe = new RegExp(`\\bexport\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}`);
      if (!classDeclRe.test(combinedStripped) && !reexportRe.test(combinedStripped)) {
        findings.push({
          severity: 'error',
          rule: 'ERR_MISSING_DO_CLASS',
          file: entryFile?.relPath ?? config.configFile ?? 'wrangler.jsonc',
          line: 1,
          message: `Durable Object class "${dob.className}" (binding "${dob.name}") is not exported from Worker sources.`,
          fixHint: `Export \`export class ${dob.className} { ... }\` from ${entryNorm}.`,
        });
      }
    }
  }

  if (bundleBytes > 900 * 1024) {
    findings.push({
      severity: 'warning',
      rule: 'WARN_BUNDLE_SIZE',
      file: '.',
      line: 1,
      message: `Source size (${Math.round(bundleBytes / 1024)} KB) is approaching Workers bundle size thresholds.`,
      fixHint: 'Trim unused dependencies or externalize assets to R2.',
    });
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    targetDir: absDir,
    passed: errorCount === 0,
    errorCount,
    warningCount,
    declaredBindings: config.declaredBindings,
    referencedBindings: [...referencedSet],
    bundleBytes,
    findings,
  };
}
