// 独立零依赖 GemLatch Stdio MCP Server（内置 UTF-8 字节分帧，支持按需挂载）。
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  inspectJobStatus,
  listJobs,
  readJobResult,
  resolveDefaultJobsDir,
  runDoctor,
} from './handoff.mjs';
import { formatShortReceipt, prepareFromOptions, runDelegate, startWatchForV2 } from './gemlatch-cli.mjs';
import { resolveRelayRoute } from './desktop.mjs';
import { scope as hostScope, plan as hostPlan, status as hostStatus } from './relay-host.mjs';
import { resolveTrustedAccountHash } from './relay-account.mjs';

const origStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...a) => console.error(...a);
console.info = (...a) => console.error(...a);
console.warn = (...a) => console.error(...a);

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

export const TOOLS = [
  {
    name: 'gemlatch_doctor',
    description: '只读检查 GemLatch 网关（>=0.7.2 / tools>=14）、代理、ngrok、Chrome CDP 与 runner.lock 状态（完全脱敏）。',
    inputSchema: {
      type: 'object',
      properties: {
        config_path: { type: 'string', description: '可选 config.json 路径' },
      },
    },
  },
  {
    name: 'gemlatch_prepare_handoff',
    description: '在工作区创建 .gemini-handoff/<job_id>/ 与 .git/info/exclude 隔离，生成任务交接文件和脱敏台账（不启动网页）。',
    inputSchema: {
      type: 'object',
      required: ['workdir'],
      properties: {
        workdir: { type: 'string', description: '目标工作区根目录' },
        backend: { type:'string', enum:['web','desktop','background','auto'] },
        foreground_policy: { type:'string', enum:['never','relay','isolated','active_only','idle_only','allow'], description:'relay 仅向已配置的原生任务队列写文件，不能启动窗口。未配置时默认 never' },
        output_type: { type:'string', enum:['md','docx','xlsx'] },
        model: { type:'string', enum:['auto','Helium','氦','Neon','Carbon'] },
        local_only: { type:'boolean', description:'为真时禁止两种云端交接' },
        watch: { type: 'boolean', description: '启用 desktop v2 独立后台观察进程（只观测不抢焦点不重派）' },
        hosted: { type: 'boolean', description: '启用独立托管宿主路径（禁止与 watch 同用）' },
        dry_run: { type: 'boolean', description: '仅演练校验参数，不建目录不登记不触发' },
        account_hash: { type: 'string', description: '可选账号隔离标识哈希（仅用于去重隔离）' },
        short: { type: 'boolean', description: '启用短回执输出（常规 <= 1 KiB）' },
        mode: { type: 'string', enum: ['single', 'swarm'], description: 'single 或 swarm，默认 single' },
        prompt: { type: 'string', description: 'single 模式任务提示词' },
        context_files: { type: 'array', items: { type: 'string' }, description: '工作区内安全相对路径数组（最多 16 项）' },
        out_file: { type: 'string', description: 'single 模式输出文件路径' },
        template: { type: 'string', enum: ['review', 'recon'], description: '只读模板类型，默认 review' },
        tasks: { type: 'array', items: { type: 'object' }, description: 'swarm 模式只读任务数组' },
        max_parallel: { type: 'integer', minimum: 1, maximum: 2, description: 'swarm 最大并发数（1 或 2）' },
        jobs_dir: { type: 'string', description: '可选台账目录' },
        config_path: { type: 'string', description: '可选 config.json 路径' },
      },
    },
  },
  {
    name: 'gemlatch_delegate',
    description: 'background 无窗口直发纯文本；web 无窗口 MCP；desktop 桌面文件交接。桌面默认仅排队，submitted 才表示已调用发送，status 检查产物。',
    inputSchema: {
      type: 'object',
      required: ['workdir'],
      properties: {
        workdir: { type: 'string', description: '目标工作区根目录' },
        backend: { type:'string', enum:['web','desktop','background','auto'] },
        foreground_policy: { type:'string', enum:['never','relay','isolated','active_only','idle_only','allow'], description:'relay 仅向已配置的原生任务队列写文件，不能启动窗口。未配置时默认 never' },
        output_type: { type:'string', enum:['md','docx','xlsx'] },
        model: { type:'string', enum:['auto','Helium','氦','Neon','Carbon'] },
        local_only: { type:'boolean', description:'为真时禁止两种云端交接' },
        watch: { type: 'boolean', description: '启用 desktop v2 独立后台观察进程（只观测不抢焦点不重派）' },
        hosted: { type: 'boolean', description: '启用独立托管宿主路径（禁止与 watch 同用）' },
        dry_run: { type: 'boolean', description: '仅演练校验参数，不建目录不登记不触发' },
        account_hash: { type: 'string', description: '可选账号隔离标识哈希（仅用于去重隔离）' },
        short: { type: 'boolean', description: '启用短回执输出（常规 <= 1 KiB）' },
        mode: { type: 'string', enum: ['single', 'swarm'], description: 'single 或 swarm，默认 single' },
        prompt: { type: 'string', description: 'single 模式任务提示词' },
        context_files: { type: 'array', items: { type: 'string' }, description: '工作区内安全相对路径数组（最多 16 项）' },
        out_file: { type: 'string', description: 'single 模式输出文件路径' },
        template: { type: 'string', enum: ['review', 'recon'], description: '只读模板类型' },
        tasks: { type: 'array', items: { type: 'object' }, description: 'swarm 模式只读任务数组' },
        max_parallel: { type: 'integer', minimum: 1, maximum: 2, description: 'swarm 最大并发数（1 或 2）' },
        min_chars: { type: 'integer', description: 'single 模式最小输出字符数' },
        required_section: { type: 'array', items: { type: 'string' }, description: 'single 模式必需章节标题数组' },
        web_model: { type: 'string', description: '网页端模型，默认本地自动选择' },
        keep_chat: { type: 'boolean', description: 'single 模式是否保留临时会话' },
        allow_text_sentinel: { type: 'boolean', description: '是否允许文本终止哨兵' },
        no_stop_on_error: { type: 'boolean', description: 'swarm 模式遇错是否继续' },
        dry_run: { type: 'boolean', description: '仅准备交接并预览命令，不实际调用网页' },
        jobs_dir: { type: 'string', description: '可选台账目录' },
        config_path: { type: 'string', description: '可选 config.json 路径' },
      },
    },
  },
  {
    name: 'gemlatch_jobs',
    description: '无锁列出最近的 GemLatch 脱敏作业台账。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回条数，默认 20' },
        workdir: { type: 'string', description: '可选工作区路径（未配 keyFile 时推导台账目录）' },
        jobs_dir: { type: 'string', description: '可选台账目录' },
        config_path: { type: 'string', description: '可选 config.json 路径' },
      },
    },
  },
  {
    name: 'gemlatch_status',
    description: '无锁查询指定 job_id 的台账状态、输出文件元信息与脱敏报告摘要。',
    inputSchema: {
      type: 'object',
      required: ['job_id'],
      properties: {
        job_id: { type: 'string', description: '作业 ID' },
        hosted: { type: 'boolean', description: '查询独立托管宿主状态' },
        account_hash: { type: 'string', description: 'hosted 模式所需 64 位十六进制账号隔离哈希' },
        workdir: { type: 'string', description: '可选工作区路径' },
        jobs_dir: { type: 'string', description: '可选台账目录' },
        config_path: { type: 'string', description: '可选 config.json 路径' },
      },
    },
  },
  {
    name: 'gemlatch_read_result',
    description: '读取指定 job_id 的交付正文（支持 max_chars 截断）或脱敏摘要。',
    inputSchema: {
      type: 'object',
      required: ['job_id'],
      properties: {
        job_id: { type: 'string', description: '作业 ID' },
        max_chars: { type: 'integer', minimum: 100, description: '最多读取字符数，默认 16000' },
        workdir: { type: 'string', description: '可选工作区路径' },
        jobs_dir: { type: 'string', description: '可选台账目录' },
        config_path: { type: 'string', description: '可选 config.json 路径' },
      },
    },
  },
];

async function executeTool(name, args = {}) {
  const jobsDir = args.jobs_dir
    ? resolve(args.jobs_dir)
    : resolveDefaultJobsDir(args.config_path || '', args.workdir || '.');

  switch (name) {
    case 'gemlatch_doctor':
      return await runDoctor({ configPath: args.config_path || '' });
    case 'gemlatch_prepare_handoff': {
      if (args.hosted && args.watch) {
        return { ok: false, status: 'param_conflict', reason: 'param_conflict', error: 'hosted 与 watch 不能同时启用', neverRedispatch: true };
      }
      if (args.hosted) {
        if (args.local_only) {
          return { ok: false, status: 'local_only_blocked', reason: 'local_only_blocked', error: 'local_only 禁止写入接力目录或云端派单', neverRedispatch: true };
        }
        const routeCheck = resolveRelayRoute({
          backend: args.backend, foregroundPolicy: args.foreground_policy, outputType: args.output_type,
          model: args.model, localOnly: args.local_only, watch: Boolean(args.watch), hosted: true,
        });
        if (!routeCheck.ok) return { ok: false, status: routeCheck.code, reason: routeCheck.code, error: routeCheck.reason, neverRedispatch: true };
        try {
          const root = String(process.env.AGY_DESKTOP_ROOT || '').trim();
          const { accountHash } = resolveTrustedAccountHash({ explicit: args.account_hash || '' });
          const sc = hostScope(jobsDir, resolve(root), resolve(args.workdir), accountHash);
          const spec = {
            units: [{ unit_id: 'u1', prompt: args.prompt || '', format: args.output_type || 'md', out_file: args.out_file || 'output.md', context_files: args.context_files || [] }],
          };
          return await hostPlan(sc, spec, { dryRun: Boolean(args.dry_run), localOnly: Boolean(args.local_only) });
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      const { meta, v2Result } = prepareFromOptions({
        workdir: args.workdir,
        backend: args.backend, foregroundPolicy: args.foreground_policy, outputType: args.output_type,
        model: args.model, localOnly: args.local_only,
        watch: Boolean(args.watch),
        accountHash: args.account_hash || '',
        mode: args.mode,
        prompt: args.prompt || '',
        contextFiles: args.context_files || [],
        outFile: args.out_file || '',
        template: args.template,
        tasks: args.tasks || null,
        maxParallel: args.max_parallel || 1,
        jobsDir,
        configPath: args.config_path || '',
      });
      const out = v2Result ? { ...v2Result, ok: true } : { ok: true, job: meta };
      return args.short ? formatShortReceipt(out) : out;
    }
    case 'gemlatch_delegate': {
      if (args.hosted && args.watch) {
        return { ok: false, status: 'param_conflict', reason: 'param_conflict', error: 'hosted 与 watch 不能同时启用', neverRedispatch: true };
      }
      if (args.hosted) {
        if (args.local_only) {
          return { ok: false, status: 'local_only_blocked', reason: 'local_only_blocked', error: 'local_only 禁止写入接力目录或云端派单', neverRedispatch: true };
        }
        const routeCheck = resolveRelayRoute({
          backend: args.backend, foregroundPolicy: args.foreground_policy, outputType: args.output_type,
          model: args.model, localOnly: args.local_only, watch: Boolean(args.watch), hosted: true,
        });
        if (!routeCheck.ok) return { ok: false, status: routeCheck.code, reason: routeCheck.code, error: routeCheck.reason, neverRedispatch: true };
        try {
          const root = String(process.env.AGY_DESKTOP_ROOT || '').trim();
          const { accountHash } = resolveTrustedAccountHash({ explicit: args.account_hash || '' });
          const sc = hostScope(jobsDir, resolve(root), resolve(args.workdir), accountHash);
          const spec = {
            units: [{ unit_id: 'u1', prompt: args.prompt || '', format: args.output_type || 'md', out_file: args.out_file || 'output.md', min_chars: Number(args.min_chars) || 0, required_sections: args.required_section || [], context_files: args.context_files || [] }],
          };
          return await hostPlan(sc, spec, { dryRun: Boolean(args.dry_run), localOnly: Boolean(args.local_only) });
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      if (args.watch && !args.dry_run) {
        const prep = prepareFromOptions({
          workdir: args.workdir,
          backend: args.backend, foregroundPolicy: args.foreground_policy, outputType: args.output_type,
          model: args.model, localOnly: args.local_only,
          watch: true,
          accountHash: args.account_hash || '',
          mode: args.mode,
          prompt: args.prompt || '',
          contextFiles: args.context_files || [],
          outFile: args.out_file || '',
          template: args.template,
          tasks: args.tasks || null,
          maxParallel: args.max_parallel || 1,
          minChars: args.min_chars,
          requiredSection: args.required_section || [],
          webModel: args.web_model || '',
          keepChat: Boolean(args.keep_chat),
          allowTextSentinel: Boolean(args.allow_text_sentinel),
          noStopOnError: Boolean(args.no_stop_on_error),
          dryRun: false,
          jobsDir,
          configPath: args.config_path || '',
        });
        if (prep.v2Result) {
          const started = await startWatchForV2(prep.v2Result, prep.jobsDir);
          return args.short ? formatShortReceipt(started) : started;
        }
      }
      const res = runDelegate({
        workdir: args.workdir,
        backend: args.backend, foregroundPolicy: args.foreground_policy, outputType: args.output_type,
        model: args.model, localOnly: args.local_only,
        watch: Boolean(args.watch),
        accountHash: args.account_hash || '',
        mode: args.mode,
        prompt: args.prompt || '',
        contextFiles: args.context_files || [],
        outFile: args.out_file || '',
        template: args.template,
        tasks: args.tasks || null,
        maxParallel: args.max_parallel || 1,
        minChars: args.min_chars,
        requiredSection: args.required_section || [],
        webModel: args.web_model || '',
        keepChat: Boolean(args.keep_chat),
        allowTextSentinel: Boolean(args.allow_text_sentinel),
        noStopOnError: Boolean(args.no_stop_on_error),
        dryRun: Boolean(args.dry_run),
        jobsDir,
        configPath: args.config_path || '',
      });
      return args.short ? formatShortReceipt(res) : res;
    }
    case 'gemlatch_jobs':
      return { ok: true, jobs: listJobs(jobsDir, args.limit || 20) };
    case 'gemlatch_status':
      if (args.hosted) {
        try {
          const root = String(process.env.AGY_DESKTOP_ROOT || '').trim();
          const { accountHash } = resolveTrustedAccountHash({ explicit: args.account_hash || '' });
          const sc = hostScope(jobsDir, resolve(root), resolve(args.workdir || '.'), accountHash);
          return hostStatus(sc, args.job_id);
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      return inspectJobStatus(args.job_id, jobsDir);
    case 'gemlatch_read_result':
      return readJobResult(args.job_id, jobsDir, { maxChars: args.max_chars || 16000 });
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

export async function handleRequest(req) {
  if (!req || typeof req !== 'object') return null;
  const { id, method, params } = req;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'gemlatch-web-mcp', version: '1.6.0' },
      },
    };
  }
  if (method === 'notifications/initialized' || id === undefined) {
    return null;
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }
  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};
    try {
      const value = await executeTool(toolName, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: value && value.ok === false,
          content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: String(err?.message || err) }],
        },
      };
    }
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  readMessages(process.stdin, async (raw) => {
    let req;
    try {
      req = JSON.parse(raw);
    } catch {
      return;
    }
    const resp = await handleRequest(req);
    if (resp) {
      origStdoutWrite(JSON.stringify(resp) + '\n');
    }
  });
}
