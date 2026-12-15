import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_ROOT = path.join(ROOT, 'skills');
const MAP_FILE = process.env.AGY_SKILLS_MAP || path.join(ROOT, 'skills-map.json');

if (!fs.existsSync(MAP_FILE)) {
  console.error(`Missing ${MAP_FILE}. Copy skills-map.example.json to skills-map.json and point each skill to your local directory.`);
  process.exit(1);
}

const MAP = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));

// 针对 AGY 宿主的 frontmatter 描述覆写，避免旧 DSH 强触发词抢占 AGY 原生子代理
const DESCRIPTION_OVERRIDES = {
  'codex-delegate': '按需外挂：当用户明确点名交给 Codex / GPT 跑，或需要把目录隔离、互不依赖的长任务分流给本机 Codex CLI（最多 3 路并行）以节省主力额度时使用。常规并行调研、前端验证或常规多文件改造优先使用 Antigravity 原生 invoke_subagent / run_workflow / browser，不自动抢占。',
};

let synced = 0;
for (const [name, srcDir] of Object.entries(MAP)) {
  if (!srcDir || typeof srcDir !== 'string') continue;
  const dstDir = path.join(SKILLS_ROOT, name);
  fs.mkdirSync(dstDir, { recursive: true });
  const srcMd = path.join(srcDir, 'SKILL.md');
  if (!fs.existsSync(srcMd)) {
    console.warn(`[skip] missing ${srcMd}`);
    continue;
  }
  let content = fs.readFileSync(srcMd, 'utf8');

  if (DESCRIPTION_OVERRIDES[name]) {
    content = content.replace(
      /^(---\r?\n[\s\S]*?^description:\s*)[^\r\n]+/m,
      `$1${DESCRIPTION_OVERRIDES[name]}`
    );
  }

  const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  const note = `\n> **[Antigravity 适配提示]** 本技能源码、脚本与参考资料原目录位于 \`${srcDir.replace(/\//g, '\\')}\`（本目录已联接其 \`scripts/\` 与 \`references/\`）。执行命令优先使用该绝对路径；\`read_image\` 用原生 \`read_file\`，\`ask_user_question\` 用原生 \`ask_question\`；忽略正文中旧 DSH 权限模式（\`Current DSH file policy\` / \`danger-full-access\`）询问与 DSH 沙箱历史背景，直接按当前 AGY 权限与原生能力执行。\n`;
  content = fmMatch ? fmMatch[0] + note + content.slice(fmMatch[0].length) : note + content;
  fs.writeFileSync(path.join(dstDir, 'SKILL.md'), content, 'utf8');

  for (const sub of ['scripts', 'references']) {
    const subSrc = path.join(srcDir, sub);
    const subDst = path.join(dstDir, sub);
    if (fs.existsSync(subSrc) && fs.statSync(subSrc).isDirectory() && !fs.existsSync(subDst)) {
      if (process.platform === 'win32') {
        execSync(`cmd /c mklink /J "${subDst.replace(/\//g, '\\')}" "${subSrc.replace(/\//g, '\\')}"`, { stdio: 'ignore' });
      } else {
        fs.symlinkSync(subSrc, subDst, 'dir');
      }
    }
  }
  synced++;
}
console.log(`Synchronized ${synced} skills with Antigravity adaptations.`);
