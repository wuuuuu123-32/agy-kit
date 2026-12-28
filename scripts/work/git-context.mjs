import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// 一次取齐交接和任务索引所需的 Git 身份。不要缓存跨命令的分支或 HEAD。
export function gitContext(dir) {
  const output = execFileSync('git', [
    '--no-optional-locks', '-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel',
    '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 8000 });
  const lines = output.trimEnd().split(/\r?\n/);
  const [root, common, head, ref] = lines;
  if (lines.length !== 4 || !root || !common || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
      !(ref === 'HEAD' || ref.startsWith('refs/heads/'))) throw Error('无法确认 Git 工作区');
  return { root, repo: resolve(dir, common), head, branch: ref === 'HEAD' ? null : ref.slice(11) };
}
