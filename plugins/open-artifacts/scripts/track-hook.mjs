import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
const INDEX_FILE = path.join(DATA_DIR, 'artifacts-index.jsonl');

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
  }
  process.stdout.write('{}');
}

main().catch(() => process.stdout.write('{}'));
