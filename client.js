/**
 * DSH Web Client surface for dsh-incremental-context-compress.
 *
 * A compact switch in `conversation.composer.dock` reads a bounded, owner-only
 * GET projection from the Host. Toggling and explicit refreshes use the normal
 * session command plane; passive polling never writes command events to the
 * DSH session log.
 */
window.__ModuleLoader__.load({
  id: 'dsh-incremental-context-compress',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useId, useMemo, useRef, useState } = React
    const createPortal = typeof ReactDOM.createPortal === 'function'
      ? ReactDOM.createPortal
      : (ReactDOM.default && ReactDOM.default.createPortal)
    const NS = 'incrementalContextCompressUi'
    const SNAPSHOT_PATH = '/ctxpack/ui/snapshot'

    const ZH = {
      'brand.title': '海马体',
      'brand.subtitle': '缓存友好记忆 · 尾注融合 · 依赖与因果回源',
      'action.expand': '展开',
      'action.collapse': '收起',
      'action.refreshNow': '立即整理',
      'action.refreshing': '整理中…',
      'action.toggleLabel': '开启当前对话的海马体记忆',
      'status.connecting': '正在读取状态…',
      'status.connectingDetail': '正在连接海马体记忆引擎',
      'status.off': '未开启',
      'status.offDetail': '当前对话使用 DSH 原始上下文',
      'status.offSavedDetail': '当前对话使用原始上下文；上次摘要仍保留',
      'status.running': '后台整理中',
      'status.runningDetail': '正在整理较早对话，主对话不等待',
      'status.scheduled': '已安排',
      'status.scheduledDetail': '后台即将开始整理，不会阻塞回复',
      'status.ready': '摘要生效中',
      'status.readyDetail': '较早的 {covered} 条已整理，最近 {tail} 条保留原文',
      'status.readyTailDetail': '记忆账本就绪（{n} 节点），主前缀保持完整零改写',
      'status.waiting': '等待首份摘要',
      'status.waitingDetail': '主对话先用原始上下文，摘要完成后自动生效',
      'status.postCompact': '待本轮预热',
      'status.postCompactDetail': '上一轮压缩前保留 {n} 节点；尾注 {tail} 次，压缩前注入 {cmp} 次',
      'flow.forkMeta': 'fork {ok} · 降级 {fb}',
      'flow.ledgerLabel': '记忆账本',
      'flow.staleSnapshot': '上轮已存',
      'flow.staleDetail': '{n} 节点 · 待本轮刷新',
      'flow.tailMainValue': '前缀零改写',
      'flow.tailMainDetail': '尾注 {tail} · 压缩前 {cmp}',
      'flow.tailHistoryDetail': '压缩压力 {pct}%',
      'kpi.staleNodes': '上轮压缩前',
      'tab.map': '依赖图',
      'tab.overview': '概览',
      'tab.project': '项目',
      'zoom.fit': '适应',
      'zoom.hint': 'Ctrl+滚轮缩放 · 拖动平移',
      'memory.showDetail': '详情',
      'memory.hideDetail': '收起',
      'memory.staleBanner': '上轮压缩前快照 · 仅供参考',
      'status.error': '更新遇阻',
      'status.errorDetail': '已有内容仍可使用；展开查看错误',
      'error.command': '操作未完成',
      'error.unknownCommand': '当前对话未提供所需命令',
      'error.snapshotFetch': '无法读取实时状态',
      'error.snapshotHttp': '状态接口返回错误（{status}）',
      'error.stale': '实时刷新失败，当前显示上次数据：{message}',
      'toast.enabled': '已开启：后台开始整理较早对话，主对话不等待。',
      'toast.disabled': '已关闭当前对话的增量压缩，主对话恢复原始上下文。',
      'toast.refresh': '已安排一次增量整理，不阻塞主对话。',
      'flow.history': '原始对话',
      'flow.messageCount': '{n} 条消息',
      'flow.tailKept': '最近 {n} 条保留原文',
      'flow.noSummaryYet': '尚未使用摘要',
      'flow.background': '后台整理',
      'flow.running': '整理中',
      'flow.scheduled': '等待开始',
      'flow.idle': '空闲',
      'flow.stopped': '已关闭',
      'flow.rewrites': '主对话累计改写 {n} 次',
      'flow.turnedOff': '不运行',
      'flow.snapshot': '压缩快照',
      'flow.ready': '已就绪',
      'flow.building': '未就绪',
      'flow.waiting': '等待后台完成',
      'flow.charCount': '{n} 字符',
      'flow.main': '主对话',
      'flow.used': '使用摘要',
      'flow.original': '使用原文',
      'flow.usedDetail': '已回写 {n} 次',
      'flow.originalDetail': '尚未替换历史消息',
      'kpi.coverage': '摘要覆盖',
      'kpi.coverageDetail': '{covered}/{goal} 条可整理消息',
      'kpi.noEligible': '对话还短，暂无需压缩',
      'kpi.summary': '摘要体积',
      'kpi.rewrites': '主对话已回写 {n} 次',
      'kpi.nodes': '依赖节点',
      'kpi.memoryPending': '等待任务图',
      'kpi.project': '项目区索引',
      'kpi.projectDetail': '已综合 {included} 个会话',
      'kpi.projectPending': '等待后台梳理',
      'unit.chars': '字符',
      'unit.nodes': '个',
      'unit.messages': '条',
      'memory.title': '任务依赖图',
      'memory.count': '{n} 个节点',
      'memory.goal': '主线目标',
      'memory.legendSpine': '主干',
      'memory.legendSupport': '支撑',
      'memory.legendBranch': '分支',
      'memory.empty': '首份摘要完成后，这里会出现任务依赖图。',
      'memory.emptyDisabled': '任务记忆已在配置中关闭。',
      'memory.emptyError': '任务图尚未生成：{error}',
      'memory.reactivateBadge': '{n} 个节点待回注',
      'memory.focusBadge': '焦点',
      'memory.depends': '依赖',
      'memory.noDepends': '无前置依赖',
      'memory.evidence': '原始证据 {list} 可按需回源',
      'memory.noEvidence': '未记录原始证据',
      'memory.rehydrate': '何时重看',
      'memory.autoReactivate': '后台已请求回注',
      'memory.focusReason': '焦点理由',
      'memory.conditions': '关键条件与因果',
      'memory.reopenWhen': '重开',
      'memory.peerSource': '跨会话',
      'kpi.pressure': '压缩压力',
      'kpi.pressureDetail': '尾注 {tail} · 压缩前 {cmp} · 原生 {nat}',
      'kpi.pressureIdle': '低水位，静默保缓存',
      'kpi.modeBadge': '{bg} · {inj}',
      'kpi.cacheForkMeta': 'fork {ok} · 降级 {fb} · 回源 {rc}',
      'kpi.foldedMeta': '折 {folded} · 留 {kept} · ROI跳 {roi}',
      'tier.spine': '主干',
      'tier.folded': '折叠',
      'tier.parked': '旁支',
      'kind.goal': '目标',
      'kind.constraint': '约束',
      'kind.research': '调研',
      'kind.prerequisite': '前置条件',
      'kind.subtask': '子任务',
      'kind.decision': '决策',
      'kind.artifact': '产物',
      'kind.verification': '验证',
      'kind.risk': '风险',
      'role.spine': '主干',
      'role.support': '支撑',
      'role.branch': '分支',
      'nodeStatus.active': '进行中',
      'nodeStatus.done': '已完成',
      'nodeStatus.pending': '待处理',
      'nodeStatus.failed': '失败',
      'nodeStatus.blocked': '阻塞',
      'nodeStatus.reopened': '重开',
      'nodeStatus.paused': '暂停',
      'project.title': '项目区背景',
      'project.disabled': '已在配置中关闭',
      'project.unavailable': '不可用',
      'project.running': '后台梳理中',
      'project.ready': '已就绪',
      'project.pending': '尚未生成',
      'project.pendingShort': '等待生成',
      'project.unavailableShort': '不可用',
      'project.offShort': '已关闭',
      'project.scope': '范围',
      'project.refreshEvery': '每 {n} 秒自动刷新',
      'project.total': '会话总数',
      'project.synthesized': '可用档案',
      'project.included': '纳入索引',
      'project.cached': '缓存档案',
      'project.none': '尚未生成项目区索引',
      'project.preview': '索引节选',
      'project.previewTruncated': '完整索引共 {n} 字符，这里只显示节选',
      'project.error': '上次错误：{error}',
      'project.updated': '更新于 {time}',
      'project.emptyDetail': '等待后台梳理项目区会话',
      'project.dossierFailures': '有 {n} 个会话档案生成失败',
      'project.waitingRefresh': '已安排定时刷新',
      'time.justNow': '刚刚更新',
      'time.secondsAgo': '{n} 秒前更新',
      'time.minutesAgo': '{n} 分钟前更新',
      'time.hoursAgo': '{n} 小时前更新',
      'time.daysAgo': '{n} 天前更新',
      'time.never': '尚未更新',
    }

    const EN = {
      'brand.title': 'Hippocampus',
      'brand.subtitle': 'Cache-friendly memory · tail handoff · causal recall',
      'action.expand': 'Details',
      'action.collapse': 'Hide',
      'action.refreshNow': 'Refresh now',
      'action.refreshing': 'Refreshing…',
      'action.toggleLabel': 'Enable Hippocampus memory for this conversation',
      'status.connecting': 'Reading status…',
      'status.connectingDetail': 'Connecting to the Hippocampus memory engine',
      'status.off': 'Off',
      'status.offDetail': 'This conversation uses the original DSH context',
      'status.offSavedDetail': 'Original context is active; the last summary is kept',
      'status.running': 'Summarizing',
      'status.runningDetail': 'Earlier turns are being organized in the background',
      'status.scheduled': 'Scheduled',
      'status.scheduledDetail': 'Background work will start shortly without blocking replies',
      'status.ready': 'Summary active',
      'status.readyDetail': '{covered} earlier messages summarized; latest {tail} kept verbatim',
      'status.readyTailDetail': 'Memory ledger ready ({n} nodes); leading prefix untouched',
      'status.waiting': 'Waiting for first summary',
      'status.waitingDetail': 'The original context is used until the background summary is ready',
      'status.postCompact': 'Re-warming',
      'status.postCompactDetail': '{n} nodes kept from before compaction; {tail} tail, {cmp} pre-cmp injections',
      'flow.forkMeta': 'fork {ok} · fb {fb}',
      'flow.ledgerLabel': 'Memory ledger',
      'flow.staleSnapshot': 'Prev. round',
      'flow.staleDetail': '{n} nodes · refreshes next pass',
      'flow.tailMainValue': 'Prefix intact',
      'flow.tailMainDetail': 'tail {tail} · pre-cmp {cmp}',
      'flow.tailHistoryDetail': 'Pressure {pct}%',
      'kpi.staleNodes': 'Pre-compaction',
      'tab.map': 'Map',
      'tab.overview': 'Overview',
      'tab.project': 'Project',
      'zoom.fit': 'Fit',
      'zoom.hint': 'Ctrl+wheel zoom · drag pan',
      'memory.showDetail': 'Details',
      'memory.hideDetail': 'Hide',
      'memory.staleBanner': 'Pre-compaction snapshot · read-only',
      'status.error': 'Update needs attention',
      'status.errorDetail': 'Existing content can still be used; expand for details',
      'error.command': 'Action did not complete',
      'error.unknownCommand': 'The required command is not available in this conversation',
      'error.snapshotFetch': 'Could not read live status',
      'error.snapshotHttp': 'Status endpoint returned an error ({status})',
      'error.stale': 'Live refresh failed; showing the last snapshot: {message}',
      'toast.enabled': 'Enabled: earlier turns will be summarized in the background.',
      'toast.disabled': 'Disabled: this conversation is back to the original context.',
      'toast.refresh': 'A background refresh is scheduled and will not block the conversation.',
      'flow.history': 'Original conversation',
      'flow.messageCount': '{n} messages',
      'flow.tailKept': 'latest {n} kept verbatim',
      'flow.noSummaryYet': 'No summary applied yet',
      'flow.background': 'Background pass',
      'flow.running': 'Running',
      'flow.scheduled': 'Starting soon',
      'flow.idle': 'Idle',
      'flow.stopped': 'Off',
      'flow.rewrites': 'main requests rewritten {n} times',
      'flow.turnedOff': 'Not running',
      'flow.snapshot': 'Compressed snapshot',
      'flow.ready': 'Ready',
      'flow.building': 'Not ready',
      'flow.waiting': 'Waiting for the background pass',
      'flow.charCount': '{n} chars',
      'flow.main': 'Main conversation',
      'flow.used': 'Using summary',
      'flow.original': 'Using original',
      'flow.usedDetail': 'rewritten {n} times',
      'flow.originalDetail': 'History not replaced yet',
      'kpi.coverage': 'Summary coverage',
      'kpi.coverageDetail': '{covered}/{goal} summarizable messages',
      'kpi.noEligible': 'Conversation is still short; nothing to compress yet',
      'kpi.summary': 'Summary size',
      'kpi.rewrites': 'Main requests rewritten {n} times',
      'kpi.nodes': 'Dependency nodes',
      'kpi.memoryPending': 'Waiting for the task map',
      'kpi.project': 'Project index',
      'kpi.projectDetail': '{included} conversations synthesized',
      'kpi.projectPending': 'Waiting for the background survey',
      'unit.chars': 'chars',
      'unit.nodes': 'nodes',
      'unit.messages': 'msgs',
      'memory.title': 'Task dependency map',
      'memory.count': '{n} nodes',
      'memory.goal': 'Main goal',
      'memory.legendSpine': 'Spine',
      'memory.legendSupport': 'Support',
      'memory.legendBranch': 'Branch',
      'memory.empty': 'The dependency map appears after the first summarized background pass.',
      'memory.emptyDisabled': 'Task memory is disabled in the plugin configuration.',
      'memory.emptyError': 'The task map is not ready yet: {error}',
      'memory.reactivateBadge': '{n} nodes requested for rehydration',
      'memory.focusBadge': 'Focus',
      'memory.depends': 'Depends on',
      'memory.noDepends': 'No prerequisites',
      'memory.evidence': 'Original evidence {list} can be rehydrated on demand',
      'memory.noEvidence': 'No original evidence recorded',
      'memory.rehydrate': 'Revisit when',
      'memory.autoReactivate': 'Background requested rehydration',
      'memory.focusReason': 'Focus reason',
      'memory.conditions': 'Conditions & causality',
      'memory.reopenWhen': 'reopen',
      'memory.peerSource': 'peer',
      'kpi.pressure': 'Pressure',
      'kpi.pressureDetail': 'tail {tail} · pre-cmp {cmp} · native {nat}',
      'kpi.pressureIdle': 'Low pressure; cache kept warm',
      'kpi.modeBadge': '{bg} · {inj}',
      'kpi.cacheForkMeta': 'fork {ok} · fb {fb} · recall {rc}',
      'kpi.foldedMeta': 'fold {folded} · keep {kept} · ROI {roi}',
      'tier.spine': 'Spine',
      'tier.folded': 'Folded',
      'tier.parked': 'Parked',
      'kind.goal': 'Goal',
      'kind.constraint': 'Constraint',
      'kind.research': 'Research',
      'kind.prerequisite': 'Prerequisite',
      'kind.subtask': 'Subtask',
      'kind.decision': 'Decision',
      'kind.artifact': 'Artifact',
      'kind.verification': 'Verification',
      'kind.risk': 'Risk',
      'role.spine': 'Spine',
      'role.support': 'Support',
      'role.branch': 'Branch',
      'nodeStatus.active': 'Active',
      'nodeStatus.done': 'Done',
      'nodeStatus.pending': 'Pending',
      'nodeStatus.failed': 'Failed',
      'nodeStatus.blocked': 'Blocked',
      'nodeStatus.reopened': 'Reopened',
      'nodeStatus.paused': 'Paused',
      'project.title': 'Project background',
      'project.disabled': 'Disabled in configuration',
      'project.unavailable': 'Unavailable',
      'project.running': 'Surveying in background',
      'project.ready': 'Ready',
      'project.pending': 'Not generated yet',
      'project.pendingShort': 'Pending',
      'project.unavailableShort': 'Unavailable',
      'project.offShort': 'Off',
      'project.scope': 'Scope',
      'project.refreshEvery': 'Auto-refresh every {n}s',
      'project.total': 'Conversations',
      'project.synthesized': 'Dossiers ready',
      'project.included': 'Included in index',
      'project.cached': 'Cached dossiers',
      'project.none': 'No project index has been generated yet',
      'project.preview': 'Index excerpt',
      'project.previewTruncated': 'The full index has {n} chars; only an excerpt is shown here',
      'project.error': 'Last error: {error}',
      'project.updated': 'Updated {time}',
      'project.emptyDetail': 'Waiting for the background project survey',
      'project.dossierFailures': '{n} conversation dossiers failed',
      'project.waitingRefresh': 'A timed refresh is scheduled',
      'time.justNow': 'updated just now',
      'time.secondsAgo': 'updated {n}s ago',
      'time.minutesAgo': 'updated {n}m ago',
      'time.hoursAgo': 'updated {n}h ago',
      'time.daysAgo': 'updated {n}d ago',
      'time.never': 'not updated yet',
    }

    const ICONS = {
      layers: ['M12 3 3 7.5l9 4.5 9-4.5L12 3Z', 'M3 12l9 4.5 9-4.5', 'M3 16.5 12 21l9-4.5'],
      doc: ['M6.5 3h7l4 4v14h-11z', 'M13.5 3v4h4', 'M9 12h6', 'M9 16h6'],
      graph: ['M5 4h5v5H5z', 'M14 15h5v5h-5z', 'M7.5 9v4a3 3 0 0 0 3 3H14', 'M14.5 7h2.5a2 2 0 0 1 2 2v3'],
      folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M3 10h18'],
      refresh: ['M20 7v5h-5', 'M4 17v-5h5', 'M6.2 8.2A7 7 0 0 1 17.8 7L20 12', 'M4 12l2.2 5A7 7 0 0 0 17.8 16'],
      chevronDown: ['m6 9 6 6 6-6'],
      chevronUp: ['m6 15 6-6 6 6'],
      bolt: ['M13 2 5 13h6l-1 9 8-11h-6z'],
      chat: ['M4 5h16v11H9l-5 4z', 'M8 9h8', 'M8 12h5'],
      alert: ['M12 3 2.5 20h19z', 'M12 9v5', 'M12 17v.01'],
      history: ['M4 12a8 8 0 1 0 2.4-5.7L4 9', 'M4 4v5h5', 'M12 8v4l3 2'],
      star: ['m12 3 2.2 5.6L20 9l-4.3 3.6 1.4 5.9L12 15.4 6.9 18.5l1.4-5.9L4 9l5.8-.4z'],
      check: ['m5 12.5 4.2 4.2L19 7'],
    }

    const CSS = `
.ctxp-shell{
  --ctxp-accent:var(--dsw-alias-brand-primary);
  --ctxp-spine:var(--dsw-alias-brand-primary);
  --ctxp-support:var(--dsw-alias-state-warn-primary);
  --ctxp-branch:var(--dsw-alias-label-tertiary);
  margin-top:0;
  color:var(--dsw-alias-label-primary);
  font-family:var(--dsw-font-family,system-ui,sans-serif);
  box-sizing:border-box;
}
.ctxp-shell *,.ctxp-shell *::before,.ctxp-shell *::after{box-sizing:border-box}
.ctxp-floating{
  --ctxp-accent:var(--dsw-alias-brand-primary);
  --ctxp-spine:var(--dsw-alias-brand-primary);
  --ctxp-support:var(--dsw-alias-state-warn-primary);
  --ctxp-branch:var(--dsw-alias-label-tertiary);
  position:fixed;inset:0;z-index:1200;display:grid;place-items:center;
  padding:24px 16px;
  background:color-mix(in srgb,var(--dsw-alias-bg-mask-3) 26%,transparent);
  color:var(--dsw-alias-label-primary);
  font-family:var(--dsw-font-family,system-ui,sans-serif);
  box-sizing:border-box;
}
.ctxp-shell.is-behind *{animation-play-state:paused!important}
.ctxp-floating *,.ctxp-floating *::before,.ctxp-floating *::after{box-sizing:border-box}
.ctxp-bar{
  display:flex;align-items:center;gap:6px;min-width:0;height:24px;
  padding:0;border:0;border-radius:0;background:transparent;box-shadow:none;
}
.ctxp-mark{
  width:18px;height:18px;flex:0 0 auto;display:grid;place-items:center;border-radius:0;
  color:var(--dsw-alias-label-tertiary);background:transparent;
}
.ctxp-bar.is-on .ctxp-mark{
  color:var(--ctxp-accent);
  background:transparent;
}
.ctxp-mark-line{transform-box:fill-box;transform-origin:center}
.ctxp-mark-art.is-running .ctxp-mark-line{animation:ctxp-breathe 1.35s ease-in-out infinite}
.ctxp-mark-art.is-running .ctxp-mark-line.l2{animation-delay:.14s}
.ctxp-mark-art.is-running .ctxp-mark-line.l3{animation-delay:.28s}
.ctxp-mark-art .ctxp-mark-spark{transform-origin:24px 5px}
.ctxp-main{flex:1 1 auto;min-width:0;display:flex;align-items:center;overflow:hidden}
.ctxp-title-row{display:flex;align-items:center;gap:5px;flex-wrap:nowrap;min-width:0;overflow:hidden}
.ctxp-title{font-size:12px;line-height:18px;font-weight:600;letter-spacing:0;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ctxp-badge{
  --ctxp-tone:var(--dsw-alias-label-tertiary);
  display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;
  padding:0;border:0;border-radius:0;background:transparent;font-size:11px;line-height:16px;font-weight:400;
  color:var(--ctxp-tone);
  white-space:nowrap;
}
.ctxp-badge--ready{--ctxp-tone:var(--dsw-alias-state-success-primary)}
.ctxp-badge--working{--ctxp-tone:var(--dsw-alias-state-business-primary)}
.ctxp-badge--scheduled{--ctxp-tone:var(--dsw-alias-state-warn-primary)}
.ctxp-badge--waiting{--ctxp-tone:var(--dsw-alias-brand-primary)}
.ctxp-badge--error{--ctxp-tone:var(--dsw-alias-state-error-primary)}
.ctxp-badge--off{--ctxp-tone:var(--dsw-alias-state-idle-primary)}
.ctxp-badge-dot{width:4px;height:4px;border-radius:50%;background:currentColor;flex:0 0 auto}
.ctxp-badge--working .ctxp-badge-dot,.ctxp-badge--waiting .ctxp-badge-dot{animation:ctxp-pulse 1.4s ease-in-out infinite}
.ctxp-ratio{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.ctxp-ring{flex:0 0 auto;display:block;color:var(--dsw-alias-brand-primary)}
.ctxp-ring-fill{transition:stroke-dashoffset .45s cubic-bezier(.2,.75,.25,1)}
.ctxp-ring--muted{opacity:.48}
.ctxp-switch{
  box-sizing:border-box;position:relative;flex:0 0 auto;width:28px;height:16px;padding:1px;border:0;
  border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);cursor:pointer;
  transition:background .15s ease;
}
.ctxp-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
.ctxp-switch:disabled{cursor:default;opacity:.5}
.ctxp-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.ctxp-thumb{
  display:block;width:14px;height:14px;border-radius:50%;corner-shape:round;
  background:var(--dsw-alias-label-primary-foreground);
}
.ctxp-switch[aria-checked="false"] .ctxp-thumb{background:var(--dsw-alias-switch-thumb)}
.ctxp-switch[aria-checked="true"] .ctxp-thumb{transform:translateX(12px)}
.ctxp-expand{
  display:inline-flex;align-items:center;justify-content:center;gap:0;flex:0 0 auto;height:20px;width:20px;padding:0;
  border:0;border-radius:6px;background:transparent;
  color:var(--dsw-alias-label-tertiary);font:inherit;cursor:pointer;white-space:nowrap;
  transition:background .15s ease,color .15s ease;
}
.ctxp-expand span{display:none}
.ctxp-expand:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.ctxp-expand:focus-visible,.ctxp-action:focus-visible,.ctxp-node:focus-visible,.ctxp-ref:focus-visible{
  outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;
}
.ctxp-spinner,.ctxp-spin{
  width:14px;height:14px;border-radius:50%;flex:0 0 auto;
  border:1.8px solid color-mix(in srgb,currentColor 22%,transparent);border-top-color:currentColor;
  animation:ctxp-spin .8s linear infinite;
}
.ctxp-alert{
  display:flex;align-items:flex-start;gap:7px;margin-top:6px;padding:6px 9px;border-radius:9px;
  font-size:11px;line-height:16px;border:1px solid transparent;
}
.ctxp-alert--error{
  color:var(--dsw-alias-state-error-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 22%,transparent);
}
.ctxp-alert--success{
  color:var(--dsw-alias-state-success-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent);
  border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 22%,transparent);
}
.ctxp-alert--warn{
  color:var(--dsw-alias-state-warn-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent);
  border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 22%,transparent);
}
.ctxp-alert .ctxp-icon{flex:0 0 auto;margin-top:1px}
.ctxp-panel{
  margin-top:8px;padding:15px 15px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;
  background:var(--dsw-alias-bg-layer-1);
  box-shadow:0 12px 32px -22px color-mix(in srgb,var(--dsw-alias-bg-mask-3) 55%,transparent),0 1px 2px color-mix(in srgb,var(--dsw-alias-bg-mask-3) 24%,transparent);
  max-height:min(68vh,580px);overflow-y:auto;overscroll-behavior:contain;
  animation:ctxp-enter .18s ease-out;
  scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l1) transparent;
}
.ctxp-floating .ctxp-panel{
  margin-top:0;width:min(820px,100%);height:min(620px,calc(100vh - 44px));max-height:calc(100vh - 44px);
  display:flex;flex-direction:column;overflow:hidden;
  padding:14px 16px 14px;border-radius:16px;
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 92%,transparent);
  border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 55%,transparent);
  box-shadow:0 24px 64px -24px color-mix(in srgb,var(--dsw-alias-bg-mask-3) 72%,transparent);
  backdrop-filter:blur(14px) saturate(125%);
  -webkit-backdrop-filter:blur(14px) saturate(125%);
  animation:none;
}
.ctxp-overview{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:12px}
.ctxp-overview .ctxp-flow{margin-top:0}
.ctxp-overview .ctxp-kpis{margin-top:0}
.ctxp-overview .ctxp-stage{padding:16px 14px;min-height:84px}
.ctxp-overview .ctxp-stage-icon{width:32px;height:32px;border-radius:9px}
.ctxp-overview .ctxp-stage-value{font-size:13px;line-height:19px}
.ctxp-overview .ctxp-kpi{padding:16px 15px 14px;min-height:112px}
.ctxp-overview .ctxp-kpi-value{font-size:24px;line-height:30px;min-height:30px;margin-top:6px}
.ctxp-overview .ctxp-kpi-value.is-text{font-size:16px;line-height:30px}
.ctxp-overview .ctxp-detail{margin-top:0;flex:1 1 auto;display:flex;flex-direction:column;justify-content:center;padding:14px 16px}
.ctxp-overview .ctxp-detail-summary{font-size:13px;line-height:21px}
.ctxp-overview .ctxp-detail-row{font-size:12px;line-height:20px}
.ctxp-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:0 0 auto}
.ctxp-panel-left{display:flex;align-items:center;gap:14px;min-width:0}
.ctxp-panel-title-row{display:flex;align-items:baseline;gap:6px;min-width:0;flex:0 0 auto}
.ctxp-panel-title{margin:0;font-size:16px;line-height:22px;font-weight:600;letter-spacing:-.01em;white-space:nowrap}
.ctxp-panel-ver{font-size:11px;line-height:16px;font-weight:400;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ctxp-tabs{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 85%,transparent)}
.ctxp-tab{
  height:24px;padding:0 10px;border:0;border-radius:7px;background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:24px;font-weight:500;
  cursor:pointer;white-space:nowrap;transition:background .15s ease,color .15s ease;
}
.ctxp-tab:hover{color:var(--dsw-alias-label-primary)}
.ctxp-tab.is-active{background:var(--dsw-alias-card-fill);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-bg-mask-3) 18%,transparent)}
.ctxp-tab-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden;margin-top:12px}
.ctxp-zoom-bar{display:inline-flex;align-items:center;gap:2px}
.ctxp-zoom-btn{
  height:22px;min-width:22px;padding:0 5px;border:0;border-radius:6px;background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:22px;font-weight:500;
  cursor:pointer;font-variant-numeric:tabular-nums;
}
.ctxp-zoom-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.ctxp-panel-loading{
  display:flex;align-items:center;gap:8px;margin-top:14px;padding:11px 13px;border-radius:10px;
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 64%,transparent);
  color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;
}
.ctxp-panel-loading.is-error{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}
.ctxp-panel-loading .ctxp-icon{flex:0 0 auto}
.ctxp-panel-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.ctxp-action{
  display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:8px;
  border:0;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 76%,transparent);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;transition:background .15s ease;
}
.ctxp-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.ctxp-action:disabled{opacity:.45;cursor:default}
.ctxp-close{
  width:28px;height:28px;padding:0;justify-content:center;border-radius:8px;
  border:0;background:transparent;color:var(--dsw-alias-label-secondary);
  display:inline-flex;align-items:center;cursor:pointer;
}
.ctxp-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.ctxp-close:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.ctxp-icon{display:block;flex:0 0 auto}
.ctxp-flow{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:14px}
.ctxp-stage{
  position:relative;min-width:0;display:flex;align-items:center;gap:8px;padding:10px 11px;border-radius:10px;
  border:0;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 70%,transparent);transition:background .15s ease;
}
.ctxp-stage.is-on{
  background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,var(--dsw-alias-bg-layer-2));
}
.ctxp-stage:not(:last-child)::after{
  content:"";position:absolute;right:-6px;top:50%;width:4px;height:4px;margin-top:-2px;
  border-top:1.25px solid var(--dsw-alias-border-l2);border-right:1.25px solid var(--dsw-alias-border-l2);
  transform:rotate(45deg);pointer-events:none;z-index:2;
}
.ctxp-stage.is-on:not(:last-child)::after{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,var(--dsw-alias-border-l2))}
.ctxp-stage-icon{
  width:26px;height:26px;flex:0 0 auto;border-radius:8px;display:grid;place-items:center;
  color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 80%,transparent);
  border:0;
}
.ctxp-stage.is-on .ctxp-stage-icon{
  color:var(--dsw-alias-brand-primary);
  background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);
}
.ctxp-stage-copy{min-width:0;flex:1 1 auto}
.ctxp-stage-label{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-stage-value{font-size:12px;line-height:17px;font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;font-variant-numeric:tabular-nums}
.ctxp-stage-detail{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:8px}
.ctxp-kpi{
  min-width:0;display:flex;flex-direction:column;padding:11px 12px 10px;border-radius:10px;
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 70%,transparent);
  border:0;
}
.ctxp-kpi-label{display:flex;align-items:center;gap:5px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ctxp-kpi-value{margin-top:4px;font-size:20px;line-height:24px;min-height:24px;font-weight:600;letter-spacing:-.02em;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-kpi-value.is-text{font-size:13px;line-height:24px;letter-spacing:0}
.ctxp-kpi-unit{font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary);margin-left:3px;letter-spacing:0}
.ctxp-kpi-detail{margin-top:auto;padding-top:8px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-mini-track{height:3px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-border-l2) 55%,transparent);overflow:hidden;margin-top:6px}
.ctxp-mini-fill{height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transition:width .35s ease}
.ctxp-section{
  margin-top:0;padding:12px 13px;border-radius:12px;border:0;
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 70%,transparent);min-width:0;
  display:flex;flex-direction:column;
}
.ctxp-section.is-fill{flex:1 1 auto;min-height:0;overflow:hidden}
.ctxp-section-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;flex:0 0 auto}
.ctxp-section-title{display:flex;align-items:center;gap:6px;font-size:13px;line-height:18px;font-weight:600}
.ctxp-section-side{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.ctxp-legend{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.ctxp-legend-line{display:inline-block;width:10px;height:2px;border-radius:2px;background:currentColor}
.ctxp-legend-line.spine{color:var(--ctxp-spine)}
.ctxp-legend-line.support{color:var(--ctxp-support)}
.ctxp-legend-line.branch{color:var(--ctxp-branch)}
.ctxp-goal{
  display:flex;align-items:baseline;gap:8px;margin-top:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);
  min-width:0;
}
.ctxp-goal-label{flex:0 0 auto;font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ctxp-goal-text{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.ctxp-graph-wrap{position:relative;flex:1 1 auto;min-height:300px;display:flex;flex-direction:column;margin-top:8px}
.ctxp-graph-scroll{
  flex:1 1 auto;min-height:0;overflow:hidden;position:relative;border-radius:10px;border:0;
  background:color-mix(in srgb,var(--dsw-alias-bg-base) 56%,transparent);
  cursor:grab;user-select:none;touch-action:none;
}
.ctxp-graph-scroll.is-panning{cursor:grabbing}
.ctxp-graph{position:absolute;left:50%;top:50%;transform-origin:center center;margin:0}
.ctxp-detail-bar{
  flex:0 0 auto;margin-top:8px;padding:7px 10px;border-radius:9px;
  display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;
  background:color-mix(in srgb,var(--dsw-alias-card-fill) 88%,transparent);
}
.ctxp-detail-bar-left{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;font-size:12px;line-height:18px}
.ctxp-detail-bar-title{font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px}
.ctxp-detail-bar-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-detail-overlay{
  position:absolute;left:10px;right:10px;bottom:10px;z-index:10;
  max-height:48%;overflow-y:auto;padding:11px 12px;border-radius:10px;
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 96%,transparent);
  border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 60%,transparent);
  box-shadow:0 12px 32px -16px color-mix(in srgb,var(--dsw-alias-bg-mask-3) 65%,transparent);
  backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
}
.ctxp-edges{position:absolute;inset:0;pointer-events:none;overflow:visible}
.ctxp-edge{fill:none;stroke:var(--dsw-alias-border-l2);stroke-width:1.25;opacity:.62;transition:opacity .15s ease,stroke .15s ease}
.ctxp-edge.is-focus{stroke:var(--dsw-alias-brand-primary);stroke-width:1.6;opacity:.92}
.ctxp-edge-dot{fill:var(--dsw-alias-border-l2)}
.ctxp-edge-dot.is-focus{fill:var(--dsw-alias-brand-primary)}
.ctxp-node{
  position:absolute;z-index:1;display:flex;flex-direction:column;justify-content:center;gap:3px;overflow:hidden;
  padding:6px 8px 6px 10px;border:0;border-left:2.5px solid var(--ctxp-branch);
  border-radius:8px;background:var(--dsw-alias-card-fill);color:var(--dsw-alias-label-primary);
  font:inherit;text-align:left;cursor:pointer;
  transition:background .15s ease,box-shadow .15s ease,transform .15s ease;
}
.ctxp-node:hover{background:var(--dsw-alias-card-fill-hover);transform:translateY(-1px);z-index:2}
.ctxp-node.role-spine{border-left-color:var(--ctxp-spine)}
.ctxp-node.role-support{border-left-color:var(--ctxp-support)}
.ctxp-node.role-branch{border-left-color:var(--ctxp-branch)}
.ctxp-node.is-focus{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary) 32%,transparent)}
.ctxp-node.is-selected{
  z-index:3;
  box-shadow:0 0 0 1.5px var(--dsw-alias-brand-primary),0 8px 20px -14px color-mix(in srgb,var(--dsw-alias-brand-primary) 60%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-card-fill));
}
.ctxp-node-top{display:flex;align-items:center;gap:5px;min-width:0}
.ctxp-node-title{flex:1 1 auto;min-width:0;font-size:12px;line-height:16px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-node-meta{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;line-height:14px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-state-idle-primary);color:var(--dsw-alias-state-idle-primary)}
.ctxp-dot--active{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent);animation:ctxp-pulse 1.5s ease-in-out infinite}
.ctxp-dot--done{background:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ctxp-dot--failed,.ctxp-dot--reopened{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ctxp-dot--blocked{background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.ctxp-dot--pending,.ctxp-dot--paused{background:var(--dsw-alias-state-idle-primary);color:var(--dsw-alias-state-idle-primary);opacity:.72}
.ctxp-focus-tag{
  flex:0 0 auto;display:inline-flex;align-items:center;gap:3px;padding:0 5px;border-radius:4px;
  font-size:11px;line-height:14px;font-weight:500;color:var(--dsw-alias-brand-primary);
  background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);
}
.ctxp-empty{
  display:flex;align-items:center;gap:12px;margin-top:9px;padding:12px;border-radius:10px;
  border:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;
  background:color-mix(in srgb,var(--dsw-alias-bg-base) 44%,transparent);
}
.ctxp-empty-art{width:50px;height:36px;flex:0 0 auto;opacity:.75}
.ctxp-empty-title{font-weight:500;color:var(--dsw-alias-label-primary)}
.ctxp-empty-detail{margin-top:2px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.ctxp-empty .ctxp-alert{margin-top:5px;padding:5px 7px}
.ctxp-detail{
  margin-top:8px;padding:10px 12px;border-radius:10px;border:0;
  background:color-mix(in srgb,var(--dsw-alias-card-fill) 88%,transparent);
}
.ctxp-detail-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ctxp-detail-title{font-size:12px;line-height:18px;font-weight:600;margin-right:2px}
.ctxp-chip{
  display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;
  font-size:11px;line-height:16px;font-weight:400;color:var(--dsw-alias-label-secondary);
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 90%,transparent);border:0;white-space:nowrap;
}
.ctxp-chip--spine{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 9%,transparent)}
.ctxp-chip--support{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,transparent)}
.ctxp-chip--auto{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent)}
.ctxp-detail-summary{margin:6px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}
.ctxp-detail-row{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap;margin-top:6px;font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary)}
.ctxp-detail-label{flex:0 0 auto;font-weight:500;color:var(--dsw-alias-label-secondary)}
.ctxp-ref{
  display:inline-flex;align-items:center;max-width:170px;padding:0 6px;border:0;
  border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 90%,transparent);color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
button.ctxp-ref:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.ctxp-project-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ctxp-project-status{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ctxp-project-scope{display:flex;align-items:center;gap:6px;margin-top:6px;min-width:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.ctxp-project-path{font-family:var(--ds-font-family-code,Consolas,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ctxp-progress{height:3px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-border-l2) 55%,transparent);overflow:hidden;margin-top:8px}
.ctxp-progress-fill{height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transition:width .35s ease}
.ctxp-progress.is-indeterminate .ctxp-progress-fill{width:36%;animation:ctxp-slide 1.35s ease-in-out infinite}
.ctxp-project-stats{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:8px}
.ctxp-stat{
  display:inline-flex;align-items:baseline;gap:5px;padding:4px 8px;border-radius:8px;
  background:color-mix(in srgb,var(--dsw-alias-card-fill) 88%,transparent);border:0;
}
.ctxp-stat-value{font-size:12px;line-height:16px;font-weight:600;font-variant-numeric:tabular-nums}
.ctxp-stat-label{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ctxp-preview-label{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary)}
.ctxp-preview{
  margin:4px 0 0;padding:8px 10px;border-radius:8px;border:0;
  background:color-mix(in srgb,var(--dsw-alias-bg-base) 44%,transparent);
  font-size:11px;line-height:17px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;
  display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;line-clamp:4;overflow:hidden;
}
.ctxp-project-meta{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-top:8px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary)}
.ctxp-server-note{display:flex;align-items:center;gap:5px}
.ctxp-error-line{display:flex;align-items:flex-start;gap:6px;margin-top:8px;font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary);word-break:break-word}
@keyframes ctxp-spin{to{transform:rotate(360deg)}}
@keyframes ctxp-enter{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@keyframes ctxp-backdrop-in{from{opacity:0}to{opacity:1}}
@keyframes ctxp-glass-in{from{opacity:0;transform:scale(.985)}to{opacity:1;transform:none}}
@keyframes ctxp-breathe{0%,100%{transform:scaleX(1);opacity:1}50%{transform:scaleX(.7);opacity:.5}}
@keyframes ctxp-twinkle{0%,100%{opacity:.35;transform:rotate(0deg) scale(.86)}50%{opacity:1;transform:rotate(18deg) scale(1.08)}}
@keyframes ctxp-pulse{0%,100%{opacity:1}50%{opacity:.36}}
@keyframes ctxp-slide{0%{transform:translateX(-115%)}100%{transform:translateX(300%)}}
@media (max-width:760px){
  .ctxp-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .ctxp-ratio{display:none}
  .ctxp-panel{padding:13px 11px 12px;max-height:68vh}
  .ctxp-expand span{display:none}
}
@media (max-width:520px){
  .ctxp-bar{gap:4px}
  .ctxp-mark{width:16px;height:16px}
  .ctxp-title{font-size:12px}
  .ctxp-badge{font-size:11px}
}
@media (prefers-reduced-motion:reduce){
  .ctxp-shell *,.ctxp-floating,.ctxp-floating *{animation:none!important;transition:none!important;scroll-behavior:auto!important}
}
@media (prefers-reduced-transparency:reduce){
  .ctxp-floating{background:transparent}
  .ctxp-floating .ctxp-panel{background:var(--dsw-alias-bg-layer-1);backdrop-filter:none;-webkit-backdrop-filter:none}
}
`

    function formatCompact(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      if (Math.abs(n) < 1000) return String(Math.trunc(n))
      if (Math.abs(n) < 1000000) {
        const k = n / 1000
        return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
      }
      return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`
    }

    function coverageOf(snapshot) {
      if (!snapshot) return { covered: 0, goal: 0, ratio: 0, percent: 0, tail: 0, hasGoal: false }
      const covered = snapshot.snapshotReady ? Math.max(0, Number(snapshot.coveredMessages) || 0) : 0
      const goal = Math.max(Number(snapshot.eligibleMessages) || 0, covered)
      const ratio = goal > 0 ? Math.min(1, Math.max(0, covered / goal)) : 0
      const conversation = Math.max(0, Number(snapshot.conversationMessages) || 0)
      return {
        covered,
        goal,
        ratio,
        percent: Math.round(ratio * 100),
        tail: Math.max(0, conversation - covered),
        hasGoal: goal > 0,
      }
    }

    function timeAgo(iso, t, now = Date.now()) {
      const ms = typeof iso === 'string' ? Date.parse(iso) : NaN
      if (!Number.isFinite(ms)) return t('time.never')
      const delta = Math.max(0, now - ms)
      const seconds = Math.floor(delta / 1000)
      if (seconds < 8) return t('time.justNow')
      if (seconds < 60) return t('time.secondsAgo', { n: seconds })
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return t('time.minutesAgo', { n: minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('time.hoursAgo', { n: hours })
      return t('time.daysAgo', { n: Math.floor(hours / 24) })
    }

    function computeLayout(nodes, options = {}) {
      const nodeWidth = options.nodeWidth ?? 164
      const nodeHeight = options.nodeHeight ?? 52
      const colGap = options.colGap ?? 196
      const rowGap = options.rowGap ?? 67
      const pad = options.pad ?? 16
      const list = Array.isArray(nodes) ? nodes : []
      const byId = new Map(list.map((node, index) => [node.id, { node, index }]))
      const memo = new Map()
      const visiting = new Set()
      function levelOf(id) {
        if (memo.has(id)) return memo.get(id)
        const entry = byId.get(id)
        if (!entry || visiting.has(id)) return 0
        visiting.add(id)
        let level = 0
        for (const dep of entry.node.dependsOn || []) {
          if (!byId.has(dep) || dep === id) continue
          level = Math.max(level, levelOf(dep) + 1)
        }
        visiting.delete(id)
        level = Math.min(level, 32)
        memo.set(id, level)
        return level
      }
      const levels = new Map()
      for (const node of list) {
        const level = levelOf(node.id)
        if (!levels.has(level)) levels.set(level, [])
        levels.get(level).push(node)
      }
      const maxLevel = levels.size > 0 ? Math.max(...levels.keys()) : 0
      const positions = new Map()
      let maxRows = 1
      for (const level of [...levels.keys()].sort((a, b) => a - b)) {
        const row = levels.get(level).slice().sort((a, b) => {
          const ai = byId.get(a.id)?.index ?? 0
          const bi = byId.get(b.id)?.index ?? 0
          return ai - bi
        })
        row.forEach((node, index) => {
          positions.set(node.id, {
            x: pad + level * colGap,
            y: pad + index * rowGap,
            level,
            index,
          })
        })
        maxRows = Math.max(maxRows, row.length)
      }
      const width = pad * 2 + maxLevel * colGap + nodeWidth
      const height = pad * 2 + (maxRows - 1) * rowGap + nodeHeight
      const edges = []
      for (const node of list) {
        const source = positions.get(node.id)
        if (!source) continue
        for (const dep of node.dependsOn || []) {
          const target = positions.get(dep)
          if (!target || dep === node.id) continue
          const sx = source.x
          const sy = source.y + nodeHeight / 2
          const tx = target.x + nodeWidth
          const ty = target.y + nodeHeight / 2
          let d
          if (sx > tx) {
            const bend = Math.max(24, (sx - tx) * 0.52)
            d = `M ${sx} ${sy} C ${sx - bend} ${sy}, ${tx + bend} ${ty}, ${tx} ${ty}`
          } else if (sx === tx) {
            const lift = 22 + (source.index % 3) * 5
            d = `M ${sx} ${sy} C ${sx - 42} ${sy - lift}, ${tx - 42} ${ty + lift}, ${tx} ${ty}`
          } else {
            d = `M ${sx} ${sy} C ${sx} ${sy + 28}, ${tx} ${ty - 28}, ${tx} ${ty}`
          }
          edges.push({ from: node.id, to: dep, d, dotX: tx, dotY: ty })
        }
      }
      return { width, height, positions, edges, nodeWidth, nodeHeight, maxLevel, maxRows, pad, colGap, rowGap }
    }

    async function readSnapshot(sessionId) {
      const query = `?sessionId=${encodeURIComponent(sessionId)}`
      const origin = typeof window !== 'undefined' && window.location && typeof window.location.origin === 'string' && window.location.origin !== 'null'
        ? window.location.origin
        : ''
      const response = await fetch(`${origin}${SNAPSHOT_PATH}${query}`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      let payload = null
      try { payload = await response.json() } catch {}
      if (!response.ok) {
        const error = new Error(payload && payload.message ? payload.message : `HTTP ${response.status}`)
        error.httpStatus = response.status
        throw error
      }
      if (!payload || typeof payload !== 'object' || payload.schema !== 'ctxpack.ui.v1') {
        throw new Error('unexpected snapshot schema')
      }
      return payload
    }

    async function executeCommand(ctx, sessionId, line) {
      let commands = null
      if (ctx && typeof ctx.get === 'function') {
        try { commands = ctx.get('remote:commands') || null } catch {}
      }
      if (!commands && ctx) {
        try { commands = ctx.remote && ctx.remote.commands ? ctx.remote.commands : null } catch {}
      }
      if (!commands || typeof commands.execute !== 'function') {
        throw new Error('remote:commands service unavailable')
      }
      const result = await commands.execute(sessionId, line, [])
      if (!result || result.ok !== true) {
        const message = result && result.error && result.error.message ? result.error.message : 'command.execute failed'
        throw new Error(message)
      }
      const commandResult = result.value && result.value.result
      if (!commandResult) throw new Error('command not found')
      if (commandResult.kind === 'error') throw new Error(commandResult.text || 'command failed')
      return commandResult
    }

    function useSnapshot(sessionId, intervalMs) {
      const [view, setView] = useState({ sessionId: null, snapshot: null, error: null, loading: true, fetchedAt: 0 })
      const sequence = useRef(0)
      const load = useCallback(async () => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        const requestId = ++sequence.current
        try {
          const snapshot = await readSnapshot(sessionId)
          if (requestId !== sequence.current) return
          setView(previous => {
            // generatedAt changes on every GET. If nothing else changed, keep
            // the previous state object so an idle poll causes no React render.
            if (previous.sessionId === sessionId && previous.snapshot && !previous.error) {
              try {
                const before = JSON.stringify({ ...previous.snapshot, generatedAt: null })
                const after = JSON.stringify({ ...snapshot, generatedAt: null })
                if (before === after) return previous
              } catch {}
            }
            return { sessionId, snapshot, error: null, loading: false, fetchedAt: Date.now() }
          })
        } catch (error) {
          if (requestId !== sequence.current) return
          setView(previous => ({
            sessionId,
            snapshot: previous.sessionId === sessionId ? previous.snapshot : null,
            error: {
              message: error instanceof Error ? error.message : String(error),
              httpStatus: error && Number.isFinite(error.httpStatus) ? error.httpStatus : null,
            },
            loading: false,
            fetchedAt: previous.sessionId === sessionId ? previous.fetchedAt : 0,
          }))
        }
      }, [sessionId])
      useEffect(() => {
        sequence.current += 1
        setView({ sessionId, snapshot: null, error: null, loading: true, fetchedAt: 0 })
        void load()
        const onVisibility = () => { if (document.hidden !== true) void load() }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        return () => {
          sequence.current += 1
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [sessionId, load])
      // Interval changes only reschedule the timer. They must not reset the
      // cached snapshot: opening the panel previously replaced real content
      // with a temporary "connecting" card, then resized again when data came
      // back. That was the double jump.
      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.hidden !== true) void load()
        }, intervalMs)
        return () => clearInterval(timer)
      }, [intervalMs, load])
      const current = view.sessionId === sessionId ? view : { sessionId, snapshot: null, error: null, loading: true, fetchedAt: 0 }
      return [current, load]
    }

    function Glyph({ name, size = 15, className = '' }) {
      const paths = ICONS[name] || ICONS.layers
      return h('svg', {
        className: `ctxp-icon ${className}`.trim(),
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, paths.map((d, index) => h('path', { key: index, d })))
    }

    function BrandMark({ active, running }) {
      return h('svg', {
        viewBox: '0 0 32 32', width: 18, height: 18, fill: 'none', 'aria-hidden': true,
        className: `ctxp-mark-art${running ? ' is-running' : ''}`,
      },
      h('rect', { className: 'ctxp-mark-line l1', x: 4, y: 8.2, width: 20, height: 3, rx: 1.5, fill: 'currentColor', opacity: active ? 0.95 : 0.58 }),
      h('rect', { className: 'ctxp-mark-line l2', x: 8, y: 14.5, width: 16, height: 3, rx: 1.5, fill: 'currentColor', opacity: active ? 0.82 : 0.46 }),
      h('rect', { className: 'ctxp-mark-line l3', x: 12, y: 20.8, width: 8, height: 3, rx: 1.5, fill: 'currentColor', opacity: active ? 0.66 : 0.34 }),
      h('path', { className: 'ctxp-mark-spark', d: 'm25 3.2 1 2.9 2.9 1-2.9 1-1 2.9-1-2.9-2.9-1 2.9-1z', fill: 'currentColor', opacity: active ? 0.95 : 0.42 }))
    }

    function Ring({ ratio, active }) {
      const r = 12
      const c = 2 * Math.PI * r
      const safe = Math.max(0, Math.min(1, Number(ratio) || 0))
      return h('svg', {
        className: `ctxp-ring${active ? '' : ' ctxp-ring--muted'}`, width: 28, height: 28, viewBox: '0 0 34 34', 'aria-hidden': true,
      },
      h('circle', { cx: 17, cy: 17, r, fill: 'none', stroke: 'var(--dsw-alias-border-l2)', strokeWidth: 3 }),
      h('circle', {
        className: 'ctxp-ring-fill', cx: 17, cy: 17, r, fill: 'none', stroke: 'currentColor', strokeWidth: 3,
        strokeLinecap: 'round', strokeDasharray: `${c} ${c}`, strokeDashoffset: c * (1 - safe), transform: 'rotate(-90 17 17)',
      }))
    }

    function EmptyArt() {
      return h('svg', { className: 'ctxp-empty-art', viewBox: '0 0 64 44', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M8 10h16v9H8zM40 25h16v9H40zM12 31h16v8H12z', stroke: 'currentColor', strokeWidth: 1.2, opacity: .55, rx: 3 }),
        h('path', { d: 'M24 14.5h10a6 6 0 0 1 6 6v4.5M24 14.5c8 0 16 2 16 10.5M28 35h12', stroke: 'currentColor', strokeWidth: 1.2, strokeDasharray: '2.5 3', opacity: .55 }),
        h('circle', { cx: 24, cy: 14.5, r: 2, fill: 'currentColor', opacity: .7 }),
        h('circle', { cx: 40, cy: 29.5, r: 2, fill: 'currentColor', opacity: .7 }))
    }

    function statusView(snapshot, t, error) {
      if (!snapshot) {
        if (error) return { tone: 'error', label: t('error.snapshotFetch'), detail: error.message }
        return { tone: 'off', label: t('status.connecting'), detail: t('status.connectingDetail') }
      }
      const cov = coverageOf(snapshot)
      if (!snapshot.enabled) {
        return {
          tone: 'off',
          label: t('status.off'),
          detail: snapshot.hasSnapshot ? t('status.offSavedDetail') : t('status.offDetail'),
        }
      }
      if (snapshot.running) return { tone: 'working', label: t('status.running'), detail: t('status.runningDetail') }
      if (snapshot.lastError) return { tone: 'error', label: t('status.error'), detail: t('status.errorDetail') }
      if (snapshot.scheduled) return { tone: 'scheduled', label: t('status.scheduled'), detail: t('status.scheduledDetail') }
      if (snapshot.snapshotReady) {
        if (snapshot.injectMode === 'tail-handoff') {
          return { tone: 'ready', label: t('status.ready'), detail: t('status.readyTailDetail', { n: snapshot.memory?.nodes?.length ?? 0 }) }
        }
        return { tone: 'ready', label: t('status.ready'), detail: t('status.readyDetail', { covered: cov.covered, tail: cov.tail }) }
      }
      if (snapshot.injectMode === 'tail-handoff' && snapshot.memory && snapshot.memory.isStale && Array.isArray(snapshot.memory.nodes) && snapshot.memory.nodes.length > 0) {
        return {
          tone: 'scheduled',
          label: t('status.postCompact'),
          detail: t('status.postCompactDetail', {
            n: snapshot.memory.nodes.length,
            tail: snapshot.tailInjections ?? 0,
            cmp: snapshot.compactionInjections ?? 0,
          }),
        }
      }
      return { tone: 'waiting', label: t('status.waiting'), detail: t('status.waitingDetail') }
    }

    function Flow({ snapshot, coverage, t }) {
      const ready = snapshot.snapshotReady === true
      const isTail = snapshot.injectMode === 'tail-handoff'
      const staleNodes = isTail && snapshot.memory && snapshot.memory.isStale && Array.isArray(snapshot.memory.nodes)
        ? snapshot.memory.nodes.length
        : 0
      const hasStale = !ready && staleNodes > 0
      const running = snapshot.running === true
      const scheduled = snapshot.scheduled === true
      const backgroundActive = snapshot.enabled === true && (running || scheduled || !ready)
      const tail = coverage.tail
      const pct = Number.isFinite(snapshot.pressureRatio) ? Math.min(100, Math.round(snapshot.pressureRatio * 100)) : 0
      const stages = [
        {
          icon: 'history', active: true,
          label: t('flow.history'),
          value: t('flow.messageCount', { n: snapshot.conversationMessages }),
          detail: isTail ? t('flow.tailHistoryDetail', { pct }) : (ready ? t('flow.tailKept', { n: tail }) : t('flow.noSummaryYet')),
        },
        {
          icon: 'bolt', active: backgroundActive,
          label: t('flow.background'),
          value: running ? t('flow.running') : scheduled ? t('flow.scheduled') : snapshot.enabled ? t('flow.idle') : t('flow.stopped'),
          detail: !snapshot.enabled
            ? t('flow.turnedOff')
            : isTail
              ? t('flow.forkMeta', { ok: snapshot.cacheForkCalls ?? 0, fb: snapshot.cacheForkFallbacks ?? 0 })
              : t('flow.rewrites', { n: snapshot.rewrites }),
        },
        {
          icon: 'layers', active: ready || hasStale,
          label: isTail ? t('flow.ledgerLabel') : t('flow.snapshot'),
          value: ready ? t('flow.ready') : hasStale ? t('flow.staleSnapshot') : t('flow.building'),
          detail: hasStale
            ? t('flow.staleDetail', { n: staleNodes })
            : snapshot.summaryChars > 0 ? t('flow.charCount', { n: formatCompact(snapshot.summaryChars) }) : t('flow.waiting'),
        },
        {
          icon: 'chat', active: ready || (isTail && ((snapshot.tailInjections ?? 0) > 0 || (snapshot.compactionInjections ?? 0) > 0)),
          label: t('flow.main'),
          value: isTail ? t('flow.tailMainValue') : (ready && snapshot.rewrites > 0 ? t('flow.used') : t('flow.original')),
          detail: isTail
            ? t('flow.tailMainDetail', { tail: snapshot.tailInjections ?? 0, cmp: snapshot.compactionInjections ?? 0 })
            : (ready ? t('flow.usedDetail', { n: snapshot.rewrites }) : t('flow.originalDetail')),
        },
      ]
      return h('div', { className: 'ctxp-flow', role: 'list', 'aria-label': t('flow.history') },
        stages.map(stage => h('div', { key: stage.label, className: `ctxp-stage${stage.active ? ' is-on' : ''}`, role: 'listitem' },
          h('span', { className: 'ctxp-stage-icon' }, h(Glyph, { name: stage.icon, size: 15 })),
          h('span', { className: 'ctxp-stage-copy' },
            h('div', { className: 'ctxp-stage-label' }, stage.label),
            h('div', { className: 'ctxp-stage-value' }, stage.value),
            h('div', { className: 'ctxp-stage-detail', title: stage.detail }, stage.detail)))))
    }

    function Kpis({ snapshot, coverage, t }) {
      if (!snapshot) return null
      const memory = snapshot.memory
      const project = snapshot.project
      const projectReady = project.enabled && project.available && project.indexReady
      const projectValue = !project.enabled
        ? t('project.offShort')
        : !project.available
          ? t('project.unavailableShort')
          : project.running && !project.indexReady
            ? t('project.running')
            : project.indexReady
              ? `${project.sessionsSynthesized ?? '?'} / ${project.sessionsTotal ?? '?'}`
              : t('project.pendingShort')
      const projectText = !projectReady
      const projectDetail = projectReady
        ? t('kpi.projectDetail', { included: project.sessionsIncludedInPrompt ?? 0 })
        : t('kpi.projectPending')
      const hasPressure = Number.isFinite(snapshot.pressureRatio)
      const isTail = snapshot.injectMode === 'tail-handoff'
      const firstLabel = hasPressure && isTail ? t('kpi.pressure') : t('kpi.coverage')
      const firstPercent = hasPressure && isTail ? Math.min(100, Math.round(snapshot.pressureRatio * 100)) : (coverage.hasGoal ? coverage.percent : 0)
      const firstValue = hasPressure && isTail ? `${firstPercent}%` : (coverage.hasGoal ? `${coverage.percent}%` : '—')
      const firstDetail = isTail
        ? t('kpi.pressureDetail', {
          tail: snapshot.tailInjections ?? 0,
          cmp: snapshot.compactionInjections ?? 0,
          nat: snapshot.compactionCount ?? 0,
        })
        : Number.isInteger(snapshot.foldedMessages) && snapshot.selectionMode === 'selective'
          ? t('kpi.foldedMeta', {
            folded: snapshot.foldedMessages ?? 0,
            kept: snapshot.keptVerbatimMessages ?? 0,
            roi: snapshot.roiSkips ?? 0,
          })
          : coverage.hasGoal ? t('kpi.coverageDetail', { covered: coverage.covered, goal: coverage.goal }) : t('kpi.noEligible')
      const secondDetail = isTail
        ? t('flow.forkMeta', { ok: snapshot.cacheForkCalls ?? 0, fb: snapshot.cacheForkFallbacks ?? 0 })
        : (snapshot.cacheForkCalls ?? 0) > 0 || (snapshot.cacheForkFallbacks ?? 0) > 0 || (snapshot.toolFailureRecalls ?? 0) > 0
          ? t('kpi.cacheForkMeta', {
            ok: snapshot.cacheForkCalls ?? 0,
            fb: snapshot.cacheForkFallbacks ?? 0,
            rc: (snapshot.toolFailureRecalls ?? 0) + (snapshot.plannerReactivations ?? 0),
          })
          : t('kpi.rewrites', { n: snapshot.rewrites })
      return h('div', { className: 'ctxp-kpis' },
        h('div', { className: 'ctxp-kpi' },
          h('div', { className: 'ctxp-kpi-label' }, h(Glyph, { name: 'layers', size: 12 }), firstLabel),
          h('div', { className: 'ctxp-kpi-value' }, firstValue),
          h('div', { className: 'ctxp-mini-track', 'aria-hidden': true }, h('div', { className: 'ctxp-mini-fill', style: { width: `${firstPercent}%` } })),
          h('div', { className: 'ctxp-kpi-detail', title: firstDetail }, firstDetail)),
        h('div', { className: 'ctxp-kpi' },
          h('div', { className: 'ctxp-kpi-label' }, h(Glyph, { name: 'doc', size: 12 }), t('kpi.summary')),
          h('div', { className: 'ctxp-kpi-value' }, formatCompact(snapshot.summaryChars), h('span', { className: 'ctxp-kpi-unit' }, t('unit.chars'))),
          h('div', { className: 'ctxp-kpi-detail', title: secondDetail }, secondDetail)),
        h('div', { className: 'ctxp-kpi' },
          h('div', { className: 'ctxp-kpi-label' }, h(Glyph, { name: 'graph', size: 12 }), t('kpi.nodes')),
          h('div', { className: 'ctxp-kpi-value' }, (memory.ready || memory.isStale) && memory.nodes.length > 0 ? String(memory.nodes.length) : '—', (memory.ready || memory.isStale) && memory.nodes.length > 0 ? h('span', { className: 'ctxp-kpi-unit' }, t('unit.nodes')) : null),
          h('div', { className: 'ctxp-kpi-detail', title: memory.focusTitle || '' }, memory.ready ? (memory.focusTitle || t('memory.title')) : memory.isStale && memory.nodes.length > 0 ? t('kpi.staleNodes') : t('kpi.memoryPending'))),
        h('div', { className: 'ctxp-kpi' },
          h('div', { className: 'ctxp-kpi-label' }, h(Glyph, { name: 'folder', size: 12 }), t('kpi.project')),
          h('div', { className: `ctxp-kpi-value${projectText ? ' is-text' : ''}` }, projectValue),
          h('div', { className: 'ctxp-kpi-detail' }, projectDetail)))
    }

    function NodeDetail({ node, nodes, memory, t, onSelect, onClose, overlay }) {
      if (!node) return null
      const idMap = new Map(nodes.map(item => [item.id, item]))
      const auto = Array.isArray(memory.autoReactivateNodes) && memory.autoReactivateNodes.includes(node.id)
      const deps = (node.dependsOn || []).filter(dep => idMap.has(dep))
      return h('div', { className: overlay ? 'ctxp-detail-overlay' : 'ctxp-detail', 'aria-live': 'polite' },
        h('div', { className: 'ctxp-detail-head' },
          h('span', { className: `ctxp-dot ctxp-dot--${node.status}` }),
          h('span', { className: 'ctxp-detail-title' }, node.title),
          h('span', { className: `ctxp-chip${node.role === 'spine' ? ' ctxp-chip--spine' : node.role === 'support' ? ' ctxp-chip--support' : ''}` }, node.tier ? t(`tier.${node.tier}`) : t(`role.${node.role}`)),
          node.source && String(node.source).startsWith('peer:') ? h('span', { className: 'ctxp-chip', title: node.source }, t('memory.peerSource')) : null,
          h('span', { className: 'ctxp-chip' }, t(`kind.${node.kind}`)),
          h('span', { className: 'ctxp-chip' }, t(`nodeStatus.${node.status}`)),
          auto ? h('span', { className: 'ctxp-chip ctxp-chip--auto' }, h(Glyph, { name: 'bolt', size: 10 }), t('memory.autoReactivate')) : null,
          onClose ? h('button', { type: 'button', className: 'ctxp-zoom-btn', style: { marginLeft: 'auto' }, onClick: onClose }, t('memory.hideDetail')) : null),
        h('p', { className: 'ctxp-detail-summary' }, node.summary),
        deps.length > 0 ? h('div', { className: 'ctxp-detail-row' },
          h('span', { className: 'ctxp-detail-label' }, `${t('memory.depends')}:`),
          deps.map(dep => h('button', {
            key: dep, type: 'button', className: 'ctxp-ref', title: idMap.get(dep)?.title || dep,
            onClick: () => onSelect(dep),
          }, idMap.get(dep)?.title || dep))) : null,
        node.evidence && node.evidence.length > 0
          ? h('div', { className: 'ctxp-detail-row' }, h('span', { className: 'ctxp-detail-label' }, t('memory.evidence', { list: node.evidence.map(index => `#${index}`).join(', ') })))
          : null,
        node.rehydrateWhen ? h('div', { className: 'ctxp-detail-row' },
          h('span', { className: 'ctxp-detail-label' }, `${t('memory.rehydrate')}:`), h('span', null, node.rehydrateWhen)) : null,
        node.id === memory.focusId && memory.focusReason ? h('div', { className: 'ctxp-detail-row' },
          h('span', { className: 'ctxp-detail-label' }, `${t('memory.focusReason')}:`), h('span', null, memory.focusReason)) : null)
    }

    function MemorySection({ memory, t }) {
      const nodes = memory.nodes
      const [selectedId, setSelectedId] = useState(null)
      const [detailOpen, setDetailOpen] = useState(false)
      const [zoom, setZoom] = useState(1)
      const [pan, setPan] = useState({ x: 0, y: 0 })
      const [panning, setPanning] = useState(false)
      const scrollRef = useRef(null)
      const dragRef = useRef(null)
      useEffect(() => {
        if (!nodes.some(node => node.id === selectedId)) {
          setSelectedId(memory.focusId && nodes.some(node => node.id === memory.focusId) ? memory.focusId : (nodes[0]?.id || null))
        }
      }, [nodes, memory.focusId, selectedId])
      const layout = useMemo(() => computeLayout(nodes), [nodes])
      const [fitScale, setFitScale] = useState(1)
      const computeFit = useCallback(() => {
        const vp = scrollRef.current
        if (!vp || layout.width <= 0 || layout.height <= 0) return 1
        const sx = (vp.clientWidth - 24) / layout.width
        const sy = (vp.clientHeight - 24) / layout.height
        return Math.max(0.4, Math.min(1, Number(Math.min(sx, sy).toFixed(3))))
      }, [layout.width, layout.height])
      useEffect(() => {
        const applyFit = () => setFitScale(computeFit())
        applyFit()
        if (typeof window !== 'undefined') window.addEventListener('resize', applyFit)
        return () => { if (typeof window !== 'undefined') window.removeEventListener('resize', applyFit) }
      }, [computeFit])
      useEffect(() => {
        const vp = scrollRef.current
        if (!vp) return
        const onWheel = event => {
          if (!event.ctrlKey && !event.metaKey) return
          event.preventDefault()
          const factor = event.deltaY < 0 ? 1.12 : 0.89
          setZoom(prev => Math.max(0.45, Math.min(2.2, Number((prev * factor).toFixed(3)))))
        }
        vp.addEventListener('wheel', onWheel, { passive: false })
        return () => vp.removeEventListener('wheel', onWheel)
      }, [])
      const effectiveScale = Number((fitScale * zoom).toFixed(3))
      const resetView = () => {
        setZoom(1)
        setPan({ x: 0, y: 0 })
        setFitScale(computeFit())
      }
      const onPointerDown = event => {
        if (event.target && typeof event.target.closest === 'function' && event.target.closest('button')) return
        dragRef.current = { x: event.clientX, y: event.clientY, px: pan.x, py: pan.y }
        setPanning(true)
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
        }
      }
      const onPointerMove = event => {
        const d = dragRef.current
        if (!d) return
        setPan({ x: d.px + (event.clientX - d.x), y: d.py + (event.clientY - d.y) })
      }
      const onPointerUp = () => {
        dragRef.current = null
        setPanning(false)
      }
      const showGraph = (memory.ready || memory.isStale) && nodes.length > 0
      const selected = nodes.find(node => node.id === selectedId) || null
      const autoCount = Array.isArray(memory.autoReactivateNodes) ? memory.autoReactivateNodes.length : 0
      const graphTransform = `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px)) scale(${effectiveScale})`
      return h('section', { className: 'ctxp-section is-fill', 'aria-label': t('memory.title') },
        h('div', { className: 'ctxp-section-head' },
          h('div', { className: 'ctxp-section-title' }, h(Glyph, { name: 'graph', size: 14 }), t('memory.title'),
            showGraph ? h('span', { className: 'ctxp-chip' }, t('memory.count', { n: nodes.length })) : null,
            autoCount > 0 ? h('span', { className: 'ctxp-chip ctxp-chip--auto' }, h(Glyph, { name: 'bolt', size: 10 }), t('memory.reactivateBadge', { n: autoCount })) : null),
          showGraph ? h('div', { className: 'ctxp-section-side' },
            h('span', { className: 'ctxp-legend' }, h('i', { className: 'ctxp-legend-line spine' }), t('memory.legendSpine')),
            h('span', { className: 'ctxp-legend' }, h('i', { className: 'ctxp-legend-line support' }), t('memory.legendSupport')),
            h('span', { className: 'ctxp-legend' }, h('i', { className: 'ctxp-legend-line branch' }), t('memory.legendBranch')),
            h('span', { className: 'ctxp-zoom-bar', title: t('zoom.hint') },
              h('button', { type: 'button', className: 'ctxp-zoom-btn', onClick: () => setZoom(z => Math.max(0.45, Number((z * 0.85).toFixed(3)))) }, '−'),
              h('button', { type: 'button', className: 'ctxp-zoom-btn', onClick: resetView }, `${Math.round(effectiveScale * 100)}%`),
              h('button', { type: 'button', className: 'ctxp-zoom-btn', onClick: () => setZoom(z => Math.min(2.2, Number((z * 1.18).toFixed(3)))) }, '+'))) : null),
        memory.isStale && nodes.length > 0 ? h('div', { className: 'ctxp-alert ctxp-alert--warn', role: 'status' }, h(Glyph, { name: 'alert', size: 13 }), t('memory.staleBanner')) : null,
        showGraph && memory.goal ? h('div', { className: 'ctxp-goal' },
          h('span', { className: 'ctxp-goal-label' }, t('memory.goal')),
          h('span', { className: 'ctxp-goal-text', title: memory.goal }, memory.goal)) : null,
        showGraph
          ? [
            h('div', { key: 'graph-wrap', className: 'ctxp-graph-wrap' },
              h('div', {
                key: 'graph', ref: scrollRef, className: `ctxp-graph-scroll${panning ? ' is-panning' : ''}`,
                role: 'region', 'aria-label': t('memory.title'), title: t('zoom.hint'), tabIndex: 0,
                onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp,
              },
              h('div', { className: 'ctxp-graph', style: { width: `${layout.width}px`, height: `${layout.height}px`, transform: graphTransform } },
                h('svg', { className: 'ctxp-edges', width: layout.width, height: layout.height, viewBox: `0 0 ${layout.width} ${layout.height}`, 'aria-hidden': true },
                  layout.edges.map((edge, index) => {
                    const hot = edge.from === selectedId || edge.to === selectedId
                    return h(React.Fragment, { key: `${edge.from}-${edge.to}-${index}` },
                      h('path', { className: `ctxp-edge${hot ? ' is-focus' : ''}`, d: edge.d }),
                      h('circle', { className: `ctxp-edge-dot${hot ? ' is-focus' : ''}`, cx: edge.dotX, cy: edge.dotY, r: hot ? 2.2 : 1.7 }))
                  })),
                nodes.map(node => {
                  const pos = layout.positions.get(node.id)
                  const isSelected = node.id === selectedId
                  const isFocus = node.id === memory.focusId
                  const title = `${node.title} · ${t(`role.${node.role}`)} · ${t(`nodeStatus.${node.status}`)}`
                  return h('button', {
                    key: node.id, type: 'button', className: `ctxp-node role-${node.role}${isFocus ? ' is-focus' : ''}${isSelected ? ' is-selected' : ''}`,
                    style: { left: `${pos.x}px`, top: `${pos.y}px`, width: `${layout.nodeWidth}px`, height: `${layout.nodeHeight}px` },
                    title, 'aria-pressed': isSelected,
                    onClick: () => { setSelectedId(node.id); setDetailOpen(false) },
                    onDoubleClick: () => { setSelectedId(node.id); setDetailOpen(true) },
                  },
                  h('span', { className: 'ctxp-node-top' },
                    h('span', { className: `ctxp-dot ctxp-dot--${node.status}` }),
                    h('span', { className: 'ctxp-node-title' }, node.title),
                    isFocus ? h('span', { className: 'ctxp-focus-tag' }, h(Glyph, { name: 'star', size: 9 }), t('memory.focusBadge') ) : null),
                  h('span', { className: 'ctxp-node-meta' },
                    h('span', null, t(`kind.${node.kind}`)),
                    node.evidence && node.evidence.length > 0 ? h('span', null, `#${node.evidence.join(' #')}`) : null))
                }))),
              detailOpen && selected
                ? h(NodeDetail, { node: selected, nodes, memory, t, onSelect: id => setSelectedId(id), onClose: () => setDetailOpen(false), overlay: true })
                : null),
            selected
              ? h('div', { key: 'detail-bar', className: 'ctxp-detail-bar' },
                h('div', { className: 'ctxp-detail-bar-left' },
                  h('span', { className: `ctxp-dot ctxp-dot--${selected.status}` }),
                  h('span', { className: 'ctxp-detail-bar-title', title: selected.title }, selected.title),
                  h('span', { className: 'ctxp-detail-bar-meta' },
                    `${t(`nodeStatus.${selected.status}`)}${selected.evidence && selected.evidence.length > 0 ? ` · #${selected.evidence.join(' #')}` : ''}`)),
                h('button', {
                  type: 'button', className: 'ctxp-zoom-btn',
                  onClick: () => setDetailOpen(v => !v),
                }, detailOpen ? t('memory.hideDetail') : t('memory.showDetail')))
              : null,
          ]
          : h('div', { className: 'ctxp-empty' },
            h(EmptyArt),
            h('div', null,
              h('div', { className: 'ctxp-empty-title' }, !memory.configured ? t('memory.emptyDisabled') : t('memory.title')),
              h('div', { className: 'ctxp-empty-detail' }, !memory.configured ? t('memory.emptyDisabled') : memory.lastError ? t('memory.emptyError', { error: memory.lastError }) : t('memory.empty')))))
    }

    function ProjectSection({ project, t }) {
      const tone = !project.enabled ? 'idle' : !project.available ? 'error' : project.running ? 'business' : project.indexReady ? 'success' : 'idle'
      const label = !project.enabled ? t('project.disabled') : !project.available ? t('project.unavailable') : project.running ? t('project.running') : project.indexReady ? t('project.ready') : t('project.pending')
      const total = Number.isFinite(project.sessionsTotal) ? project.sessionsTotal : 0
      const synthesized = Number.isFinite(project.sessionsSynthesized) ? project.sessionsSynthesized : 0
      const ratio = total > 0 ? Math.min(1, Math.max(0, synthesized / total)) : 0
      const indeterminate = project.running && total <= 0
      const refreshSeconds = Number.isFinite(project.refreshMs) ? Math.max(1, Math.round(project.refreshMs / 1000)) : null
      return h('section', { className: 'ctxp-section is-fill', 'aria-label': t('project.title') },
        h('div', { className: 'ctxp-project-head' },
          h('div', { className: 'ctxp-section-title' }, h(Glyph, { name: 'folder', size: 14 }), t('project.title')),
          h('div', { className: 'ctxp-project-status' },
            h('span', { className: `ctxp-dot ctxp-dot--${tone === 'success' ? 'done' : tone === 'business' ? 'active' : tone === 'error' ? 'failed' : 'pending'}` }),
            label,
            project.waitingTimedRefresh && project.indexReady ? ` · ${t('project.waitingRefresh')}` : null)),
        project.scopeRoot ? h('div', { className: 'ctxp-project-scope' },
          h('span', null, `${t('project.scope')}:`),
          h('span', { className: 'ctxp-project-path', title: project.scopeRoot }, project.scopeRoot)) : null,
        project.indexReady || project.running
          ? h('div', { className: `ctxp-progress${indeterminate ? ' is-indeterminate' : ''}`, 'aria-hidden': true },
            h('div', { className: 'ctxp-progress-fill', style: indeterminate ? undefined : { width: `${Math.round(ratio * 100)}%` } })) : null,
        project.available && (project.indexReady || total > 0)
          ? h('div', { className: 'ctxp-project-stats' },
            h('span', { className: 'ctxp-stat' }, h('span', { className: 'ctxp-stat-value' }, String(total)), h('span', { className: 'ctxp-stat-label' }, t('project.total'))),
            h('span', { className: 'ctxp-stat' }, h('span', { className: 'ctxp-stat-value' }, String(synthesized)), h('span', { className: 'ctxp-stat-label' }, t('project.synthesized'))),
            Number.isFinite(project.sessionsIncludedInPrompt) ? h('span', { className: 'ctxp-stat' }, h('span', { className: 'ctxp-stat-value' }, String(project.sessionsIncludedInPrompt)), h('span', { className: 'ctxp-stat-label' }, t('project.included'))) : null,
            project.dossiersCached > 0 ? h('span', { className: 'ctxp-stat' }, h('span', { className: 'ctxp-stat-value' }, String(project.dossiersCached)), h('span', { className: 'ctxp-stat-label' }, t('project.cached'))) : null) : null,
        project.indexReady && project.preview
          ? h(React.Fragment, null,
            h('div', { className: 'ctxp-preview-label' },
              h('span', null, t('project.preview')),
              project.previewTruncated ? h('span', null, t('project.previewTruncated', { n: project.previewChars })) : null),
            h('p', { className: 'ctxp-preview', title: project.previewTruncated ? t('project.previewTruncated', { n: project.previewChars }) : project.preview }, project.preview))
          : !project.indexReady && project.enabled && project.available
            ? h('div', { className: 'ctxp-empty', style: { marginTop: '9px', padding: '9px 10px' } }, h(EmptyArt), h('div', null, t('project.none'), h('div', { className: 'ctxp-empty-detail' }, t('project.emptyDetail'))))
            : null,
        project.updatedAt ? h('div', { className: 'ctxp-project-meta' },
          h('span', null, t('project.updated', { time: timeAgo(project.updatedAt, t) })),
          refreshSeconds !== null ? h('span', null, t('project.refreshEvery', { n: refreshSeconds })) : null) : null,
        project.lastDossierFailures > 0 ? h('div', { className: 'ctxp-error-line' }, h(Glyph, { name: 'alert', size: 12 }), t('project.dossierFailures', { n: project.lastDossierFailures })) : null,
        project.lastError ? h('div', { className: 'ctxp-error-line' }, h(Glyph, { name: 'alert', size: 12 }), t('project.error', { error: project.lastError })) : null)
    }

    function CtxpackPanel({ sessionId, ctx, t }) {
      const [expanded, setExpanded] = useState(false)
      const [activeTab, setActiveTab] = useState('map')
      const [pending, setPending] = useState(null)
      const [notice, setNotice] = useState(null)
      const panelId = useId()
      const [view, reload] = useSnapshot(sessionId, expanded ? 1800 : 3600)
      const snapshot = view.snapshot
      const cov = coverageOf(snapshot)
      const status = statusView(snapshot, t, view.error)
      const busy = pending !== null

      useEffect(() => {
        setNotice(null)
        setExpanded(false)
      }, [sessionId])
      useEffect(() => {
        if (!notice || notice.tone !== 'success') return
        const timer = setTimeout(() => setNotice(null), 4500)
        return () => clearTimeout(timer)
      }, [notice])
      useEffect(() => {
        if (!expanded) return
        const onKey = event => { if (event.key === 'Escape') setExpanded(false) }
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('keydown', onKey)
        }
      }, [expanded])

      async function act(kind, line, successKey) {
        if (busy) return
        setPending(kind)
        setNotice(null)
        try {
          await executeCommand(ctx, sessionId, line)
          setNotice({ tone: 'success', text: t(successKey) })
          await reload()
        } catch (error) {
          setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setPending(null)
        }
      }

      function toggle(next) {
        void act(next ? 'on' : 'off', next ? '/ctxpack on' : '/ctxpack off', next ? 'toast.enabled' : 'toast.disabled')
      }

      function refreshNow() {
        void act('refresh', '/ctxpack refresh', 'toast.refresh')
      }

      function toggleExpanded() {
        setExpanded(value => !value)
      }

      const noticeAlert = notice
        ? h('div', { className: `ctxp-alert ctxp-alert--${notice.tone}`, role: notice.tone === 'error' ? 'alert' : 'status' },
          h(Glyph, { name: notice.tone === 'error' ? 'alert' : 'check', size: 13 }), notice.text)
        : null
      const canPortal = expanded && typeof createPortal === 'function' && typeof document !== 'undefined'
      const panel = canPortal
        ? createPortal(h('div', {
          className: 'ctxp-floating', role: 'presentation',
          onPointerDown: event => { if (event.target === event.currentTarget) setExpanded(false) },
          'data-ctxpack-floating': '',
        },
        h('div', { id: panelId, className: 'ctxp-panel', role: 'dialog', 'aria-label': t('brand.title') },
            h('div', { className: 'ctxp-panel-head' },
              h('div', { className: 'ctxp-panel-left' },
                h('div', { className: 'ctxp-panel-title-row' },
                  h('div', { className: 'ctxp-panel-title' }, t('brand.title')),
                  snapshot && snapshot.pluginVersion ? h('span', { className: 'ctxp-panel-ver' }, snapshot.pluginVersion) : null),
                h('div', { className: 'ctxp-tabs', role: 'tablist' },
                  ['map', 'overview', 'project'].map(tab => h('button', {
                    key: tab, type: 'button', role: 'tab', 'aria-selected': activeTab === tab,
                    className: `ctxp-tab${activeTab === tab ? ' is-active' : ''}`,
                    onClick: () => setActiveTab(tab),
                  }, t(`tab.${tab}`))))),
              h('div', { className: 'ctxp-panel-actions' },
                h('button', {
                  type: 'button', className: 'ctxp-action', title: t('action.refreshNow'),
                  disabled: busy || !snapshot || !snapshot.enabled, onClick: refreshNow,
                }, pending === 'refresh' ? h('span', { className: 'ctxp-spin' }) : h(Glyph, { name: 'refresh', size: 13 }),
                h('span', null, pending === 'refresh' ? t('action.refreshing') : t('action.refreshNow'))),
                h('button', {
                  type: 'button', className: 'ctxp-close', title: t('action.collapse'), 'aria-label': t('action.collapse'),
                  onClick: () => setExpanded(false),
                }, h(Glyph, { name: 'chevronDown', size: 15 })))),
            notice && notice.tone === 'success' ? noticeAlert : null,
            !snapshot
              ? h('div', {
                className: `ctxp-panel-loading${view.error ? ' is-error' : ''}`,
                role: view.error ? 'alert' : 'status', 'aria-live': 'polite',
              },
              view.error ? h(Glyph, { name: 'alert', size: 13 }) : h('span', { className: 'ctxp-spinner' }),
              view.error
                ? `${t('error.snapshotFetch')}：${view.error.httpStatus ? t('error.snapshotHttp', { status: view.error.httpStatus }) : view.error.message}`
                : t('status.connectingDetail'))
              : h('div', { className: 'ctxp-tab-body', role: 'tabpanel' },
                snapshot.lastError ? h('div', { className: 'ctxp-alert ctxp-alert--error', role: 'alert' }, h(Glyph, { name: 'alert', size: 13 }), snapshot.lastError) : null,
                activeTab === 'map'
                  ? h(MemorySection, { memory: snapshot.memory, t })
                  : activeTab === 'overview'
                    ? h('div', { className: 'ctxp-overview' },
                      h(Flow, { snapshot, coverage: cov, t }),
                      h(Kpis, { snapshot, coverage: cov, t }),
                      snapshot.memory?.goal
                        ? h('div', { className: 'ctxp-detail' },
                          h('div', { className: 'ctxp-detail-label' }, t('memory.goal')),
                          h('div', { className: 'ctxp-detail-summary' }, snapshot.memory.goal))
                        : null,
                      Array.isArray(snapshot.memory?.conditions) && snapshot.memory.conditions.length > 0
                        ? h('div', { className: 'ctxp-detail' },
                          h('div', { className: 'ctxp-detail-label' }, t('memory.conditions')),
                          snapshot.memory.conditions.slice(0, 6).map((c, idx) => h('div', { key: c.id || idx, className: 'ctxp-detail-row' },
                            h('span', null, `${c.if ? `"${c.if}"` : ''}${c.because ? ` ← ${c.because}` : ''}${c.reopenWhen ? ` (${t('memory.reopenWhen')}: ${c.reopenWhen})` : ''}`))))
                        : null)
                    : h(ProjectSection, { project: snapshot.project, t })))),
        document.body)
        : null

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', { className: `ctxp-shell${expanded ? ' is-behind' : ''}`, 'data-ctxpack-ui': '' },
          h('div', {
            title: status.detail,
            className: `ctxp-bar${snapshot && snapshot.enabled ? ' is-on' : ''}${expanded ? ' is-open' : ''}`,
          },
          h('div', { className: 'ctxp-mark' }, h(BrandMark, { active: snapshot && snapshot.enabled, running: snapshot && !expanded && (snapshot.running || snapshot.scheduled) })),
          h('div', { className: 'ctxp-main' },
            h('div', { className: 'ctxp-title-row' },
              h('span', { className: 'ctxp-title' }, t('brand.title')),
              h('span', { className: `ctxp-badge ctxp-badge--${status.tone}` }, h('span', { className: 'ctxp-badge-dot' }), status.label))),
          h('button', {
            type: 'button', role: 'switch', className: 'ctxp-switch', 'aria-checked': snapshot ? snapshot.enabled : false,
            'aria-label': t('action.toggleLabel'), title: t('action.toggleLabel'), disabled: busy || !snapshot,
            onClick: () => toggle(snapshot ? !snapshot.enabled : true),
          }, h('span', { className: 'ctxp-thumb' })),
          h('button', {
            type: 'button', className: 'ctxp-expand', 'aria-expanded': expanded, 'aria-controls': panelId,
            'aria-label': expanded ? t('action.collapse') : t('action.expand'),
            title: expanded ? t('action.collapse') : t('action.expand'),
            onClick: toggleExpanded,
          }, h(Glyph, { name: expanded ? 'chevronUp' : 'chevronDown', size: 13 }), h('span', null, expanded ? t('action.collapse') : t('action.expand')))),
          view.error && snapshot
            ? h('div', { className: 'ctxp-alert ctxp-alert--warn', role: 'status' }, h(Glyph, { name: 'alert', size: 13 }), t('error.stale', { message: view.error.message }))
            : null,
          notice && notice.tone === 'error' ? noticeAlert : null),
        panel)
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'incremental-context-compress UI locale')
      const t = ctx.locale.bind(NS)
      function PanelBridge(props) {
        return h(CtxpackPanel, { ...props, ctx, t })
      }
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'incremental-context-compress',
        order: 20,
        locale: NS,
      }, PanelBridge))
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      apply,
      __test: { ZH, EN, NS, coverageOf, computeLayout, timeAgo, formatCompact, statusView, readSnapshot, executeCommand, useSnapshot, CSS },
    }
  },
})
