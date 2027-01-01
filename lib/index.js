/**
 * DSH Host entry for the independent asynchronous rolling-context plugin.
 *
 * Integration surface (verified on DSH 0.3.0-rc.4):
 *   - llm/stream: outermost-free observation point. The original loop request is
 *     frozen and is never mutated; when a completed snapshot is ready we return
 *     a separately dispatched request through ctx.llm.stream() marked with a
 *     non-conversation purpose. No main-path await touches the compressor.
 *   - session/event turn/end: schedules background work only, without awaiting.
 *   - background project index: optional sessionQuery + persistence + live
 *     session services let the plugin comb the current DSH project area
 *     (workspace cwd by default), synthesize background/progress, and append
 *     that index to rolling-summary prompts only.
 *   - task memory: background planner maintains a dependency graph; its focus
 *     plan steers summaries, while the sync main path adds a compact focus
 *     frame and reactivates archived original evidence on demand.
 *   - commands: /ctxpack on|off|status|refresh|reset|project[ status|show|refresh]|memory[show],
 *     scoped to the invoking agent's own session.
 */

import { IncrementalCompressionEngine } from './engine.js'
import { JsonStateStore, defaultStateDir } from './store.js'
import { PLUGIN_VERSION, registerUiSnapshotRoute } from './ui-snapshot.js'

export const name = 'incremental-context-compress'
export const inject = ['llm', 'commands']

const COMMAND_NAME = 'ctxpack'
const USAGE = '用法：/ctxpack on | off | status | refresh | reset | project [status | show | refresh] | memory [show]'

function formatProjectStatus(project, showFull = false) {
  if (!project?.enabled) return '项目区索引：已在配置中关闭（projectIndexEnabled=false）。'
  if (!project.available) return `项目区索引：不可用（${project.reason ?? '服务不可用'}）。`
  const lines = []
  lines.push(`项目区索引：${project.running ? '正在后台梳理' : project.indexReady ? '已就绪' : '尚未生成'}`)
  lines.push(`项目区范围：${project.scopeRoot}`)
  if (project.indexReady) {
    lines.push(`覆盖情况：发现 ${project.sessionsTotal} 个会话，可用档案 ${project.sessionsSynthesized} 个，最终综合 ${project.sessionsIncludedInPrompt} 个，未纳入 ${project.sessionsOmitted} 个`)
    lines.push(`更新时间：${new Date(project.updatedAt).toLocaleString()}；生成路由：${project.route ? `${project.route.provider}/${project.route.model}` : '未知'}`)
  } else {
    lines.push(`已缓存会话档案 ${project.dossiersCached} 个`)
  }
  if (project.running) lines.push('后台梳理不会阻塞主对话；完成后会自动追加到之后的后台压缩提示词。')
  lines.push(`自动刷新间隔：${Math.round(project.refreshMs / 1000)} 秒；命令：/ctxpack project show | refresh`)
  if (project.lastDossierFailures) lines.push(`上次有 ${project.lastDossierFailures} 个会话档案生成失败，已保留可用的旧档案。`)
  if (project.lastError) lines.push(`上次错误：${project.lastError}`)
  if (showFull) {
    lines.push('', project.indexReady ? project.text : '项目区索引尚未生成。')
  } else if (project.indexReady) {
    const preview = project.text.length > 1500
      ? `${project.text.slice(0, 1500).trimEnd()}\n…（预览截断，用 /ctxpack project show 查看全文）`
      : project.text
    lines.push('', '── 最新项目区索引 ──', preview)
  }
  return lines.join('\n')
}

export function apply(ctx, config = {}) {
  const store = new JsonStateStore({ dir: defaultStateDir(), logger: ctx.logger })
  const optional = (service) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(service) : ctx[service]
    } catch {
      return undefined
    }
  }
  // Optional services may be mounted after this plugin's apply() runs. Resolve
  // them lazily per operation instead of capturing undefined at startup.
  const dynamicService = (name) => new Proxy(Object.create(null), {
    get(_target, property) {
      const service = optional(name)
      if (service === undefined || service === null) return undefined
      const value = service[property]
      return typeof value === 'function' ? value.bind(service) : value
    },
  })
  const engine = new IncrementalCompressionEngine({
    llm: ctx.llm,
    config,
    store,
    logger: ctx.logger,
    sessionQuery: dynamicService('sessionQuery'),
    sessionPersistence: dynamicService('sessionPersistence'),
    sessions: dynamicService('sessions'),
    tokenMeter: dynamicService('tokenMeter'),
    compaction: dynamicService('compaction'),
  })

  ctx.effect(() => async () => {
    engine.dispose()
    await store.flush().catch(() => {})
  }, 'incremental-context-compress lifecycle')

  // The Web Client polls a read-only projection while a conversation is open.
  // It is registered on the optional WebServer (not as a slash command) so
  // polling never appends command/run + command/done records to the session.
  // Toggling/refreshing still goes through the existing command plane, which
  // keeps an explicit human-action audit trail.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => registerUiSnapshotRoute(webCtx.webServer, {
        engine,
        getSessions: () => optional('sessions'),
        version: PLUGIN_VERSION,
      }), 'incremental-context-compress UI snapshot route')
    })
  }

  // Must stay registered as a normal (non-prepended) listener so preceding
  // DSH observers still see the original main request before we substitute a
  // request-only view. Requests with any declared purpose pass through.
  ctx.on('llm/stream', (options, next) => {
    const rewritten = engine.rewriteIfReady(options)
    if (rewritten === null) return next()
    return ctx.llm.stream(rewritten)
  }, { global: true })

  // Follow durable conversation growth, not just turn/end: a long agentic turn
  // can make many tool/model steps before ending. kick() only arms a timer and
  // returns; it never awaits model work in this callback. computeCutoff keeps
  // the newest messages (including an in-flight tool-call batch) in the
  // verbatim tail, so a snapshot never ends inside an unanswered tool pair.
  ctx.on('session/event', (session, event) => {
    if (event.type === 'compaction/end') {
      // Ignore failed compaction attempts (surface was not replaced).
      if (event.data?.error !== undefined) return
      engine.onCompactionEnd(session)
      return
    }
    if (event.type !== 'assistant/message' && event.type !== 'tool/result' && event.type !== 'turn/end') return
    engine.kick(session)
  }, { global: true })

  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: '独立的依赖感知后台增量压缩：聚焦主线、项目区索引、按需回注被压缩的依赖上下文',
    input: { hint: 'on | off | status | refresh | reset | project [status | show | refresh] | memory [show]' },
    handler: async ({ agent, rawInput }) => {
      const session = agent.session
      const tokens = rawInput.trim().toLowerCase().split(/\s+/u).filter(Boolean)
      const action = tokens[0] || 'status'
      try {
        switch (action) {
          case 'on': {
            await engine.setEnabled(session, true)
            return {
              kind: 'success',
              text: '已为当前对话开启独立的异步增量压缩。摘要完成前主对话继续使用原始上下文，不会等待后台。\n\n'
                + engine.formatStatus(session),
            }
          }
          case 'off': {
            await engine.setEnabled(session, false)
            return {
              kind: 'success',
              text: '已关闭当前对话的增量压缩；进行中的摘要已请求取消。主对话恢复使用 DSH 原始上下文，已有摘要仅保留供再次开启。',
            }
          }
          case 'status':
            return { kind: 'success', text: engine.formatStatus(session) }
          case 'refresh': {
            const status = engine.status(session)
            if (!status.enabled) return { kind: 'error', text: '当前对话尚未开启增量压缩；请先运行 /ctxpack on。' }
            engine.kick(session, { force: true })
            return {
              kind: 'success',
              text: status.running
                ? '当前后台压缩结束后会再执行一次增量更新；整个过程不会阻塞主对话。'
                : '已安排一次后台增量压缩；不会阻塞主对话，用 /ctxpack status 查看结果。',
            }
          }
          case 'reset': {
            await engine.reset(session)
            return {
              kind: 'success',
              text: engine.status(session).enabled
                ? '已丢弃旧摘要，并安排后台从头重建；重建完成前主对话使用 DSH 原始上下文。'
                : '已丢弃旧摘要；当前对话未开启增量压缩。',
            }
          }
          case 'project': {
            const sub = tokens[1] || 'status'
            if (sub === 'status') {
              return { kind: 'success', text: formatProjectStatus(engine.projectStatus(session)) }
            }
            if (sub === 'show') {
              const project = engine.projectStatus(session)
              if (!project.enabled || !project.available) {
                return { kind: 'error', text: formatProjectStatus(project, true) }
              }
              if (!project.indexReady) {
                return { kind: 'error', text: `${formatProjectStatus(project)}\n\n项目区索引尚未生成，请稍后再试。` }
              }
              return { kind: 'success', text: formatProjectStatus(project, true) }
            }
            if (sub === 'refresh') {
              const result = engine.refreshProjectIndex(session)
              if (!result.ok) return { kind: 'error', text: `无法刷新项目区索引：${result.reason}` }
              return {
                kind: 'success',
                text: `已请求后台刷新项目区索引（范围：${result.scopeRoot}）。不会阻塞主对话；完成后后续后台压缩会自动使用新索引，用 /ctxpack project 查看进度。`,
              }
            }
            return { kind: 'error', text: USAGE }
          }
          case 'memory': {
            const sub = tokens[1] || 'show'
            if (sub !== 'show' && sub !== 'status') return { kind: 'error', text: USAGE }
            const text = engine.memoryText(session)
            const memory = engine.memoryStatus(session)
            return { kind: memory.enabled && memory.ready ? 'success' : 'error', text }
          }
          default:
            return { kind: 'error', text: USAGE }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { kind: 'error', text: `增量压缩操作失败：${message}` }
      }
    },
  }), 'incremental-context-compress command')
}
