import { DEFAULTS } from './config.js'

/**
 * Read-only, owner-only projection for the Web Client visualization.
 *
 * The normal `/ctxpack` command plane logs command/run + command/done for every
 * invocation. Polling that plane from a widget would add noise to the session
 * log, so the UI reads this bounded GET projection instead. The projection
 * contains only derived compression/memory/project status; it never contains
 * raw conversation messages, credentials, provider headers, or the full
 * project-index text.
 */

export const PLUGIN_VERSION = '0.8.1'
export const UI_SNAPSHOT_SCHEMA = 'ctxpack.ui.v1'
export const UI_SNAPSHOT_PATH = '/ctxpack/ui/snapshot'
export const UI_PROJECT_PREVIEW_CHARS = 600

function iso(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  if (typeof value === 'string' && value.length <= 64) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return null
}

function text(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

function stringList(value, limit, maxItems) {
  if (!Array.isArray(value)) return []
  return value.slice(0, maxItems).map(item => text(item, limit)).filter(Boolean)
}

function projectRoute(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = text(value.provider, 120)
  const model = text(value.model, 180)
  return provider || model ? { provider: provider || null, model: model || null } : null
}

function memorySnapshot(engine, session, status) {
  const memory = engine.memoryStatus(session)
  const isStale = memory.isStale === true && memory.plan === null && memory.savedPlan !== null
  const plan = memory.plan ?? (isStale ? memory.savedPlan : null)
  const nodes = Array.isArray(plan?.nodes)
    ? plan.nodes.slice(0, 48).map(node => ({
      id: text(node.id, 64),
      title: text(node.title, 180),
      kind: text(node.kind, 32),
      role: text(node.role, 16),
      tier: text(node.tier ?? (node.role === 'support' ? 'folded' : node.role === 'branch' ? 'parked' : 'spine'), 16),
      source: text(node.source ?? 'session', 120),
      status: text(node.status, 16),
      parentId: node.parentId === null || node.parentId === undefined ? null : text(node.parentId, 64),
      dependsOn: stringList(node.dependsOn, 64, 24),
      summary: text(node.summary, 700),
      evidence: Array.isArray(node.evidence)
        ? node.evidence.filter(index => Number.isInteger(index) && index >= 0).slice(0, 8)
        : [],
      rehydrateWhen: text(node.rehydrateWhen, 600),
    }))
    : []
  const focusId = text(plan?.focus?.nodeId, 64)
  const focus = nodes.find(node => node.id === focusId) ?? null
  return {
    configured: memory.enabled === true,
    ready: memory.ready === true && memory.plan !== null && nodes.length > 0,
    isStale: isStale && nodes.length > 0,
    coveredCount: Number.isInteger(isStale ? memory.savedCoveredCount : memory.coveredCount)
      ? (isStale ? memory.savedCoveredCount : memory.coveredCount)
      : 0,
    updatedAt: iso(isStale ? memory.savedUpdatedAt : memory.updatedAt),
    lastError: memory.lastError ? text(memory.lastError, 400) : null,
    failures: Number.isInteger(memory.failures) ? memory.failures : 0,
    goal: text(plan?.goal, 1200),
    focusId: focus?.id ?? (focusId || null),
    focusTitle: focus?.title ?? null,
    focusReason: text(plan?.focus?.reason, 800),
    nodes,
    reactivate: Array.isArray(plan?.reactivate)
      ? plan.reactivate.slice(0, 8).map(entry => ({
        nodes: stringList(entry.nodes, 64, 16),
        reason: text(entry.reason, 700),
      }))
      : [],
    rehydrateRules: Array.isArray(plan?.rehydrateRules)
      ? plan.rehydrateRules.slice(0, 20).map(entry => ({
        id: text(entry.id, 64),
        when: text(entry.when, 700),
        nodes: stringList(entry.nodes, 64, 16),
        instruction: text(entry.instruction, 700),
      }))
      : [],
    mustKeep: stringList(plan?.mustKeep, 700, 20),
    canCompress: stringList(plan?.canCompress, 700, 16),
    branchState: stringList(plan?.branchState, 700, 16),
    conditions: Array.isArray(plan?.conditions)
      ? plan.conditions.slice(0, 16).map(entry => ({
        id: text(entry?.id, 64),
        if: text(entry?.if, 260),
        because: text(entry?.because, 300),
        affects: stringList(entry?.affects, 64, 12),
        reopenWhen: text(entry?.reopenWhen, 260),
      }))
      : [],
    autoReactivateNodes: stringList(status.memoryReactivateNodes, 64, 48),
  }
}

function projectSnapshot(engine, session) {
  const project = engine.projectStatus(session) ?? { enabled: false }
  const indexText = typeof project.text === 'string' ? project.text : ''
  return {
    enabled: project.enabled === true,
    available: project.available === true,
    reason: project.reason ? text(project.reason, 400) : null,
    scopeRoot: text(project.scopeRoot, 1000) || null,
    running: project.running === true,
    waitingTimedRefresh: project.waitingTimedRefresh === true,
    indexReady: project.indexReady === true,
    updatedAt: iso(project.updatedAt),
    lastAttemptAt: iso(project.lastAttemptAt),
    sessionsTotal: Number.isInteger(project.sessionsTotal) ? project.sessionsTotal : null,
    sessionsSelected: Number.isInteger(project.sessionsSelected) ? project.sessionsSelected : null,
    sessionsSynthesized: Number.isInteger(project.sessionsSynthesized) ? project.sessionsSynthesized : null,
    sessionsIncludedInPrompt: Number.isInteger(project.sessionsIncludedInPrompt) ? project.sessionsIncludedInPrompt : null,
    sessionsOmitted: Number.isInteger(project.sessionsOmitted) ? project.sessionsOmitted : null,
    dossiersCached: Number.isInteger(project.dossiersCached) ? project.dossiersCached : 0,
    lastDossierFailures: Number.isInteger(project.lastDossierFailures) ? project.lastDossierFailures : 0,
    refreshMs: Number.isFinite(project.refreshMs) ? Math.max(0, Math.trunc(project.refreshMs)) : null,
    route: projectRoute(project.route),
    lastError: project.lastError ? text(project.lastError, 400) : null,
    preview: text(indexText, UI_PROJECT_PREVIEW_CHARS),
    previewChars: indexText.length,
    previewTruncated: indexText.length > UI_PROJECT_PREVIEW_CHARS,
  }
}

/** Build one JSON-safe snapshot. Contains no raw transcript or full project text. */
export function buildUiSnapshot(engine, session, { version = PLUGIN_VERSION, now = Date.now } = {}) {
  if (engine === null || typeof engine !== 'object') throw new Error('增量压缩引擎不可用')
  if (session === null || typeof session !== 'object' || typeof session.id !== 'string') {
    throw new Error('当前对话未打开')
  }
  const status = engine.status(session)
  const memory = memorySnapshot(engine, session, status)
  return {
    schema: UI_SNAPSHOT_SCHEMA,
    pluginVersion: version,
    generatedAt: new Date(now()).toISOString(),
    enabled: status.enabled === true,
    running: status.running === true,
    scheduled: status.scheduled === true,
    snapshotReady: status.snapshotReady === true,
    hasSnapshot: status.hasSnapshot === true,
    coveredMessages: Number.isInteger(status.coveredMessages) ? status.coveredMessages : 0,
    inspectedMessages: Number.isInteger(status.inspectedMessages) ? status.inspectedMessages : (Number.isInteger(status.coveredMessages) ? status.coveredMessages : 0),
    foldedMessages: Number.isInteger(status.foldedMessages) ? status.foldedMessages : (Number.isInteger(status.coveredMessages) ? status.coveredMessages : 0),
    keptVerbatimMessages: Number.isInteger(status.keptVerbatimMessages) ? status.keptVerbatimMessages : 0,
    selectionMode: status.selectionMode ? text(status.selectionMode, 16) : 'selective',
    injectMode: status.injectMode ? text(status.injectMode, 24) : 'tail-handoff',
    backgroundMode: status.backgroundMode ? text(status.backgroundMode, 24) : DEFAULTS.backgroundMode,
    ledgerLanguage: status.ledgerLanguage ? text(status.ledgerLanguage, 8) : null,
    pressureTokens: Number.isFinite(status.pressureTokens) ? Math.floor(status.pressureTokens) : null,
    contextWindow: Number.isFinite(status.contextWindow) ? Math.floor(status.contextWindow) : null,
    compactionTriggerTokens: Number.isFinite(status.compactionTriggerTokens) ? Math.floor(status.compactionTriggerTokens) : null,
    pressureRatio: Number.isFinite(status.pressureRatio) ? Number(status.pressureRatio.toFixed(4)) : null,
    draftCoveredMessages: Number.isInteger(status.draftCoveredMessages) ? status.draftCoveredMessages : (Number.isInteger(status.coveredMessages) ? status.coveredMessages : 0),
    epochCommits: Number.isInteger(status.epochCommits) ? status.epochCommits : 0,
    roiSkips: Number.isInteger(status.roiSkips) ? status.roiSkips : 0,
    tailInjections: Number.isInteger(status.tailInjections) ? status.tailInjections : 0,
    compactionInjections: Number.isInteger(status.compactionInjections) ? status.compactionInjections : 0,
    compactionCount: Number.isInteger(status.compactionCount) ? status.compactionCount : 0,
    toolFailureRecalls: Number.isInteger(status.toolFailureRecalls) ? status.toolFailureRecalls : 0,
    plannerReactivations: Number.isInteger(status.plannerReactivations) ? status.plannerReactivations : 0,
    userFailureRecalls: Number.isInteger(status.userFailureRecalls) ? status.userFailureRecalls : 0,
    cacheForkCalls: Number.isInteger(status.cacheForkCalls) ? status.cacheForkCalls : 0,
    cacheForkFallbacks: Number.isInteger(status.cacheForkFallbacks) ? status.cacheForkFallbacks : 0,
    cacheForkToolCallAttempts: Number.isInteger(status.cacheForkToolCallAttempts) ? status.cacheForkToolCallAttempts : 0,
    conversationMessages: Number.isInteger(status.conversationMessages) ? status.conversationMessages : 0,
    eligibleMessages: Number.isInteger(status.eligibleMessages) ? status.eligibleMessages : 0,
    summaryChars: Number.isInteger(status.summaryChars) ? status.summaryChars : 0,
    updatedAt: iso(status.updatedAt),
    snapshotRoute: status.snapshotRoute ? text(status.snapshotRoute, 400) : null,
    currentRoute: status.currentRoute ? text(status.currentRoute, 400) : null,
    rewrites: Number.isInteger(status.rewrites) ? status.rewrites : 0,
    lastRewriteAt: iso(status.lastRewriteAt),
    lastAttemptAt: iso(status.lastAttemptAt),
    lastSuccessAt: iso(status.lastSuccessAt),
    lastError: status.lastError ? text(status.lastError, 400) : null,
    failures: Number.isInteger(status.failures) ? status.failures : 0,
    memory,
    project: projectSnapshot(engine, session),
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(body)
}

/**
 * Owner-only GET endpoint registered on DSH's WebServer. The normal connection
 * authentication admits the Peer; this adds an explicit owner check because
 * the route can expose derived per-session summaries.
 */
export function registerUiSnapshotRoute(webServer, { engine, getSessions, version = PLUGIN_VERSION }) {
  if (webServer === null || typeof webServer !== 'object' || typeof webServer.register !== 'function') {
    throw new Error('WebServer.register 不可用')
  }
  return webServer.register({
    kind: 'exact',
    path: UI_SNAPSHOT_PATH,
    auth: 'required',
    handler(req, res, peer) {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return
      }
      if (req?.method !== 'GET') {
        res.setHeader('allow', 'GET')
        sendJson(res, 405, { code: 'method-not-allowed', message: 'GET only' })
        return
      }
      let sessionId
      try {
        sessionId = new URL(String(req.url ?? '/'), 'http://localhost').searchParams.get('sessionId')
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'invalid sessionId' })
        return
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
        sendJson(res, 400, { code: 'bad-request', message: 'sessionId is required' })
        return
      }
      try {
        const sessions = getSessions()
        const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
        if (session === undefined || session === null || session.id !== sessionId) {
          sendJson(res, 404, { code: 'session-not-open', message: '当前对话未打开或已关闭' })
          return
        }
        sendJson(res, 200, buildUiSnapshot(engine, session, { version }))
      } catch (error) {
        sendJson(res, 500, {
          code: 'snapshot-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    },
  })
}
