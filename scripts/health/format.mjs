// 只读体检报告摘要与人类可读格式化（从 agy-health.mjs 抽出，零外部依赖）

export function summarizeHealthAudit(report) {
  const summary = {
    ok: report.ok,
    read_only: true,
    overall_status: report.overall_status,
    checks: Object.fromEntries(
      ['versions', 'rules', 'ecosystem', 'task_logs', 'channels'].map((key) => [
        key,
        report[key].skipped ? 'skipped' : report[key].status,
      ]),
    ),
  };
  if (report.effective) {
    const { install_drift: bundle, summary: s, modules } = report.effective;
    if (report.effective.job_stats) summary.jobs = report.effective.job_stats;
    summary.bundle = {
      status: bundle.status_bucket,
      ready: bundle.bundle_ready,
      release: bundle.release_version,
      expectedRelease: report.effective.expected_release || null,
      releaseMatches: report.effective.release_matches ?? null,
      manifest: bundle.manifest_exists,
      checked: bundle.checked,
      missing: bundle.missing_required.length,
      drifted: bundle.drifted.length,
      skipped: bundle.drifted_skipped.length,
    };
    summary.modules = {
      total: s.total,
      installed: s.installed_count,
      used: s.used_count,
      attention: modules.filter((m) => m.gap).map((m) => m.id),
    };
    if (report.effective.currentInstall) {
      summary.currentInstall = report.effective.currentInstall;
    }
    if (report.effective.historical) {
      summary.historical = report.effective.historical;
    }
  }
  if (summary.overall_status !== 'ok' || summary.bundle?.ready === false || summary.modules?.attention.length) {
    summary.hint = '去掉 --short，加 --pretty 查看具体缺口。安装前用 -DryRun 预览。';
  }
  return summary;
}

function badge(status) {
  if (status === 'critical') return '🔴 需立即处理';
  if (status === 'warn') return '🟡 建议优化';
  if (status === 'not_installed' || status === 'skipped') return '⚪ 未安装/跳过';
  return '🟢 正常';
}

export function formatPrettyReport(rep) {
  const lines = [];
  lines.push(`=== Antigravity 只读自检报告 (${badge(rep.overall_status)}) ===`);
  lines.push('');
  lines.push(`1. 双线版本检查 (${badge(rep.versions.status)})`);
  lines.push(
    `   - 桌面端 App: ${rep.versions.app.version || '未找到'} (基线 >= ${rep.versions.app.baseline}) -> ${badge(rep.versions.app.status)}`,
  );
  if (rep.versions.app.stale_processes?.length) {
    lines.push(`   - 疑似旧进程 ${rep.versions.app.stale_processes.length} 个`);
  }
  lines.push(
    `   - agy CLI: ${rep.versions.cli.version || '未安装'} (基线 >= ${rep.versions.cli.baseline}) -> ${badge(rep.versions.cli.status)}`,
  );
  lines.push('');
  lines.push(`2. 规则文件 24 KB 截断预警 (${badge(rep.rules.status)})`);
  if (rep.rules.files.length === 0) {
    lines.push('   - 未发现 GEMINI.md / AGENTS.md');
  } else {
    for (const f of rep.rules.files) {
      lines.push(`   - ${f.path}: ${f.kb} KB (${f.bytes} bytes) -> ${badge(f.status)}`);
    }
  }
  lines.push('');
  lines.push(`3. Skills / MCP / Hooks 体检 (${badge(rep.ecosystem.status)})`);
  lines.push(`   - 用户 SKILL.md 总数: ${rep.ecosystem.skills_count}`);
  lines.push(`   - 已装插件 (${rep.ecosystem.installed_plugins.length}): ${rep.ecosystem.installed_plugins.join(', ') || '无'}`);
  lines.push(`   - MCP Servers (${rep.ecosystem.mcp_servers.length}): ${rep.ecosystem.mcp_servers.join(', ') || '无'}`);
  if (rep.ecosystem.wildcard_hooks.length) {
    for (const h of rep.ecosystem.wildcard_hooks) {
      lines.push(`   - 通配热路径钩子告警: ${h.event}[${h.matcher}] @ ${h.file}`);
    }
  } else {
    lines.push('   - 未检测到 * 通配 PreToolUse/PostToolUse 热路径钩子');
  }
  lines.push('');
  lines.push(`4. 后台任务大日志扫描 (>${rep.task_logs.threshold_mb} MB) (${badge(rep.task_logs.status)})`);
  lines.push(`   - task-*.log 总数: ${rep.task_logs.total_task_logs}, 合计 ${rep.task_logs.total_mb} MB`);
  if (rep.task_logs.large_logs.length) {
    for (const l of rep.task_logs.large_logs) {
      lines.push(`   - 大日志 ${l.mb} MB`);
    }
  } else {
    lines.push(`   - 无超过 ${rep.task_logs.threshold_mb} MB 的大日志文件`);
  }
  if (rep.channels) {
    lines.push('');
    lines.push(`5. 核心通道与插件就绪检查 (${badge(rep.channels.status)})`);
    const mb = rep.channels.mailbox_notify;
    if (!mb.installed) {
      lines.push('   - mailbox-notify: 未安装');
    } else {
      lines.push(
        `   - mailbox-notify: 上游=${mb.upstream_ok ? '正常' : '缺失'}, smartDigest=${mb.smart_digest === null ? '默认(关)' : mb.smart_digest}, 日志=${mb.log_kb} KB${mb.recent_error ? `, 近期告警=${mb.recent_error}` : ''}`,
      );
    }
    const dt = rep.channels.desktop_relay;
    lines.push(
      `   - 桌面接力: AGY_DESKTOP_ROOT=${dt.root_configured ? (dt.root_valid ? '有效' : '无效') : '未配置'}${dt.global_relay_warning ? '（告警: 全局 AGY_DESKTOP_UI=relay 会劫持 --backend auto）' : ''}`,
    );
    const gm = rep.channels.gemlatch_mcp;
    lines.push(
      `   - gemlatch MCP: ${gm.registered ? (gm.script_exists ? '已注册' : '路径失效') : gm.skill_installed ? '未注册（可用 install.ps1 -RegisterGemlatchMcp 注册）' : '未安装'}`,
    );
  }
  if (rep.effective) {
    const ef = rep.effective;
    const s = ef.summary;
    const stateLabel = (st) =>
      ({
        used: '已使用',
        idle_no_eligible_tasks: '就绪(近N天无适用任务)',
        pending_verification: '待本机验证',
        missing_rule: '缺规则',
        needs_attention: '待修复',
        not_installed: '未安装',
      })[st] || st;
    const mark = (v) => (v ? '✓' : '·');
    lines.push('');
    lines.push(`6. 功能实际生效核验 L1~L5（近 ${ef.window_days} 天，扫描 ${ef.active_sessions_scanned}/${ef.active_sessions_total} 活跃会话）`);
    lines.push(
      `   - 汇总: 总计=${s.total}, 已安装=${s.installed_count}, 已配置=${s.configured_count}, 已加载=${s.loaded_count}, 已验证=${s.verified_count}, 已使用=${s.used_count}, 缺规则=${s.missing_rule_count}, 待修复=${s.needs_attention_count}, 未安装=${s.not_installed_count}, 漂移=${s.drift_count || 0}, 套件就绪=${s.bundle_ready === true ? '是' : s.bundle_ready === false ? '否' : '未知'}(${s.release_version || '未知'}), 排除模拟单=${s.synthetic_jobs_excluded || 0}`,
    );
    if (ef.job_stats) {
      const jobs = ef.job_stats;
      for (const [key,label] of [['desktop','桌面接力'],['web','网页'],['codex','Codex 协作']]) {
        const b = jobs[key];
        const time = b?.durationSamples ? `，已知耗时中位 ${b.p50Ms} ms（${b.durationSamples} 单）` : '，耗时未知';
        lines.push(`   - ${label}作业（近期更新） ` + (b
          ? `完成 ${b.completed}/${b.total}（${b.completedPct === null ? '无样本' : b.completedPct + '%'}），失败 ${b.failed}，待处理 ${b.pending}，待核实 ${b.uncertain}` +
            (key === 'desktop' ? `，${b.batches} 个批量任务，共 ${b.units} 份文件` : '') + time
          : '数据不可用'));
      }
      if (jobs.skipped || jobs.duplicates) lines.push(`   - 跳过 ${jobs.skipped} 条异常来源或记录，去重 ${jobs.duplicates} 条`);
    }
    if (ef.expected_release && ef.release_matches === false) {
      lines.push(`   - 版本不匹配告警: 当前安装=${s.release_version || '未知'}，期望=${ef.expected_release}`);
    }
    if (ef.currentInstall) {
      const ci = ef.currentInstall;
      lines.push(
        `   - 当前安装批次: status=${ci.status}, evidenceComplete=${Boolean(ci.evidenceComplete)}, succeeded=${ci.succeeded ?? 0}/${ci.total ?? 0}`,
      );
    }
    const drift = ef.install_drift;
    if (drift?.manifest_exists && !drift.bundle_ready) {
      for (const [label, files] of [
        ['缺失', drift.missing_required],
        ['保留本地修改', drift.drifted_skipped],
        ['差异或无法比对', drift.drifted.map((d) => d.file)],
      ]) {
        if (files.length) {
          lines.push(`   - ${label} ${files.length} 项：${files.slice(0, 3).join('、')}${files.length > 3 ? ' 等' : ''}`);
        }
      }
      lines.push('   - 先在仓库运行 .\\install.ps1 -DryRun 核对安装目标和差异，保留本地修改后再修复。');
    }
    if (ef.desktop_compliance) {
      const dc = ef.desktop_compliance;
      lines.push(
        `   - Desktop 四维状态: 目录就绪=${dc.dir_ready}, 环境配置=${dc.env_configured}, 挂载授权=${dc.mount_authorized}, 队列激活=${dc.queue_armed}`,
      );
    }
    for (const m of ef.modules) {
      const lv = m.levels;
      const flags = `L1${mark(lv.l1_installed)} L2${mark(lv.l2_configured)} L3${mark(lv.l3_loaded)} L4${mark(lv.l4_verified)} L5${mark(lv.l5_used)}`;
      const hashTxt = m.hash_match === true ? '哈希一致' : m.hash_match === false ? '哈希不一致' : '无对照';
      const usedTxt =
        m.recent_calls > 0
          ? `近${ef.window_days}天=${m.recent_calls}${m.last_used_at ? ` (${m.last_used_at.slice(0, 10)})` : ''}`
          : `近${ef.window_days}天=0`;
      lines.push(`   - [${m.highest_level}] ${m.name} | ${flags} | ${stateLabel(m.usage_state)} | ${hashTxt} | ${usedTxt}`);
      if (m.gap) lines.push(`       缺口: ${m.gap}`);
    }
  }
  return lines.join('\n');
}
