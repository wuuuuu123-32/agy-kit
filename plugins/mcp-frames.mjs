// 逐行 JSON 与兼容帧共用字节缓冲，完整切帧后才解码 UTF-8。
export function readMessages(stream, handle) {
  let buf = Buffer.alloc(0);
  stream.on('data', chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length) {
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const first = buf.toString('utf8', 0, nl).trim();
      const match = /^Content-Length:\s*(\d+)$/i.exec(first);
      if (match) {
        const header = buf.indexOf('\r\n\r\n');
        if (header < 0) return;
        const start = header + 4;
        const end = start + Number(match[1]);
        if (buf.length < end) return;
        handle(buf.toString('utf8', start, end));
        buf = buf.subarray(end);
      } else {
        buf = buf.subarray(nl + 1);
        if (first) handle(first);
      }
    }
  });
}
