import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const mode = process.argv[2];

if (!mode) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-'));
  const cases = ['wrong', 'duplicate', 'timeout', 'marker', 'reversed_ok', 'chat24_ok', 'valid'];
  for (const m of cases) {
    const file = join(dir, m + '.md');
    const r = spawnSync(process.execPath, [import.meta.filename, m, file], {
      encoding: 'utf8',
      timeout: 6000,
    });
    const shouldPass = m === 'valid' || m === 'reversed_ok' || m === 'chat24_ok';
    assert.ok(r.status !== null, r.error?.message);
    assert.equal(r.status === 0, shouldPass, `${m}: ${r.stdout}\n${r.stderr}`);
    assert.equal(existsSync(file), shouldPass, `${m} file existence`);
    if (shouldPass) {
      assert.equal(readFileSync(file, 'utf8'), '正文'.repeat(4000) + '\n', `${m} content`);
    }
  }
  console.log('PASS target, ambiguity, timeout, marker, order, 24-hex chat, 8000 chars');
} else {
  const hexId = mode === 'chat24_ok' ? '1111111111111111abcdef12' : '1111111111111111';
  const url = 'https://gemini.google.com/app/' + hexId;
  const tab = {
    type: 'page',
    url: mode === 'wrong' ? url + 'a' : url,
    webSocketDebuggerUrl: 'mock',
  };
  globalThis.fetch = async () => ({
    json: async () => (mode === 'duplicate' ? [tab, tab] : [tab]),
  });
  const timer = setTimeout;
  globalThis.setTimeout = (fn, t) => timer(fn, t === 1000 ? 0 : t);
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const { id, params } = JSON.parse(raw);
      let body = '正文'.repeat(4000) + '\nAGY_END: ' + (mode === 'marker' ? 'bbb' : 'abc') + '\nGEMLATCH_DONE: id1';
      if (mode === 'reversed_ok') {
        body = '正文'.repeat(4000) + '\nGEMLATCH_DONE: id1\nAGY_END: abc';
      }
      const value = params.awaitPromise
        ? { ok: true, page: url, method: 'clipboard_hook', text: body }
        : mode !== 'timeout';
      queueMicrotask(() =>
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { result: { value } } }) }))
      );
    }
    close() {}
  };
  process.argv = ['node', 'extract', process.argv[3], url, '9999', 'abc', '--wait-done', '--timeout-ms', '8000'];
  await import('../gemlatch-web/extract-last-reply.mjs');
}
