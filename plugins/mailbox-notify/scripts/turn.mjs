import fs from 'node:fs';
import { createHash } from 'node:crypto';

function fingerprint(fd, end) {
  const buf = Buffer.alloc(Math.min(128, end));
  if (fs.readSync(fd, buf, 0, buf.length, end - buf.length) !== buf.length) throw Error('short read');
  return createHash('sha256').update(buf).digest('hex');
}

// 每轮只记录一次。保存摘要，避免把日志内容复制到状态文件。
export function beginTurn(file) {
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const {size, ino, birthtimeMs} = fs.fstatSync(fd);
    return {file, size, ino, birthtimeMs, hash:fingerprint(fd, size)};
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// 只统计模型提出的工具请求。无法可靠解析则退回耗时等条件。
export function countRequests(mark, file = mark?.file) {
  if (!mark || file !== mark.file) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    const n = st.size - mark.size;
    if (st.ino !== mark.ino || st.birthtimeMs !== mark.birthtimeMs ||
        n < 0 || n > 16 * 1024 * 1024 || fingerprint(fd, mark.size) !== mark.hash) return null;
    const buf = Buffer.alloc(n);
    if (fs.readSync(fd, buf, 0, n, mark.size) !== n) return null;
    let count = 0;
    const seen = new Set();
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.type !== 'PLANNER_RESPONSE') continue;
      for (const call of row.tool_calls || []) {
        if (call.id && seen.has(call.id)) continue;
        if (call.id) seen.add(call.id);
        count++;
      }
    }
    return count;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
