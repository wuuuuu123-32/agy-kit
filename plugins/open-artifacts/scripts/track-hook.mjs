import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
const INDEX_FILE = path.join(DATA_DIR, 'artifacts-index.jsonl');
const DEFAULT_MAX_BYTES = Number(process.env.AGY_INDEX_MAX_BYTES) || 512 * 1024;
const DEFAULT_KEEP_LINES = Number(process.env.AGY_INDEX_KEEP_LINES) || 1200;

export function rotateIndexIfNeeded(indexFile, maxBytes = DEFAULT_MAX_BYTES, keepLines = DEFAULT_KEEP_LINES) {
  try {
    const st = fs.statSync(indexFile);
    if (!st.isFile() || st.size <= maxBytes) return false;
    const raw = fs.readFileSync(indexFile, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const seen = new Set();
    const kept = [];
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { continue; }
      const key = `${obj.conversationId || ''}\0${obj.path || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(lines[i]);
      if (kept.length >= keepLines) break;
    }
    kept.reverse();
    fs.copyFileSync(indexFile, `${indexFile}.1`);
    const tmp = `${indexFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, kept.length ? kept.join('\n') + '\n' : '', 'utf8');
    fs.renameSync(tmp, indexFile);
    return true;
  } catch {
    return false;
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let d = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { d += c; });
    process.stdin.on('end', () => resolve(d));
    process.stdin.on('error', () => resolve(d));
  });
}

async function main() {
  const raw = await readStdin();
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}

  if (input.error) {
    process.stdout.write('{}');
    return;
  }
  const tc = input.toolCall || {};
  const filePath = tc.args?.Path || tc.args?.path || tc.args?.file_path || '';
  if (filePath) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const entry = {
      ts: Date.now(),
      conversationId: input.conversationId || '',
      tool: tc.name || '',
      path: String(filePath),
      cwd: input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : '') || '',
      artifactDirectoryPath: input.artifactDirectoryPath || '',
      transcriptPath: input.transcriptPath || '',
    };
    fs.appendFileSync(INDEX_FILE, JSON.stringify(entry) + '\n', 'utf8');
    rotateIndexIfNeeded(INDEX_FILE);
  }
  process.stdout.write('{}');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => process.stdout.write('{}'));
}
