// 离线对照。只读仓库内三个固定文件，不调用模型、不输出正文、不写历史状态。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const files = ['scripts/agy-work.mjs', 'scripts/agy-map.mjs', 'scripts/agy-health.mjs'];
const views = range => files.map((file, i) => ({id:'v' + (i + 1), file, mode:'range', range}));
const run = (args, input) => JSON.parse(execFileSync(process.execPath, ['scripts/agy-read.mjs', ...args], {
  cwd, input, encoding:'utf8', timeout:15000, windowsHide:true,
}));
const batch = items => run(['--batch','--stdin','--json'], JSON.stringify({items, budget:1000 * items.length}));
const brief = items => run(['--brief', ...items.flatMap(item => ['--range',item.file,item.range])]);
const items = views('1:12');
const methods = {
  separate: () => items.flatMap(item => batch([item]).items),
  batch: () => batch(items).items,
  brief: () => brief(items).items,
};
const names = Object.keys(methods);
const times = new Map(names.map(name => [name, []]));
let expected;
// 每种方式先预热一次，再轮换每轮的先后次序，取九次中位数。
for (let round = 0; round <= 9; round++) {
  for (const name of names) {
    const start = performance.now();
    const result = methods[name]();
    const ms = performance.now() - start;
    assert.equal(result.length, items.length);
    assert.ok(result.every(v => v.ok && !v.truncated && v.text.split('\n').length === 12));
    const body = result.map(v => v.text);
    expected ??= body;
    assert.deepEqual(body, expected);
    if (round) times.get(name).push(ms);
  }
  names.push(names.shift());
}
const wide = brief(views('1:200'));
assert.equal(wide.summary.truncated, 3);
assert.ok(wide.summary.textChars <= 3000);
for (const v of wide.items) {
  const last = Number(v.text.split('\n').at(-1).split(':')[0]);
  assert.equal(v.next.range, (last + 1) + ':200');
}
const medianMs = Object.fromEntries([...times].map(([k,a]) => [k, Math.round(a.sort((x,y) => x-y)[4])]));
console.log(JSON.stringify({rounds:9, sameText:true, medianMs, wide:wide.summary}));
