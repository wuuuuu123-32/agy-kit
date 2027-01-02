import path from 'node:path';

// agy-work 分层帮助与错参恢复示例（零外部依赖、纯只读、无副作用）

const ROOT_USAGE = 'agy-work.mjs <task|snapshot|review|verify|prefs|trace|proposal> <操作> [--stdin] [--db <路径>]';
const WS_PS_EXAMPLE = '"$((Get-Location).Path)"';

function formatAbsWorkspace(cwd = process.cwd()) {
  const abs = path.resolve(cwd);
  const normalized = process.platform === 'win32' ? abs.replaceAll('\\', '/') : abs;
  if (/["$`\\]/.test(normalized)) {
    return `'${normalized.replaceAll("'", "''")}'`;
  }
  return `"${normalized}"`;
}

function resolveExampleWorkspace(example, cwd) {
  if (typeof example !== 'string' || !example.includes(WS_PS_EXAMPLE)) return example;
  return example.replaceAll(WS_PS_EXAMPLE, () => formatAbsWorkspace(cwd));
}

export const WORK_GROUPS = Object.freeze({
  snapshot: {
    summary: '只读查进度、分组计数、选定项与任务核对。',
    actions: {
      inbox: {
        summary: '一次返回当前项目分组计数与首页待办编号（只读）。',
        usage: 'node scripts/agy-work.mjs snapshot inbox --workspace <绝对路径> [--short] [--offset N] [--limit N]',
        required: ['workspace'],
        optional: ['workspaceKey', 'offset', 'limit', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs snapshot inbox --workspace "$((Get-Location).Path)" --short'],
      },
      select: {
        summary: '依据上一页 viewId/offset/limit 与 ordinal 重验并只读返回续作卡。',
        usage: 'node scripts/agy-work.mjs snapshot select --stdin',
        required: ['workspace', 'previous', 'ordinal'],
        optional: ['workspaceKey', 'short', 'observeJobs', 'db'],
        examples: ['echo \'{"workspace":"E:/example","previous":{"viewId":"v1","offset":0,"limit":5},"ordinal":1}\' | node scripts/agy-work.mjs snapshot select --stdin'],
      },
      show: {
        summary: '查看当前项目或深度核对指定任务。',
        usage: 'node scripts/agy-work.mjs snapshot show [任务编号] [--short] [--verify]',
        required: [],
        optional: ['workspace', 'workspaceKey', 'taskId', 'short', 'verify', 'allBranches', 'db'],
        examples: ['node scripts/agy-work.mjs snapshot show --short'],
      },
      'control-center': {
        summary: '兼容旧版优先级总览（只读）。',
        usage: 'node scripts/agy-work.mjs snapshot control-center [--short]',
        required: [],
        optional: ['workspace', 'workspaceKey', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs snapshot control-center --short'],
      },
    },
  },
  task: {
    summary: '任务建档、跨天接续、插曲暂停恢复、租约与维护清理。',
    actions: {
      pickup: {
        summary: '只读核对续作条件与文件变化，不激活任务。长卡按 expand 分页核对省略项。',
        usage: 'node scripts/agy-work.mjs task pickup [任务编号] --workspace <绝对路径> [--short] [--observeJobs]',
        required: ['workspace'],
        optional: ['workspaceKey', 'taskId', 'expectedRevision', 'offset', 'limit', 'date', 'title', 'plan', 'observeJobs', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task pickup --workspace "$((Get-Location).Path)" --short'],
      },
      preview: {
        summary: '预览指定任务并核对本地证据（只读）。',
        usage: 'node scripts/agy-work.mjs task preview [任务编号] --workspace <绝对路径> [--short]',
        required: ['workspace', 'taskId'],
        optional: ['workspaceKey', 'sessionKey', 'expectedRevision', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task preview T-1 --workspace "$((Get-Location).Path)" --short'],
      },
      reconcile: {
        summary: '只读对账指定任务与证据摘要，不激活任务。',
        usage: 'node scripts/agy-work.mjs task reconcile [任务编号] --workspace <绝对路径> [--short]',
        required: ['workspace', 'taskId'],
        optional: ['workspaceKey', 'expectedRevision', 'currentDigests', 'receipts', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task reconcile T-1 --workspace "$((Get-Location).Path)" --short'],
      },
      checkpoint: {
        summary: '保存短进度检查点（幂等，需 operationId）。',
        usage: 'node scripts/agy-work.mjs task checkpoint --stdin',
        required: ['workspace', 'operationId'],
        optional: ['taskId', 'expectedRevision', 'owner', 'title', 'goal', 'step', 'decisions', 'constraints', 'unresolved', 'next', 'files', 'jobs', 'plan', 'adopt', 'reviewedHead', 'reviewedRevision', 'short', 'db'],
        examples: ['echo \'{"workspace":"E:/example","operationId":"op-1","title":"示例","goal":"完成M1","step":"初始化","next":"验证"}\' | node scripts/agy-work.mjs task checkpoint --stdin'],
      },
      expand: {
        summary: '分页展开长任务卡指定字段（只读）。',
        usage: 'node scripts/agy-work.mjs task expand --workspace <绝对路径> --taskId <ID> --expectedRevision <N> --section <字段> [--offset 0]',
        required: ['workspace', 'taskId', 'expectedRevision', 'section'],
        optional: ['offset', 'plan', 'observeJobs', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task expand --workspace "$((Get-Location).Path)" --taskId T-1 --expectedRevision 1 --section constraints --offset 0'],
      },
      claim: {
        summary: '写入前申请 15 分钟租约锁（不锁文件系统）。',
        usage: 'node scripts/agy-work.mjs task claim --stdin',
        required: ['workspace', 'taskId', 'expectedRevision', 'operationId', 'owner'],
        optional: ['reviewedRevision', 'plan', 'observeJobs', 'short', 'db'],
        examples: ['echo \'{"workspace":"E:/example","taskId":"T-1","expectedRevision":1,"operationId":"claim-1","owner":"sess-a"}\' | node scripts/agy-work.mjs task claim --stdin'],
      },
      release: {
        summary: '释放当前会话持有的任务租约。',
        usage: 'node scripts/agy-work.mjs task release --stdin',
        required: ['workspace', 'taskId', 'expectedRevision', 'operationId', 'owner'],
        optional: ['short', 'db'],
        examples: ['echo \'{"workspace":"E:/example","taskId":"T-1","expectedRevision":2,"operationId":"rel-1","owner":"sess-a"}\' | node scripts/agy-work.mjs task release --stdin'],
      },
      start: {
        summary: '创建并登记一个新任务。',
        usage: 'node scripts/agy-work.mjs task start --stdin',
        required: ['workspace', 'title'],
        optional: ['taskId', 'parentTaskId', 'goal', 'state', 'next', 'constraints', 'unresolved', 'evidence', 'jobRefs', 'sessionKey', 'operationId', 'db'],
        examples: ['echo \'{"workspace":"E:/example","title":"示例任务","state":"active"}\' | node scripts/agy-work.mjs task start --stdin'],
      },
      update: {
        summary: '更新任务状态、进度或证据（需 expectedRevision）。',
        usage: 'node scripts/agy-work.mjs task update --stdin',
        required: ['workspace', 'taskId', 'expectedRevision'],
        optional: ['owner', 'state', 'next', 'goal', 'constraints', 'unresolved', 'evidence', 'jobRefs', 'operationId', 'reviewedHead', 'short', 'db'],
        examples: ['echo \'{"workspace":"E:/example","taskId":"T-1","expectedRevision":1,"next":"运行回归"}\' | node scripts/agy-work.mjs task update --stdin'],
      },
      pause: {
        summary: '暂停指定任务并记录当前位置。',
        usage: 'node scripts/agy-work.mjs task pause --stdin',
        required: ['workspace', 'taskId', 'expectedRevision'],
        optional: ['owner', 'next', 'cursor', 'unresolved', 'evidence', 'operationId', 'short', 'db'],
        examples: ['echo \'{"workspace":"E:/example","taskId":"T-1","expectedRevision":1,"next":"稍后继续"}\' | node scripts/agy-work.mjs task pause --stdin'],
      },
      finish: {
        summary: '结束任务并保存结论与变更摘要。',
        usage: 'node scripts/agy-work.mjs task finish --stdin',
        required: ['workspace', 'taskId', 'expectedRevision'],
        optional: ['owner', 'state', 'conclusion', 'changes', 'impact', 'openQuestions', 'sessionKey', 'operationId', 'short', 'db'],
        examples: ['echo \'{"workspace":"E:/example","taskId":"T-1","expectedRevision":1,"conclusion":"已完成验证"}\' | node scripts/agy-work.mjs task finish --stdin'],
      },
      branch: {
        summary: '从父任务派生子任务。',
        usage: 'node scripts/agy-work.mjs task branch --stdin',
        required: ['workspace', 'parentTaskId', 'title'],
        optional: ['taskId', 'expectedRevision', 'owner', 'parentState', 'goal', 'next', 'operationId', 'db'],
        examples: ['echo \'{"workspace":"E:/example","parentTaskId":"T-1","title":"排查子问题"}\' | node scripts/agy-work.mjs task branch --stdin'],
      },
      'pause-branch': {
        summary: '单事务暂停父任务并切入插曲子任务。',
        usage: 'node scripts/agy-work.mjs task pause-branch --stdin',
        required: ['workspace', 'parentTaskId', 'expectedRevision', 'childWorkspace', 'childTitle', 'operationId'],
        optional: ['childTaskId', 'owner', 'parentCursor', 'parentNext', 'childGoal', 'childNext', 'sessionKey', 'db'],
        examples: ['echo \'{"workspace":"E:/main","parentTaskId":"T-1","expectedRevision":1,"childWorkspace":"E:/sub","childTitle":"临时排查","operationId":"pb-1"}\' | node scripts/agy-work.mjs task pause-branch --stdin'],
      },
      return: {
        summary: '校验两端状态一致后从插曲返回父任务。',
        usage: 'node scripts/agy-work.mjs task return --stdin',
        required: ['workspace', 'childWorkspace', 'parentTaskId', 'childTaskId', 'expectedRevision', 'childRevision', 'sessionKey', 'operationId'],
        optional: ['owner', 'short', 'db'],
        examples: ['echo \'{"workspace":"E:/main","childWorkspace":"E:/sub","parentTaskId":"T-1","childTaskId":"T-2","expectedRevision":2,"childRevision":2,"sessionKey":"s1","operationId":"ret-1"}\' | node scripts/agy-work.mjs task return --stdin'],
      },
      'abandon-return': {
        summary: '显式放弃待返回的父子插曲绑定。',
        usage: 'node scripts/agy-work.mjs task abandon-return --stdin',
        required: ['workspace', 'parentTaskId', 'childTaskId', 'expectedRevision', 'operationId', 'confirmAbandon'],
        optional: ['short', 'db'],
        examples: ['node scripts/agy-work.mjs task abandon-return --help'],
        risk: '不可逆解除返回绑定，真实执行需 confirmAbandon:true。',
      },
      'rebind-return': {
        summary: '人工确认后重新绑定当前会话返回焦点。',
        usage: 'node scripts/agy-work.mjs task rebind-return --stdin',
        required: ['workspace', 'childWorkspace', 'parentTaskId', 'childTaskId', 'expectedRevision', 'childRevision', 'sessionKey', 'operationId', 'confirmRebindFocus'],
        optional: ['short', 'db'],
        examples: ['node scripts/agy-work.mjs task rebind-return --help'],
        risk: '会切换会话返回焦点，真实执行需 confirmRebindFocus:true。',
      },
      resume: {
        summary: '恢复任务并核对证据摘要。',
        usage: 'node scripts/agy-work.mjs task resume [任务编号] --workspace <绝对路径>',
        required: ['workspace', 'taskId'],
        optional: ['sessionKey', 'expectedRevision', 'owner', 'activate', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task resume T-1 --workspace "$((Get-Location).Path)" --short'],
      },
      list: {
        summary: '分页列出当前工作区任务索引（只读）。',
        usage: 'node scripts/agy-work.mjs task list --workspace <绝对路径> [--offset 0] [--limit 20] [--short]',
        required: ['workspace'],
        optional: ['workspaceKey', 'offset', 'limit', 'allBranches', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task list --workspace "$((Get-Location).Path)" --limit 10 --short'],
      },
      inspect: {
        summary: '查看单条任务详情（只读）。',
        usage: 'node scripts/agy-work.mjs task inspect <任务编号> --workspace <绝对路径> [--short]',
        required: ['workspace', 'taskId'],
        optional: ['workspaceKey', 'allBranches', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task inspect T-1 --workspace "$((Get-Location).Path)" --short'],
      },
      handoff: {
        summary: '生成脱敏短交接摘要（只读）。',
        usage: 'node scripts/agy-work.mjs task handoff [任务编号] --workspace <绝对路径> [--short]',
        required: ['workspace'],
        optional: ['taskId', 'allBranches', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task handoff T-1 --workspace "$((Get-Location).Path)" --short'],
      },
      export: {
        summary: '导出当前工作区脱敏任务列表（只读）。',
        usage: 'node scripts/agy-work.mjs task export --workspace <绝对路径> [--offset 0] [--limit 50]',
        required: ['workspace'],
        optional: ['offset', 'limit', 'allBranches', 'short', 'db'],
        examples: ['node scripts/agy-work.mjs task export --workspace "$((Get-Location).Path)" --limit 20'],
      },
      bookmark: {
        summary: '内部交付书签由 token-guard 在主会话 Stop 时记录，CLI 仅提供说明。',
        usage: 'node scripts/agy-work.mjs task bookmark --help',
        required: [],
        optional: [],
        examples: ['node scripts/agy-work.mjs task pickup --workspace "$((Get-Location).Path)" --short'],
        risk: '只读查看最近交付位置请使用 pickup。不要手动构造会话编号或写入书签。',
      },
      purge: {
        summary: '清理过期已完成任务；默认仅输出 planId 预览，加 --apply 才执行。',
        usage: 'node scripts/agy-work.mjs task purge --workspace <绝对路径> [--finishedTaskDays 30] [--apply --planId <ID> --confirm-user-authorized]',
        required: ['workspace'],
        optional: ['finishedTaskDays', 'apply', 'planId', 'at', 'confirm-user-authorized', 'db'],
        examples: ['node scripts/agy-work.mjs task purge --workspace "$((Get-Location).Path)" --finishedTaskDays 30'],
        risk: '加 --apply --confirm-user-authorized 会永久删除匹配的已完成记录，务必先预览并核对 planId。',
      },
      clear: {
        summary: '清空整个工作库的任务索引（高危，不支持按项目或编号清除）。',
        usage: 'node scripts/agy-work.mjs task clear --db <路径> --confirm-clear-all --backup-confirmed',
        required: ['confirm-clear-all', 'backup-confirmed'],
        optional: ['db', 'config'],
        examples: ['node scripts/agy-work.mjs task clear --help'],
        risk: '破坏性不可逆操作：清空整个 --db 工作库，必须在用户确认且已备份后执行。不支持 --workspace 或位置参数。',
      },
    },
  },
  review: {
    summary: '保存设计判据、收集变更集、映射本地实测证据核验。',
    actions: {
      plan: {
        summary: '登记设计判据与 targetRef。',
        usage: 'node scripts/agy-work.mjs review plan --stdin',
        required: ['criteria'],
        optional: ['designRef', 'taskId', 'workspace', 'baseline', 'criteriaVersion', 'db'],
        examples: ['echo \'{"designRef":"D-1","workspace":"E:/example","criteria":[{"id":"R1","text":"测试通过","targetRef":"README.md"}]}\' | node scripts/agy-work.mjs review plan --stdin'],
      },
      collect: {
        summary: '脱敏并按字节预算打包变更与测试结果（只读）。',
        usage: 'node scripts/agy-work.mjs review collect --stdin',
        required: [],
        optional: ['baseline', 'files', 'tests', 'failures', 'unverified', 'maxBytes'],
        examples: ['echo \'{"files":["scripts/agy-work.mjs"],"tests":[]}\' | node scripts/agy-work.mjs review collect --stdin'],
      },
      verify: {
        summary: '将外部复核结论与本地回执核对，缺证据强降 insufficient。',
        usage: 'node scripts/agy-work.mjs review verify --stdin',
        required: ['checks'],
        optional: ['designRef', 'db'],
        examples: ['echo \'{"checks":[{"id":"R1","verdict":"pass","evidenceRef":"receipt.json"}]}\' | node scripts/agy-work.mjs review verify --stdin'],
      },
    },
  },
  verify: {
    summary: '解释任务五层生效证据。',
    actions: {
      explain: {
        summary: '只读解释单条任务在 L1–L5 各层的生效状态。',
        usage: 'node scripts/agy-work.mjs verify explain --stdin',
        required: ['taskId'],
        optional: ['db', 'codeBuildId', 'installedBuildId'],
        examples: ['echo \'{"taskId":"T-1"}\' | node scripts/agy-work.mjs verify explain --stdin'],
      },
    },
  },
  prefs: {
    summary: '有范围与有效期的本地偏好管理。',
    actions: {
      list: {
        summary: '列出当前本地偏好（只读）。',
        usage: 'node scripts/agy-work.mjs prefs list',
        required: [],
        optional: ['db'],
        examples: ['node scripts/agy-work.mjs prefs list'],
      },
      explain: {
        summary: '解释某项偏好当前生效值与来源（只读）。',
        usage: 'node scripts/agy-work.mjs prefs explain --stdin',
        required: ['key'],
        optional: ['workspace', 'sessionKey', 'db'],
        examples: ['echo \'{"key":"ui.noPopup"}\' | node scripts/agy-work.mjs prefs explain --stdin'],
      },
      set: {
        summary: '设置带范围和有效期的偏好（仅限用户可信输入）。',
        usage: 'node scripts/agy-work.mjs prefs set --stdin',
        required: ['key', 'value', 'scope'],
        optional: ['workspace', 'ttlMs', 'reason', 'db'],
        examples: ['echo \'{"key":"ui.noPopup","value":true,"scope":"session"}\' | node scripts/agy-work.mjs prefs set --stdin'],
      },
      reset: {
        summary: '重置指定范围的偏好。',
        usage: 'node scripts/agy-work.mjs prefs reset --stdin',
        required: ['key'],
        optional: ['scope', 'workspace', 'db'],
        examples: ['echo \'{"key":"ui.noPopup","scope":"session"}\' | node scripts/agy-work.mjs prefs reset --stdin'],
      },
      undo: {
        summary: '撤销最近一次偏好变更。',
        usage: 'node scripts/agy-work.mjs prefs undo --stdin',
        required: [],
        optional: ['key', 'db'],
        examples: ['node scripts/agy-work.mjs prefs undo --stdin'],
      },
    },
  },
  trace: {
    summary: '本地调用追踪记录与指标汇总。',
    actions: {
      log: {
        summary: '记录一条追踪事件（未知值保留 null）。',
        usage: 'node scripts/agy-work.mjs trace log --stdin',
        required: ['taskId', 'event'],
        optional: ['payload', 'db'],
        examples: ['echo \'{"taskId":"T-1","event":"route_decision"}\' | node scripts/agy-work.mjs trace log --stdin'],
      },
      show: {
        summary: '查看指定任务追踪时间线（只读）。',
        usage: 'node scripts/agy-work.mjs trace show --stdin',
        required: ['taskId'],
        optional: ['db'],
        examples: ['echo \'{"taskId":"T-1"}\' | node scripts/agy-work.mjs trace show --stdin'],
      },
      summary: {
        summary: '汇总本地追踪计数与错配状态（只读）。',
        usage: 'node scripts/agy-work.mjs trace summary --stdin',
        required: [],
        optional: ['taskId', 'db'],
        examples: ['echo \'{}\' | node scripts/agy-work.mjs trace summary --stdin'],
      },
      replay: {
        summary: '离线回放轮次事件流（只读）。',
        usage: 'node scripts/agy-work.mjs trace replay --stdin',
        required: ['events'],
        optional: [],
        examples: ['echo \'{"events":[]}\' | node scripts/agy-work.mjs trace replay --stdin'],
      },
      metrics: {
        summary: '计算输入事件指标（只读）。',
        usage: 'node scripts/agy-work.mjs trace metrics --stdin',
        required: ['events'],
        optional: [],
        examples: ['echo \'{"events":[]}\' | node scripts/agy-work.mjs trace metrics --stdin'],
      },
      'merge-intervals': {
        summary: '合并重叠时间区间（只读）。',
        usage: 'node scripts/agy-work.mjs trace merge-intervals --stdin',
        required: ['intervals'],
        optional: [],
        examples: ['echo \'{"intervals":[[1,3],[2,5]]}\' | node scripts/agy-work.mjs trace merge-intervals --stdin'],
      },
    },
  },
  proposal: {
    summary: '纠正分类、提案管理、增量候选发现、可追溯遗忘与两阶段增量整理。',
    actions: {
      classify: {
        summary: '分类用户纠正意图（纯解释/临时偏好/单次待复测/规则提案）。',
        usage: 'node scripts/agy-work.mjs proposal classify --stdin',
        required: ['text'],
        optional: ['context'],
        examples: ['echo \'{"text":"这次别弹窗"}\' | node scripts/agy-work.mjs proposal classify --stdin'],
      },
      discover: {
        summary: '只读源材料增量发现高信号记忆候选，默认仅更新本地派生索引（传 updateIndex:false 零写入），自动遵守遗忘墓碑。',
        usage: 'node scripts/agy-work.mjs proposal discover --stdin',
        required: [],
        optional: ['sources', 'records', 'project', 'proposalsDir', 'tombstonesFile', 'updateIndex'],
        examples: ['echo \'{"records":[{"text":"默认先定位再读片段"}],"updateIndex":false}\' | node scripts/agy-work.mjs proposal discover --stdin'],
      },
      capture: {
        summary: 'Phase 1：幂等捕获结构化成果到暂存队列（不改写摘要或笔记，可选 fromTaskId 只读导入已完成任务）。',
        usage: 'node scripts/agy-work.mjs proposal capture --stdin',
        required: [],
        optional: ['text', 'items', 'fromTaskId', 'title', 'source', 'sourceRef', 'project', 'course', 'scope', 'kind', 'section', 'verified', 'idempotencyKey', 'proposalsDir', 'tombstonesFile'],
        examples: ['echo \'{"text":"默认先跑局部单测再回归","project":"demo","verified":true}\' | node scripts/agy-work.mjs proposal capture --stdin'],
      },
      consolidate: {
        summary: 'Phase 2：按需增量整理已确认成果至受管摘要（默认 apply:false 预览；失败仅回滚摘要快照，保留 Phase 1 成果可续跑）。',
        usage: 'node scripts/agy-work.mjs proposal consolidate --stdin',
        required: [],
        optional: ['apply', 'limit', 'project', 'course', 'scope', 'resumeRunId', 'includeUnverified', 'proposalsDir', 'notesDir', 'tombstonesFile'],
        examples: ['echo \'{"apply":false,"limit":8}\' | node scripts/agy-work.mjs proposal consolidate --stdin'],
        risk: 'apply:true 会更新受管摘要 managed-summary.md（先拍快照，基线不符或有手改则拒绝覆盖）。',
      },
      staging: {
        summary: '只读查看 Phase 1 暂存队列状态与最近 Phase 2 整理记录。',
        usage: 'node scripts/agy-work.mjs proposal staging [--stdin]',
        required: [],
        optional: ['status', 'proposalsDir'],
        examples: ['node scripts/agy-work.mjs proposal staging'],
      },
      forget: {
        summary: '可追溯遗忘记忆（默认 apply:false 仅 dry-run 预览；apply:true 写墓碑防复活，绝不改 ~/.mnemon）。',
        usage: 'node scripts/agy-work.mjs proposal forget --stdin',
        required: [],
        optional: ['filePath', 'title', 'query', 'contentSha256', 'source', 'project', 'course', 'account', 'scope', 'reason', 'mode', 'apply', 'wildcardScope', 'notesDir', 'tombstonesFile'],
        examples: ['echo \'{"query":"示例","apply":false}\' | node scripts/agy-work.mjs proposal forget --stdin'],
        risk: 'apply:true 会写入墓碑；mode=deactivate_agy_note 仅停用插件内 notes，外部 ~/.mnemon 自动降级为 suppress。',
      },
      unforget: {
        summary: '按 tombstoneId 撤销遗忘墓碑（保留审计历史，不物理擦除）。',
        usage: 'node scripts/agy-work.mjs proposal unforget --stdin',
        required: ['tombstoneId'],
        optional: ['reason', 'notesDir', 'tombstonesFile'],
        examples: ['echo \'{"tombstoneId":"TMB-12345678"}\' | node scripts/agy-work.mjs proposal unforget --stdin'],
      },
      tombstones: {
        summary: '只读列出记忆遗忘墓碑记录。',
        usage: 'node scripts/agy-work.mjs proposal tombstones [--stdin]',
        required: [],
        optional: ['includeRevoked', 'notesDir', 'tombstonesFile'],
        examples: ['node scripts/agy-work.mjs proposal tombstones'],
      },
      create: {
        summary: '生成最小差异规则提案（不自动修改目标文件）。',
        usage: 'node scripts/agy-work.mjs proposal create --stdin',
        required: ['targetFile', 'afterText'],
        optional: ['beforeText', 'scope', 'reason', 'rollbackPlan'],
        examples: ['echo \'{"targetFile":"docs/note.md","afterText":"新增要点"}\' | node scripts/agy-work.mjs proposal create --stdin'],
      },
      list: {
        summary: '列出已登记提案（只读）。',
        usage: 'node scripts/agy-work.mjs proposal list',
        required: [],
        optional: [],
        examples: ['node scripts/agy-work.mjs proposal list'],
      },
      reject: {
        summary: '拒绝提案并记入 suppressed.json，避免重复打扰。',
        usage: 'node scripts/agy-work.mjs proposal reject --stdin',
        required: ['proposalId'],
        optional: [],
        examples: ['echo \'{"proposalId":"P-1"}\' | node scripts/agy-work.mjs proposal reject --stdin'],
      },
      apply: {
        summary: '应用已确认且基线未漂移的提案。',
        usage: 'node scripts/agy-work.mjs proposal apply --stdin',
        required: ['proposalId', 'userConfirmed'],
        optional: [],
        examples: ['node scripts/agy-work.mjs proposal list'],
        risk: '会修改目标文件；真实执行须 userConfirmed:true 且基线 SHA-256 一致，手改过则拒绝覆盖。',
      },
      rollback: {
        summary: '回滚已应用且未被手改的提案。',
        usage: 'node scripts/agy-work.mjs proposal rollback --stdin',
        required: ['proposalId'],
        optional: [],
        examples: ['echo \'{"proposalId":"P-1"}\' | node scripts/agy-work.mjs proposal rollback --stdin'],
        risk: '仅当目标文件仍与 appliedSha256 一致时才回滚，避免覆盖用户手改。',
      },
      report: {
        summary: '格式化五层更新汇报文本。',
        usage: 'node scripts/agy-work.mjs proposal report --stdin',
        required: ['items'],
        optional: ['hostLoadedStatus'],
        examples: ['echo \'{"items":[],"hostLoadedStatus":"unknown"}\' | node scripts/agy-work.mjs proposal report --stdin'],
      },
    },
  },
});

const READ_ONLY_HIGHLIGHTS = Object.freeze([
  'snapshot inbox --workspace <绝对路径> [--short] [--offset N] [--limit N]  一次查全分组计数与首页待办编号',
  'snapshot select --stdin  依据上页 viewId/offset/limit 与 ordinal 重验并只读返回续作卡',
  'snapshot show [任务编号] [--short] [--verify]  查看当前项目或深度核对指定任务',
  'task pickup [任务编号] --workspace <绝对路径> [--date YYYY-MM-DD] [--short]  核对续作条件，不激活任务',
  'task preview [任务编号] --workspace <路径>  预览任务并核对证据',
  'snapshot control-center [--short]  兼容旧版优先级总览',
]);

export function getWorkHelp(group, action, cwd = process.cwd()) {
  if (!group) {
    return {
      usage: ROOT_USAGE,
      groups: Object.fromEntries(Object.entries(WORK_GROUPS).map(([k, v]) => [k, v.summary])),
      readOnly: READ_ONLY_HIGHLIGHTS,
      examples: [
        'node scripts/agy-work.mjs task --help',
        resolveExampleWorkspace('node scripts/agy-work.mjs snapshot inbox --workspace "$((Get-Location).Path)" --short', cwd),
        resolveExampleWorkspace('node scripts/agy-work.mjs task pickup --workspace "$((Get-Location).Path)" --short', cwd),
      ],
      hint: '用 <组> --help 或 <组> <操作> --help 查看具体参数与示例。用 --stdin 显式传入 JSON 对象；写入前请核对工作区、编号和修订号。',
    };
  }
  const g = Object.hasOwn(WORK_GROUPS, group) ? WORK_GROUPS[group] : null;
  if (!g) {
    return {
      usage: ROOT_USAGE,
      error: `未知操作组: ${group}`,
      availableGroups: Object.keys(WORK_GROUPS),
      example: 'node scripts/agy-work.mjs --help',
    };
  }
  if (!action) {
    return {
      group,
      usage: `agy-work.mjs ${group} <${Object.keys(g.actions).join('|')}> [参数]`,
      summary: g.summary,
      actions: Object.fromEntries(Object.entries(g.actions).map(([k, v]) => [k, {
        summary: v.summary,
        example: resolveExampleWorkspace(v.examples[0], cwd),
        ...(v.risk ? { risk: v.risk } : {}),
      }])),
      hint: `查看单个操作详情：node scripts/agy-work.mjs ${group} <操作> --help`,
    };
  }
  const a = Object.hasOwn(g.actions, action) ? g.actions[action] : null;
  if (!a) {
    return {
      group,
      action,
      usage: `agy-work.mjs ${group} <${Object.keys(g.actions).join('|')}> [参数]`,
      error: `未知操作: ${group} ${action}`,
      availableActions: Object.keys(g.actions),
      example: `node scripts/agy-work.mjs ${group} --help`,
    };
  }
  return {
    group,
    action,
    usage: a.usage,
    summary: a.summary,
    required: a.required,
    optional: a.optional,
    examples: a.examples.map((ex) => resolveExampleWorkspace(ex, cwd)),
    ...(a.risk ? { risk: a.risk } : {}),
  };
}

export function getExampleForError(group, action, cwd = process.cwd()) {
  const g = Object.hasOwn(WORK_GROUPS, group) ? WORK_GROUPS[group] : null;
  if (!g) return 'node scripts/agy-work.mjs --help';
  const a = Object.hasOwn(g.actions, action) ? g.actions[action] : null;
  if (a?.examples?.[0]) return resolveExampleWorkspace(a.examples[0], cwd);
  return `node scripts/agy-work.mjs ${group} --help`;
}
