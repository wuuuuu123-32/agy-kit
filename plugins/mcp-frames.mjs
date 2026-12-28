// GemLatch 可独立安装。与插件的同名函数保持同一套分帧测试。
// 按字节消费，只在完整行或帧体到齐时合并一次，保留跨块的 UTF-8 字符。
export function readMessages(stream, handle) {
  let parts = [];
  let length = 0;
  let contentLength = null;
  let remaining = 0;
  function append(bytes) {
    if (!bytes.length) return;
    parts.push(bytes);
    length += bytes.length;
  }
  function take() {
    const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
    parts = [];
    length = 0;
    return bytes.toString('utf8');
  }
  stream.on('data', chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (remaining > 0) {
        const n = Math.min(remaining, chunk.length - offset);
        append(chunk.subarray(offset, offset + n));
        offset += n;
        remaining -= n;
        if (!remaining) handle(take());
        continue;
      }
      const nl = chunk.indexOf(10, offset);
      if (nl < 0) {
        append(chunk.subarray(offset));
        return;
      }
      append(chunk.subarray(offset, nl));
      offset = nl + 1;
      const line = take().trim();
      if (contentLength !== null) {
        if (line) continue; // 兼容 Content-Type 等附加头
        remaining = contentLength;
        contentLength = null;
        if (!remaining) handle('');
      } else if (line) {
        const match = /^Content-Length:\s*(\d+)$/i.exec(line);
        if (match) contentLength = Number(match[1]);
        else handle(line);
      }
    }
  });
}
