// 校验核心 Markdown 文档中的相对链接零死链（离线只读）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CHECKED_DOCS = [
  'README.md',
  'AGENTS.md',
  'skills/agy-workflow/SKILL.md',
  'skills/autonomous-verify-loop/SKILL.md',
  'plugins/tandem-codex/skills/tandem/SKILL.md',
  ...fs.readdirSync(path.join(REPO_ROOT, 'docs'), { recursive: true })
    .filter(name => name.endsWith('.md')).map(name => path.join('docs', name)),
];

const LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;

test('v2 文档相对链接全部有效', () => {
  const broken = [];
  for (const relDoc of CHECKED_DOCS) {
    const absDoc = path.join(REPO_ROOT, relDoc);
    assert.ok(fs.existsSync(absDoc), `缺少文档: ${relDoc}`);
    const content = fs.readFileSync(absDoc, 'utf8');
    // 跳过 fenced code blocks
    const stripped = content.replace(/```[\s\S]*?```/g, '');
    for (const m of stripped.matchAll(LINK_RE)) {
      const rawTarget = m[1].trim();
      if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
      const targetNoAnchor = rawTarget.split('#')[0];
      if (!targetNoAnchor) continue;
      const resolved = path.resolve(path.dirname(absDoc), targetNoAnchor);
      if (!fs.existsSync(resolved)) {
        broken.push({ doc: relDoc, link: rawTarget, resolved });
      }
    }
  }
  assert.deepEqual(broken, [], `发现死链: ${JSON.stringify(broken)}`);
});

test('规则模板与仓库约定均严格低于 15 KB（防 24 KB 截断）', () => {
  for (const rel of ['rules/GEMINI.example.md', 'AGENTS.md']) {
    const bytes = fs.statSync(path.join(REPO_ROOT, rel)).size;
    const limit = rel === 'AGENTS.md' ? 15000 : 9000;
    assert.ok(bytes < limit, rel + ' 达到字节上限 ' + limit + '，实际 ' + bytes);
  }
});
