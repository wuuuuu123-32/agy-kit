// v1.9.4 方案 1（Gemini Desktop 文件夹接力主通道 + Web 快熔断）离线回归测试。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { atomicPromoteFile, checkLatexIntegrity, checkMarkdownIntegrity } from '../gemlatch-web/extract-core.mjs';
import { route, sendDesktop } from '../gemlatch-web/desktop.mjs';
import {
  buildDesktopTriggerText,
  checkDesktopRootSafety,
  collectDesktopRelayJob,
  inspectDesktopRelayJob,
  observeDesktopRelayJob,
  prepareDesktopRelayJob,
  readDesktopRelayUnit,
  runDesktopRelayDoctor,
} from '../gemlatch-web/desktop-relay.mjs';
import {
  canEnterWebCircuit,
  getWebCircuitState,
  markWebJobSupersededByDesktop,
  recordWebCircuitOutcome,
} from '../gemlatch-web/web-circuit.mjs';
import { handleRequest } from '../gemlatch-web/mcp-server.mjs';
import { runCli } from '../gemlatch-web/gemlatch-cli.mjs';

function makeTmpDir(prefix = 'agy-v194-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeReceipt(relayDir, jobId, unitId, attempt, token, artifact, status = 'ok', extra = {}) {
  const outDir = join(relayDir, 'units', unitId, 'output');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, 'DONE.json'),
    JSON.stringify({ schema: 'agy.desktop.done.v2', job_id: jobId, unit_id: unitId, attempt, token, status, artifact, ...extra }, null, 2),
    'utf8'
  );
}

function extractToken(relayDir, unitId) {
  const req = readFileSync(join(relayDir, 'units', unitId, 'request.txt'), 'utf8');
  const m = req.match(/"token"\s*:\s*"([^"]+)"/);
  assert.ok(m, `token not found in ${unitId}/request.txt`);
  return m[1];
}

test('T01) v1.9.4 路由与零 UIA 硬约束：auto 默认走 desktop、参数放行、sendDesktop 绝不弹窗', () => {
  const d = makeTmpDir();
  const root = join(d, 'agy-desktop-rt01');
  mkdirSync(root);
  const savedRoot = process.env.AGY_DESKTOP_ROOT;
  const savedUi = process.env.AGY_DESKTOP_UI;
  try {
    process.env.AGY_DESKTOP_ROOT = root;
    process.env.AGY_DESKTOP_UI = 'allow'; // 即使误设环境变量，v2 也绝对禁止 UIA
    assert.equal(route({ backend: 'auto', prompt: '写讲义' }), 'desktop');
    assert.equal(route({ backend: 'auto', prompt: '写讲义', outFile: 'a.md', minChars: 1000, requiredSection: ['概念'] }), 'desktop');
    assert.equal(route({ backend: 'auto', outputType: 'docx' }), 'desktop');
    assert.equal(route({ backend: 'auto', outputType: 'xlsx' }), 'desktop');
    assert.equal(route({ backend: 'background', prompt: '纯文本' }), 'background');
    assert.equal(route({ backend: 'web', prompt: '仓库' }), 'web');
    assert.throws(() => route({ backend: 'desktop', mode: 'swarm' }));
    assert.throws(() => route({ backend: 'desktop', webModel: 'Neon' }));
    assert.throws(() => route({ backend: 'auto', localOnly: true }));
    assert.equal(sendDesktop({ schema: 'agy.desktop.job.v2', foreground_policy: 'allow', handoff_dir: root }), 'awaiting_user');
    assert.equal(sendDesktop({ foreground_policy: 'never', handoff_dir: root }), 'awaiting_user');

    delete process.env.AGY_DESKTOP_ROOT;
    assert.equal(route({ backend: 'auto', prompt: '纯文本' }), 'background');
    assert.equal(route({ backend: 'auto', contextFiles: ['a.md'] }), 'web');
  } finally {
    if (savedRoot === undefined) delete process.env.AGY_DESKTOP_ROOT; else process.env.AGY_DESKTOP_ROOT = savedRoot;
    if (savedUi === undefined) delete process.env.AGY_DESKTOP_UI; else process.env.AGY_DESKTOP_UI = savedUi;
    rmSync(d, { recursive: true, force: true });
  }
});

test('T02) checkLatexIntegrity 与 checkMarkdownIntegrity 准确校验公式配对、代码忽略与货币保守处理', () => {
  const okText = [
    '价格约 $100 或 $200。',
    '```latex',
    '$$x+1',
    '```',
    '行内公式 \\(a+b=c\\)，块级公式：',
    '\\[E = mc^2\\]',
    '$$',
    '\\begin{align} x &= 1 \\end{align}',
    '$$',
  ].join('\n');
  assert.equal(checkLatexIntegrity(okText).ok, true);
  assert.equal(checkMarkdownIntegrity(okText, { checkLatex: true }).ok, true);

  const badDisplay = '未闭合公式：\n$$\n x + y = z';
  assert.equal(checkLatexIntegrity(badDisplay).ok, false);
  assert.equal(checkMarkdownIntegrity(badDisplay, { checkLatex: true }).ok, false);

  const badEnv = '\\begin{matrix} 1 & 2 \\end{align}';
  assert.equal(checkLatexIntegrity(badEnv).ok, false);
  assert.match(checkLatexIntegrity(badEnv).errors[0], /mismatched_latex_env/);
});

test('T03) atomicPromoteFile 跨目录临时文件写入、.bak 备份、目标修改冲突拒绝覆盖', () => {
  const d = makeTmpDir();
  try {
    const src = join(d, 'src.md');
    const dst = join(d, 'out', 'target.md');
    writeFileSync(src, '版本一内容', 'utf8');
    const p1 = atomicPromoteFile(src, dst, { expectedDestSha256: '', keepCandidate: true });
    assert.equal(p1.promoted, true);
    assert.equal(readFileSync(dst, 'utf8'), '版本一内容');

    // 模拟用户在目标文件上手动编辑 -> 必须抛 destination_modified_conflict 拒绝覆盖
    writeFileSync(dst, '用户手改版本', 'utf8');
    writeFileSync(src, '版本二覆盖尝试', 'utf8');
    assert.throws(
      () => atomicPromoteFile(src, dst, { expectedDestSha256: p1.sha256, keepCandidate: true }),
      /destination_modified_conflict/
    );
    assert.equal(readFileSync(dst, 'utf8'), '用户手改版本');

    // 传入匹配的目标哈希 -> 允许更新并生成 .bak 备份
    const curCheck = atomicPromoteFile(src, dst, { expectedDestSha256: null, keepCandidate: false });
    assert.equal(curCheck.promoted, true);
    assert.equal(existsSync(src), false);
    assert.equal(readFileSync(dst, 'utf8'), '版本二覆盖尝试');
    assert.equal(readFileSync(curCheck.backup_path, 'utf8'), '用户手改版本');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('T04) 单任务 v2 准备 -> 去重 -> 错 token 拒收 -> 稳定验收 -> 原子回写 -> 自动清理接力目录', () => {
  const d = makeTmpDir();
  try {
    const workdir = join(d, 'work');
    const jobsDir = join(d, 'jobs');
    const root = join(d, 'agy-desktop-unit01');
    mkdirSync(workdir, { recursive: true });
    mkdirSync(jobsDir, { recursive: true });
    mkdirSync(root, { recursive: true });

    const prep = prepareDesktopRelayJob({
      workdir,
      jobsDir,
      desktopRoot: root,
      prompt: '写一份 BFS 简明讲义',
      outFile: 'docs/bfs.md',
      minChars: 40,
      requiredSection: ['## 概念', '## 复杂度'],
    });
    assert.equal(prep.ok, true);
    assert.equal(prep.status, 'awaiting_user');
    assert.equal(prep.unit_count, 1);
    assert.equal(prep.trigger_text, buildDesktopTriggerText(`relay-${prep.job_id}`, 'brief.txt'));
    // 禁止把真实工作区路径泄漏到接力包内
    const brief = readFileSync(join(prep.relay_dir, 'brief.txt'), 'utf8');
    const req = readFileSync(join(prep.relay_dir, 'units', 'u01', 'request.txt'), 'utf8');
    assert.equal(brief.includes(workdir), false);
    assert.equal(req.includes(workdir), false);

    // 重复提交同任务 -> 复用已有活跃 job
    const dup = prepareDesktopRelayJob({
      workdir,
      jobsDir,
      desktopRoot: root,
      prompt: '写一份 BFS 简明讲义',
      outFile: 'docs/bfs.md',
      minChars: 40,
      requiredSection: ['## 概念', '## 复杂度'],
    });
    assert.equal(dup.reused, true);
    assert.equal(dup.job_id, prep.job_id);

    // 写入合法结果但错 token -> 必须拒收
    const mdBody = '## 概念\n广度优先搜索使用队列按层推进。\n\n## 复杂度\n时间复杂度为 $O(V+E)$，空间复杂度为 $O(V)$。\n';
    writeFileSync(join(prep.relay_dir, 'units', 'u01', 'output', 'result.md'), mdBody, 'utf8');
    writeReceipt(prep.relay_dir, prep.job_id, 'u01', 1, 'tok_wrong', 'result.md');
    const bad = inspectDesktopRelayJob(prep.job_id, jobsDir, { stableWindowMs: 20 });
    assert.equal(bad.status, 'needs_review');
    assert.equal(bad.units[0].last_reason, 'receipt_identity_mismatch');

    // 写入正确 token -> 验收通过、回写目标、并自动清理接力子目录
    const tok = extractToken(prep.relay_dir, 'u01');
    writeReceipt(prep.relay_dir, prep.job_id, 'u01', 1, tok, 'result.md');
    const okRes = inspectDesktopRelayJob(prep.job_id, jobsDir, { stableWindowMs: 20 });
    assert.equal(okRes.status, 'verified');
    assert.equal(okRes.relay_cleaned, true);
    assert.equal(existsSync(prep.relay_dir), false);
    assert.equal(readFileSync(join(workdir, 'docs', 'bfs.md'), 'utf8'), mdBody);
    const readRes = readDesktopRelayUnit(prep.job_id, jobsDir);
    assert.equal(readRes.ok, true);
    assert.match(readRes.content, /广度优先搜索/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('12 份共享首采窗口，混合格式各自满足 3 秒和 5 秒，重复收取不再等待', t => {
  const dir = makeTmpDir();
  t.after(() => rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  // 只拦截同步休眠，正文、回执、目标和元数据都使用临时目录中的真实文件。
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Atomics, 'wait', (_view, _index, _value, ms) => {
    now += ms;
    return 'timed-out';
  });
  for (const mixed of [false,true]) {
    const [workdir,jobsDir,desktopRoot] = ['work','jobs','agy-desktop-window'].map(x=>join(dir,x+mixed));
    for (const d of [workdir,jobsDir,desktopRoot]) mkdirSync(d);
    const units = Array.from({length:12},(_,i)=>{
      const format = mixed && i===11 ? 'docx' : 'md';
      return {id:'u'+i,format,prompt:'test '+i,out_file:i+'.'+format};
    });
    const p = prepareDesktopRelayJob({workdir,jobsDir,desktopRoot,units,keepRelay:true});
    for (const u of units) {
      const file='result.'+u.format;
      writeFileSync(join(p.relay_dir,'units',u.id,'output',file),'# Local result '+u.id);
      writeReceipt(p.relay_dir,p.job_id,u.id,1,extractToken(p.relay_dir,u.id),file);
    }
    const start=now;
    const r=collectDesktopRelayJob(p.job_id,jobsDir,{verifyOfficeRunner:()=>{
      assert.equal(now-start,5000);
      return {ok:true,chars:100};
    }});
    assert.equal(r.verified_units,12);
    assert.equal(now-start,mixed?5000:3000);
    for (const u of units) assert.equal(readFileSync(join(workdir,u.out_file),'utf8'),'# Local result '+u.id);
    assert.equal(collectDesktopRelayJob(p.job_id,jobsDir).verified_units,12);
    assert.equal(now-start,mixed?5000:3000);
  }
});

test('同批先采样再逐份回写，拦下迟到正文、变更回执、Office 验收中改动及目标手改', t => {
  const dir = makeTmpDir();
  t.after(() => rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const [workdir,jobsDir,desktopRoot] = ['work','jobs','agy-desktop-batch02'].map(x=>join(dir,x));
  for(const d of [workdir,jobsDir,desktopRoot]) mkdirSync(d);
  const formats = ['docx','md','md','md','md'];
  const units = formats.map((format,i)=>({id:'u'+i,format,prompt:'test '+i,out_file:i+'.'+format}));
  const p = prepareDesktopRelayJob({workdir,jobsDir,desktopRoot,units,keepRelay:true});
  const output = i => join(p.relay_dir,'units','u'+i,'output','result.'+formats[i]);
  const target = i => join(workdir,units[i].out_file);
  function receipt(i,extra={}) {
    writeReceipt(p.relay_dir,p.job_id,'u'+i,1,extractToken(p.relay_dir,'u'+i),'result.'+formats[i],'ok',extra);
  }
  for(const [i] of units.entries()){
    writeFileSync(output(i),'first body');
    receipt(i);
  }
  const result=collectDesktopRelayJob(p.job_id,jobsDir,{stableWindowMs:25,verifyOfficeRunner:()=>{
    writeFileSync(output(0),'other body');
    writeFileSync(output(1),'later body');
    receipt(2,{revision:2});
    writeFileSync(target(3),'用户修改');
    return {ok:true,chars:100};
  }});
  assert.equal(result.status,'partial');
  assert.equal(result.verified_units,1);
  assert.deepEqual(result.units.map(u=>u.last_reason),
    ['source_modified_conflict','artifact_still_changing','receipt_changed','destination_modified_conflict','']);
  for(const i of [0,1,2]) assert.equal(existsSync(target(i)),false);
  assert.equal(readFileSync(target(3),'utf8'),'用户修改');
  assert.equal(readFileSync(target(4),'utf8'),'first body');
});

test('T05) 多单元混合 Batch（partial 部分验收 + 精准续跑 + 全部完成后清理）', () => {
  const d = makeTmpDir();
  try {
    const workdir = join(d, 'work');
    const jobsDir = join(d, 'jobs');
    const root = join(d, 'agy-desktop-batch01');
    mkdirSync(workdir, { recursive: true });
    mkdirSync(jobsDir, { recursive: true });
    mkdirSync(root, { recursive: true });

    const prep = prepareDesktopRelayJob({
      workdir,
      jobsDir,
      desktopRoot: root,
      units: [
        { id: 'u01', prompt: 'md1', format: 'md', out_file: 'out/1.md', min_chars: 10 },
        { id: 'u02', prompt: 'docx1', format: 'docx', out_file: 'out/2.docx', min_chars: 10 },
        { id: 'u03', prompt: 'md2', format: 'md', out_file: 'out/3.md', min_chars: 10 },
      ],
    });
    assert.equal(prep.mode, 'batch');
    assert.equal(prep.unit_count, 3);

    // u01 通过；u02 模拟 Office 验收通过；u03 缺少足够字数失败
    writeFileSync(join(prep.relay_dir, 'units', 'u01', 'output', 'result.md'), '这是第一份足够长的 Markdown 文档。', 'utf8');
    writeReceipt(prep.relay_dir, prep.job_id, 'u01', 1, extractToken(prep.relay_dir, 'u01'), 'result.md');

    writeFileSync(join(prep.relay_dir, 'units', 'u02', 'output', 'result.docx'), 'mock-valid-docx', 'utf8');
    writeReceipt(prep.relay_dir, prep.job_id, 'u02', 1, extractToken(prep.relay_dir, 'u02'), 'result.docx');

    writeFileSync(join(prep.relay_dir, 'units', 'u03', 'output', 'result.md'), '太短', 'utf8');
    writeReceipt(prep.relay_dir, prep.job_id, 'u03', 1, extractToken(prep.relay_dir, 'u03'), 'result.md');

    const mockVerify = () => ({ ok: true, format: 'docx', chars: 120, paragraphs: 3, tables: 1, rows: 0 });
    const partial = inspectDesktopRelayJob(prep.job_id, jobsDir, {
      stableWindowMs: 20,
      verifyOfficeRunner: mockVerify,
      autoPrepareResume: true,
    });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.verified_units, 2);
    assert.equal(partial.failed_units, 1);
    assert.equal(partial.relay_cleaned, false);
    assert.equal(existsSync(join(workdir, 'out', '1.md')), true);
    assert.equal(existsSync(join(workdir, 'out', '2.docx')), true);
    assert.equal(existsSync(join(workdir, 'out', '3.md')), false);
    assert.match(partial.resume_trigger_text, /brief-resume-a1\.txt/);
    const resumeBrief = readFileSync(join(prep.relay_dir, 'brief-resume-a1.txt'), 'utf8');
    assert.equal(resumeBrief.includes('units/u03'), true);
    assert.equal(resumeBrief.includes('units/u01'), false);

    // 续跑完成 u03（使用 attempt 2 新 token）-> 整批 verified 且自动清理接力目录
    const newTok = extractToken(prep.relay_dir, 'u03');
    writeFileSync(join(prep.relay_dir, 'units', 'u03', 'output', 'result.md'), '这是续跑补齐的第三份足够长的 Markdown 文档。', 'utf8');
    writeReceipt(prep.relay_dir, prep.job_id, 'u03', 2, newTok, 'result.md');
    const done = inspectDesktopRelayJob(prep.job_id, jobsDir, {
      stableWindowMs: 20,
      verifyOfficeRunner: mockVerify,
    });
    assert.equal(done.status, 'verified');
    assert.equal(done.verified_units, 3);
    assert.equal(done.relay_cleaned, true);
    assert.equal(existsSync(prep.relay_dir), false);
    assert.equal(existsSync(join(workdir, 'out', '3.md')), true);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('T06) verify-office.ps1 -Json 双层验收：拒绝伪造 .docx 与含宏容器', () => {
  const d = makeTmpDir();
  try {
    const fakeDocx = join(d, 'fake.docx');
    writeFileSync(fakeDocx, 'PK not a real zip', 'utf8');
    const resFake = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(process.cwd(), 'gemlatch-web', 'verify-office.ps1'),
      '-Path', fakeDocx, '-Json',
    ], { encoding: 'utf8' });
    assert.notEqual(resFake.status, 0);
    assert.equal(JSON.parse(resFake.stdout.trim()).ok, false);

    // 合成真实最小有效 OOXML .docx + 含宏对照
    const realDocx = join(d, 'real.docx');
    const macroDocx = join(d, 'macro.docx');
    const psBuild = `
      Add-Type -AssemblyName System.IO.Compression
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      function New-TestDocx([string]$Out, [bool]$WithMacro) {
        if (Test-Path $Out) { Remove-Item $Out -Force }
        $zip = [IO.Compression.ZipFile]::Open($Out, [IO.Compression.ZipArchiveMode]::Create)
        function Add-Text($z, $name, $content) {
          $e = $z.CreateEntry($name)
          $sw = New-Object IO.StreamWriter($e.Open(), [Text.UTF8Encoding]::new($false))
          $sw.Write($content); $sw.Dispose()
        }
        Add-Text $zip '[Content_Types].xml' '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'
        Add-Text $zip '_rels/.rels' '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
        Add-Text $zip 'word/document.xml' '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello BFS Concept</w:t></w:r></w:p></w:body></w:document>'
        if ($WithMacro) { Add-Text $zip 'word/vbaProject.bin' 'macro' }
        $zip.Dispose()
      }
      New-TestDocx '${realDocx.replace(/'/g, "''")}' $false
      New-TestDocx '${macroDocx.replace(/'/g, "''")}' $true
    `;
    const bRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', psBuild], { encoding: 'utf8' });
    assert.equal(bRes.status, 0, bRes.stderr);

    const resReal = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(process.cwd(), 'gemlatch-web', 'verify-office.ps1'),
      '-Path', realDocx, '-Json', '-RequiredSection', 'Hello BFS',
    ], { encoding: 'utf8' });
    assert.equal(resReal.status, 0, resReal.stderr + resReal.stdout);
    const parsedReal = JSON.parse(resReal.stdout.trim());
    assert.equal(parsedReal.ok, true);
    assert.equal(parsedReal.paragraphs, 1);

    const resMacro = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(process.cwd(), 'gemlatch-web', 'verify-office.ps1'),
      '-Path', macroDocx, '-Json',
    ], { encoding: 'utf8' });
    assert.notEqual(resMacro.status, 0);
    assert.equal(JSON.parse(resMacro.stdout.trim()).error, 'macros_rejected');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('T07) web-circuit 熔断状态机（closed -> open -> half_open -> closed）与人工接管隔离', () => {
  const d = makeTmpDir();
  try {
    const cf = join(d, 'web-circuit.json');
    assert.equal(getWebCircuitState(cf, { nowMs: 0 }).state, 'closed');
    assert.equal(canEnterWebCircuit(cf, { nowMs: 0 }).allowed, true);

    recordWebCircuitOutcome(cf, { ok: false, reason: 'no_progress_timeout', detailReason: 'empty_response_shell', nowMs: 1000, cooldownMs: 5000 });
    const open = canEnterWebCircuit(cf, { nowMs: 3000, cooldownMs: 5000 });
    assert.equal(open.allowed, false);
    assert.equal(open.state, 'open');

    const half = canEnterWebCircuit(cf, { nowMs: 6001, cooldownMs: 5000 });
    assert.equal(half.allowed, true);
    assert.equal(half.state, 'half_open');

    recordWebCircuitOutcome(cf, { ok: true, nowMs: 7000, cooldownMs: 5000 });
    assert.equal(getWebCircuitState(cf, { nowMs: 8000, cooldownMs: 5000 }).state, 'closed');

    const sup = markWebJobSupersededByDesktop({ job_id: 'gl_1', status: 'needs_review' }, 'dr_2');
    assert.equal(sup.auto_publish_allowed, false);
    assert.equal(sup.superseded_by_desktop, 'dr_2');
    assert.equal(sup.status, 'web_result_unknown');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('T08) checkDesktopRootSafety 识别隐藏父目录与 C 盘警告；observe + CLI + 6 MCP 工具契约兼容', async () => {
  const d = makeTmpDir();
  const savedRoot = process.env.AGY_DESKTOP_ROOT;
  try {
    const hiddenParent = join(d, '.gemini', 'agy-desktop-warn01');
    mkdirSync(hiddenParent, { recursive: true });
    const warnCheck = checkDesktopRootSafety(hiddenParent);
    assert.equal(warnCheck.hidden_parent, true);
    assert.equal(warnCheck.warnings.includes('hidden_parent_dir_risk'), true);

    const root = join(d, 'agy-desktop-cli01');
    const workdir = join(d, 'work');
    const jobsDir = join(d, 'jobs');
    mkdirSync(root, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(jobsDir, { recursive: true });
    process.env.AGY_DESKTOP_ROOT = root;

    const doc = runDesktopRelayDoctor({ root, jobsDir });
    assert.equal(doc.root_configured, true);
    assert.equal(doc.local_file_creation, true);
    assert.equal(doc.zero_popup_enforced, true);

    const delRes = await runCli(['delegate', '--backend', 'desktop', '--workdir', workdir, '--jobs-dir', jobsDir, '--prompt', 'CLI测试', '--out', 'cli.md', '--min-chars', '8']);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.status, 'awaiting_user');
    assert.match(delRes.trigger_text, /brief\.txt/);

    const obsPromise = observeDesktopRelayJob(delRes.job.job_id, jobsDir, { waitMs: 3000, pollMs: 100, stableWindowMs: 20 });
    setTimeout(() => {
      const tok = extractToken(delRes.relay_dir, 'u01');
      writeFileSync(join(delRes.relay_dir, 'units', 'u01', 'output', 'result.md'), '这是异步观察验收的正文。', 'utf8');
      writeReceipt(delRes.relay_dir, delRes.job.job_id, 'u01', 1, tok, 'result.md');
    }, 120);
    const obsRes = await obsPromise;
    assert.equal(obsRes.status, 'verified');
    assert.equal(obsRes.relay_cleaned, true);

    const toolsRes = await handleRequest({ id: 9, method: 'tools/list' });
    assert.equal(toolsRes.result.tools.length, 6);
  } finally {
    if (savedRoot === undefined) delete process.env.AGY_DESKTOP_ROOT; else process.env.AGY_DESKTOP_ROOT = savedRoot;
    rmSync(d, { recursive: true, force: true });
  }
});
