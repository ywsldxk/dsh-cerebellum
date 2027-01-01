/**
 * Asynchronous, per-conversation rolling compression engine (0.8.1).
 *
 * Two strictly decoupled paths:
 *   1. Main request path (synchronous, zero await):
 *      - `tail-handoff` (default): never alters leading prefix messages (keeps
 *        ~95–97% KV prefix-cache hit). Latches a frozen `<task-memory-ledger>`
 *        anchor card near DSH compaction pressure, injects pure-Markdown memory
 *        notes before DSH's trailing instruction on `purpose === 'compaction'`,
 *        and appends `<reactivated-memory>` at the safe tail on failure.
 *      - `selective-prefix` (legacy 0.6/0.7 ablation): replaces AI-selected
 *        closed `foldedIndices` in place while protecting #0 and active evidence.
 *   2. Background path (async, single-pass):
 *      - `cache-fork` (default): replays the main prefix and reasoning effort
 *        with one trailing curation directive.
 *      - `clean-incremental`: standalone tool-free prompt, also used as fallback.
 */

import {
  SUMMARY_PURPOSE,
  FORWARD_PURPOSE,
  COMPACTION_FORWARD_PURPOSE,
  buildSummaryPrompt,
  buildVerbatimPreview,
  clipSummaryForStorage,
  computeCutoff,
  conversationFingerprint,
  conversationOf,
  estimateRequestTokens,
  hasPendingToolCall,
  injectCompactionLedger,
  measureRawCoveredChars,
  measureRawIndicesChars,
  renderConversationMessage,
  rewriteMessages,
  rewriteTailHandoff,
  shouldTriggerBackground,
  snapshotMatchesConversation,
  sortToolsDeterministically,
} from './messages.js'
import { normalizeConfig } from './config.js'
import { JsonStateStore } from './store.js'
import { ProjectIndexer } from './project-index.js'
import { consumeModelTextStream } from './model-stream.js'
import {
  MEMORY_PURPOSE,
  applyLedgerPatch,
  buildCacheForkDirective,
  buildIncrementalLedgerPrompt,
  buildMemoryPlannerPrompt,
  detectConversationLanguage,
  migrateMemoryToLedger,
  parseMemoryPlan,
  renderFocusPlan,
  renderLedgerFrame,
} from './task-memory.js'

const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.9
const DEFAULT_COMPACTION_HEADROOM_TOKENS = 32768

export { consumeModelTextStream as consumeSummaryStream } from './model-stream.js'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function abortError(reason) {
  return new Error(`incremental compression aborted: ${reason}`)
}

function resolveBackgroundEffort(config, route) {
  const pref = config.backgroundReasoningEffort
  if (pref === 'off') return undefined
  if (pref === 'none') return 'off'
  if (pref === 'inherit') return route?.reasoningEffort
  return pref
}

function normalizeLoadedSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (!raw.ledger && raw.memory?.plan) {
    const migrated = migrateMemoryToLedger(raw.memory)
    if (migrated) return { ...raw, ledger: migrated }
  }
  return raw
}

export class IncrementalCompressionEngine {
  constructor({
    llm,
    config = {},
    store = null,
    logger = null,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    sessionQuery = null,
    sessionPersistence = null,
    sessions = null,
    tokenMeter = null,
    compaction = null,
  }) {
    if (llm === null || typeof llm !== 'object' || typeof llm.stream !== 'function') {
      throw new Error('IncrementalCompressionEngine requires ctx.llm')
    }
    this.llm = llm
    this.config = normalizeConfig(config)
    this.logger = logger
    this.store = store ?? new JsonStateStore({ logger })
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.tokenMeter = tokenMeter
    this.compaction = compaction
    this.states = new Map()
    this.timers = new Set()
    this.modelWindows = new Map()
    this.disposed = false
    this.projects = this.config.projectIndexEnabled
      ? new ProjectIndexer({
          llm: this.llm,
          query: sessionQuery,
          persistence: sessionPersistence,
          sessions,
          store: this.store,
          config: this.config,
          logger,
          now,
          setTimer,
          clearTimer,
          isActive: (scopeKey) => {
            for (const state of this.states.values()) {
              if (state.enabled && state.session !== null && this.projects?.scopeKeyForSession(state.session) === scopeKey) {
                return true
              }
            }
            return false
          },
          onUpdated: (scopeKey) => this.#onProjectIndexUpdated(scopeKey),
        })
      : null
  }

  #ensure(sessionId) {
    let state = this.states.get(sessionId)
    if (state !== undefined) return state
    const loaded = this.store.load(sessionId)
    const snapshot = normalizeLoadedSnapshot(loaded?.snapshot ?? null)
    const draft = loaded?.draft && typeof loaded.draft === 'object' ? loaded.draft : null
    state = {
      id: sessionId,
      session: null,
      enabled: loaded === null ? this.config.enabledByDefault : loaded.enabled === true,
      snapshot,
      draft,
      generation: 0,
      scheduled: false,
      timer: null,
      running: false,
      dirty: false,
      force: false,
      controller: null,
      abortReason: null,
      promise: null,
      lastError: null,
      lastAttemptAt: null,
      lastSuccessAt: snapshot?.updatedAt ?? null,
      rewrites: 0,
      lastRewriteAt: null,
      failures: 0,
      lastMemoryError: null,
      memoryFailures: 0,
      epochCommits: Number.isInteger(snapshot?.stats?.epochCommits) ? snapshot.stats.epochCommits : 0,
      roiSkips: 0,
      toolFailureRecalls: 0,
      plannerReactivations: 0,
      userFailureRecalls: 0,
      tailInjections: 0,
      compactionInjections: 0,
      compactionCount: 0,
      kickSeq: 0,
      tailAnchorConvCount: null,
      tailAnchorText: null,
      lastWarmupRatio: null,
      didInjectRefresh: false,
      cacheForkCalls: 0,
      cacheForkFallbacks: 0,
      cacheForkToolCallAttempts: 0,
      lastMainRequest: null,
      lastPressure: null,
      peerNodesAbsorbed: Number.isInteger(snapshot?.stats?.peerNodesAbsorbed) ? snapshot.stats.peerNodesAbsorbed : 0,
      toolFailureCooldowns: new Map(),
    }
    this.states.set(sessionId, state)
    return state
  }

  #compactionThresholds(contextWindow, ledgerChars = 0) {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null
    const cfg = this.compaction?.config
    const ratio = Number.isFinite(cfg?.thresholdRatio) && cfg.thresholdRatio > 0 && cfg.thresholdRatio <= 1
      ? cfg.thresholdRatio
      : DEFAULT_COMPACTION_THRESHOLD_RATIO
    const headroom = Number.isFinite(cfg?.headroomTokens) && cfg.headroomTokens >= 0
      ? cfg.headroomTokens
      : DEFAULT_COMPACTION_HEADROOM_TOKENS
    const compactionTriggerTokens = Math.floor(Math.min(contextWindow * ratio, Math.max(0, contextWindow - headroom)))
    if (compactionTriggerTokens <= 0) return null
    const warmupTokens = Math.floor(compactionTriggerTokens * this.config.handoffWarmupRatio)
    const baseInjectTokens = Math.floor(compactionTriggerTokens * this.config.handoffInjectRatio)
    // Shift anchor injection earlier as the FINAL visible summary/ledger grows
    // (only final output text counts — reasoning tokens are never injected).
    const safeLedgerChars = Number.isFinite(ledgerChars) && ledgerChars > 0 ? Math.floor(ledgerChars) : 0
    const ledgerTokens = Math.ceil(safeLedgerChars / 3)
    const ledgerReserve = ledgerTokens * 4
    const injectTokens = Math.max(
      warmupTokens,
      Math.min(compactionTriggerTokens - Math.max(1024, ledgerTokens), baseInjectTokens - ledgerReserve),
    )
    return {
      contextWindow: Math.floor(contextWindow),
      compactionTriggerTokens,
      warmupTokens,
      baseInjectTokens,
      injectTokens,
      ledgerChars: safeLedgerChars,
      ledgerTokens,
    }
  }

  #computePressure(session, options = null, state = null) {
    let tokens = null
    let contextWindow = null
    try {
      const cp = this.tokenMeter?.contextPressure?.(session)
      if (Number.isFinite(cp?.pressureTokens) && cp.pressureTokens >= 0) tokens = Math.floor(cp.pressureTokens)
      if (Number.isFinite(cp?.contextWindow) && cp.contextWindow > 0) contextWindow = Math.floor(cp.contextWindow)
    } catch { /* optional service */ }
    if (tokens === null) {
      try {
        const m = this.tokenMeter?.measure?.(session)
        if (Number.isFinite(m?.totalTokens) && m.totalTokens >= 0) tokens = Math.floor(m.totalTokens)
      } catch { /* optional service */ }
    }
    const route = options?.provider && options?.model
      ? { provider: options.provider, model: options.model }
      : (typeof session?.requestHeader === 'function' ? session.requestHeader()?.config : null)
    if (contextWindow === null && route?.provider && route?.model) {
      const cached = this.modelWindows.get(`${route.provider}/${route.model}`)
      if (Number.isFinite(cached) && cached > 0) contextWindow = cached
    }
    if (contextWindow === null && this.config.pressureFallbackWindowTokens > 0) {
      contextWindow = this.config.pressureFallbackWindowTokens
    }
    const msgs = Array.isArray(options?.messages)
      ? options.messages
      : (state?.lastMainRequest?.messages ?? (typeof session?.deriveMessages === 'function' ? session.deriveMessages() : null))
    if (tokens === null) {
      const tools = Array.isArray(options?.tools) ? options.tools : state?.lastMainRequest?.tools
      if (Array.isArray(msgs) && msgs.length > 0) tokens = estimateRequestTokens(msgs, tools)
    }
    // Size dynamic inject margin strictly from the currently matching FINAL ledger text.
    let ledgerChars = 0
    if (state) {
      const conv = Array.isArray(msgs) ? conversationOf(msgs) : null
      const draftOk = Boolean(state.draft?.summary && (!conv || snapshotMatchesConversation(state.draft, conv)))
      const snapOk = Boolean(state.snapshot?.summary && (!conv || snapshotMatchesConversation(state.snapshot, conv)))
      const activeSummary = draftOk ? state.draft.summary : (snapOk ? state.snapshot.summary : '')
      ledgerChars = Math.min(this.config.memoryMainFocusMaxChars, String(activeSummary).length)
    }
    const thresholds = this.#compactionThresholds(contextWindow, ledgerChars)
    const pressureRatio = thresholds && tokens !== null ? tokens / thresholds.compactionTriggerTokens : null
    const info = {
      tokens,
      contextWindow: thresholds?.contextWindow ?? contextWindow,
      compactionTriggerTokens: thresholds?.compactionTriggerTokens ?? null,
      warmupTokens: thresholds?.warmupTokens ?? null,
      baseInjectTokens: thresholds?.baseInjectTokens ?? null,
      injectTokens: thresholds?.injectTokens ?? null,
      ledgerChars: thresholds?.ledgerChars ?? 0,
      ledgerTokens: thresholds?.ledgerTokens ?? 0,
      pressureRatio,
      knownWindow: thresholds !== null,
    }
    if (state) state.lastPressure = info
    return info
  }

  /** Notify the engine after DSH finishes a native compaction cycle. */
  onCompactionEnd(session) {
    if (this.disposed || !session || typeof session.id !== 'string') return
    const state = this.#ensure(session.id)
    state.session = session
    state.compactionCount += 1
    state.generation += 1
    state.draft = null
    state.tailAnchorConvCount = null
    state.tailAnchorText = null
    state.lastWarmupRatio = null
    state.didInjectRefresh = false
    state.lastMainRequest = null
    state.lastPressure = null
    state.toolFailureCooldowns.clear()
    this.#clearTimer(state)
    this.#abort(state, 'compaction-end')
    if (state.enabled) this.kick(session)
  }

  #save(state) {
    return this.store.save(state.id, {
      enabled: state.enabled,
      snapshot: state.snapshot,
      ...(state.draft ? { draft: state.draft } : {}),
    })
  }

  #clearTimer(state) {
    if (state.timer === null) return
    this.clearTimer(state.timer)
    this.timers.delete(state.timer)
    state.timer = null
    state.scheduled = false
  }

  #abort(state, reason) {
    if (state.controller !== null && !state.controller.signal.aborted) {
      state.abortReason = reason
      state.controller.abort(abortError(reason))
    }
  }

  /**
   * Main-request fast path. Purely synchronous: never starts or awaits a
   * background call.
   *  - When `options.purpose === 'compaction'` and `injectMode === 'tail-handoff'`,
   *    injects the distilled `<task-memory-ledger>` immediately before DSH's
   *    trailing compaction instruction (preserving KV cache hit ahead of it).
   *  - Captures a shallow in-memory reference of the live main request so
   *    `backgroundMode: 'cache-fork'` can replay `system + tools + exact history`.
   */
  rewriteIfReady(options) {
    if (this.disposed) return null
    const sessionId = options?.sessionId
    if (typeof sessionId !== 'string') return null
    const state = this.#ensure(sessionId)

    // Pre-compaction fusion: enrich DSH's official `purpose: 'compaction'` call directly.
    if (options?.purpose === 'compaction') {
      if (!state.enabled || this.config.injectMode !== 'tail-handoff' || !this.config.injectIntoCompaction) {
        return null
      }
      const cmpConv = conversationOf(options.messages)
      const draftOk = Boolean(state.draft?.ledger?.nodes?.length && snapshotMatchesConversation(state.draft, cmpConv))
      const snapMatches = Boolean(state.snapshot && snapshotMatchesConversation(state.snapshot, cmpConv))
      const snapLedger = snapMatches
        ? (state.snapshot.ledger?.nodes?.length ? state.snapshot.ledger : migrateMemoryToLedger(state.snapshot.memory))
        : null
      const ledger = (draftOk ? state.draft.ledger : null) ?? snapLedger ?? null
      if (!ledger || !Array.isArray(ledger.nodes) || ledger.nodes.length === 0) return null
      const language = draftOk
        ? (state.draft?.ledgerLanguage ?? state.snapshot?.ledgerLanguage)
        : state.snapshot?.ledgerLanguage
      const resolvedLang = language ?? detectConversationLanguage(cmpConv, this.config.ledgerLanguage)
      const patched = injectCompactionLedger(options.messages, ledger, {
        maxFocusChars: this.config.memoryMainFocusMaxChars,
        language: resolvedLang,
      })
      if (!patched) return null
      state.compactionInjections += 1
      return { ...options, messages: patched, purpose: COMPACTION_FORWARD_PURPOSE }
    }

    if (options?.purpose !== undefined) return null
    if (!state.enabled) return null

    const conv = conversationOf(options.messages)
    // Only capture & SHA-256 fingerprint the full live prefix when `cache-fork` is actually active.
    if (this.config.backgroundMode === 'cache-fork') {
      state.lastMainRequest = {
        provider: options.provider,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        system: options.system,
        tools: Array.isArray(options.tools) ? options.tools : undefined,
        toolHistory: options.toolHistory,
        messages: Array.isArray(options.messages) ? [...options.messages] : [],
        coveredCount: conv.length,
        fingerprint: conv.length > 0 ? conversationFingerprint(conv, conv.length) : '',
      }
    }

    const nowMs = this.now()
    const pressure = this.#computePressure(state.session, options, state)

    // 0.8.1 default: tail-handoff (0 prefix churn during normal turns; strict prefix-match gate).
    if (this.config.injectMode === 'tail-handoff') {
      const draftOk = Boolean(state.draft?.ledger?.nodes?.length && snapshotMatchesConversation(state.draft, conv))
      const snapOk = Boolean(state.snapshot?.ledger?.nodes?.length && snapshotMatchesConversation(state.snapshot, conv))
      const source = draftOk ? state.draft : (snapOk ? state.snapshot : null)
      if (!source || !this.config.memoryFocusEnabled) {
        if (state.tailAnchorConvCount !== null || state.tailAnchorText !== null) {
          state.tailAnchorConvCount = null
          state.tailAnchorText = null
        }
        return null
      }
      const nearCompaction = pressure.injectTokens !== null && pressure.tokens !== null && pressure.tokens >= pressure.injectTokens
      if (state.tailAnchorConvCount !== null && conv.length < state.tailAnchorConvCount) {
        state.tailAnchorConvCount = null
        state.tailAnchorText = null
      }
      if (nearCompaction && state.tailAnchorConvCount === null && !hasPendingToolCall(options.messages)) {
        state.tailAnchorConvCount = conv.length
      }
      const res = rewriteTailHandoff(options.messages, source, {
        injectLedger: nearCompaction || state.tailAnchorConvCount !== null,
        anchorConvCount: state.tailAnchorConvCount,
        anchorText: state.tailAnchorText,
        maxFocusChars: this.config.memoryMainFocusMaxChars,
        ledgerLanguage: this.config.ledgerLanguage,
        recentMessages: this.config.recentMessages,
        memoryOptions: {
          maxEvidenceChars: this.config.memoryEvidenceMaxChars,
          maxEvidenceMessageChars: this.config.memoryEvidenceMessageChars,
          maxEvidenceMessages: this.config.memoryEvidenceMaxMessages,
          toolFailureRecall: this.config.toolFailureRecall,
          toolFailureCooldownMs: this.config.toolFailureCooldownMs,
          cooldownMap: state.toolFailureCooldowns,
          nowMs,
          onActivation: (activation) => {
            if (activation.trigger === 'tool-failure') {
              state.toolFailureRecalls += 1
              state.toolFailureCooldowns.set('__tool_failure_any__', nowMs)
              if (activation.failureSignature) state.toolFailureCooldowns.set(activation.failureSignature, nowMs)
            } else if (activation.trigger === 'planner') {
              state.plannerReactivations += 1
            } else if (activation.trigger === 'user-failure') {
              state.userFailureRecalls += 1
            }
          },
        },
      })
      if (!res) return null
      if (res.didInjectAnchor) {
        state.tailInjections += 1
        // Freeze exact anchor bytes until compaction/end so later bg passes never bust KV cache.
        if (state.tailAnchorConvCount !== null && state.tailAnchorText === null && typeof res.anchorText === 'string') {
          state.tailAnchorText = res.anchorText
        }
        // Keep cache-fork aligned with the exact request prefix sent to the provider (including latched anchor).
        if (state.lastMainRequest && res.messages.length > 0) {
          state.lastMainRequest.prefixMessages = res.messages
        }
      }
      state.rewrites += 1
      state.lastRewriteAt = nowMs
      return { ...options, messages: res.messages, purpose: FORWARD_PURPOSE }
    }

    // Legacy 0.6/0.7 ablation mode: selective-prefix in-place folding.
    if (state.snapshot === null) return null
    const viewSnapshot = this.config.memoryFocusEnabled
      ? state.snapshot
      : { ...state.snapshot, memory: null, ledger: null }
    const messages = rewriteMessages(options.messages, viewSnapshot, this.config.summaryMaxChars, {
      maxFocusChars: this.config.memoryMainFocusMaxChars,
      maxEvidenceChars: this.config.memoryEvidenceMaxChars,
      maxEvidenceMessageChars: this.config.memoryEvidenceMessageChars,
      maxEvidenceMessages: this.config.memoryEvidenceMaxMessages,
      toolFailureRecall: this.config.toolFailureRecall,
      toolFailureCooldownMs: this.config.toolFailureCooldownMs,
      protectInitialPrompt: this.config.protectInitialPrompt,
      ledgerLanguage: this.config.ledgerLanguage,
      cooldownMap: state.toolFailureCooldowns,
      nowMs,
      onActivation: (activation) => {
        if (activation.trigger === 'tool-failure') {
          state.toolFailureRecalls += 1
          state.toolFailureCooldowns.set('__tool_failure_any__', nowMs)
          if (activation.failureSignature) {
            state.toolFailureCooldowns.set(activation.failureSignature, nowMs)
          }
        } else if (activation.trigger === 'planner') {
          state.plannerReactivations += 1
        }
      },
    })
    if (messages === null) return null
    const rewritten = { ...options, messages, purpose: FORWARD_PURPOSE }
    if (Array.isArray(options.tools)) {
      rewritten.tools = sortToolsDeterministically(options.tools)
    }
    delete rewritten.toolHistory
    state.rewrites += 1
    state.lastRewriteAt = nowMs
    return rewritten
  }

  /** Remember the latest live session and schedule non-blocking catch-up. */
  kick(session, { force = false } = {}) {
    if (this.disposed || session === null || typeof session !== 'object' || typeof session.id !== 'string') return false
    const state = this.#ensure(session.id)
    state.session = session
    if (!state.enabled) return false
    if (force) state.force = true
    state.dirty = true
    state.kickSeq += 1
    this.#schedule(state)
    this.projects?.touch(session)
    return true
  }

  #schedule(state, delayMs = 0) {
    if (this.disposed || !state.enabled || state.running || state.scheduled || state.timer !== null) return
    state.scheduled = true
    const timer = this.setTimer(() => {
      this.timers.delete(timer)
      state.timer = null
      state.scheduled = false
      if (this.disposed || !state.enabled) return
      void this.#run(state)
    }, delayMs)
    state.timer = timer
    this.timers.add(timer)
  }

  /** Persist the per-conversation switch; enabling schedules background work. */
  async setEnabled(session, enabled) {
    if (this.disposed) throw new Error('incremental compression engine is disposed')
    const state = this.#ensure(session.id)
    state.session = session
    if (enabled === true) {
      state.enabled = true
      state.lastError = null
      await this.#save(state)
      this.kick(session)
    } else {
      state.enabled = false
      state.generation += 1
      state.dirty = false
      state.force = false
      this.#clearTimer(state)
      this.#abort(state, 'disabled')
      await this.#save(state)
      const scopeKey = this.projects?.scopeKeyForSession(session)
      if (scopeKey) this.projects.cancelIfInactive(scopeKey)
    }
    return state
  }

  /** Drop both committed Epoch and draft ledger while keeping the enable flag. */
  async reset(session) {
    if (this.disposed) throw new Error('incremental compression engine is disposed')
    const state = this.#ensure(session.id)
    state.session = session
    state.generation += 1
    state.snapshot = null
    state.draft = null
    state.lastError = null
    state.lastMemoryError = null
    state.lastSuccessAt = null
    state.dirty = false
    state.force = false
    state.toolFailureCooldowns.clear()
    state.tailAnchorConvCount = null
    state.tailAnchorText = null
    state.lastWarmupRatio = null
    state.didInjectRefresh = false
    state.lastMainRequest = null
    state.lastPressure = null
    this.#clearTimer(state)
    this.#abort(state, 'reset')
    await this.#save(state)
    if (state.enabled) this.kick(session, { force: true })
    return state
  }

  /** Structured status for /ctxpack status, UI snapshot, and tests. */
  status(session) {
    const state = this.#ensure(session.id)
    state.session = session
    const messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
    const conversation = conversationOf(messages)
    const cutoff = computeCutoff(conversation, this.config.recentMessages)
    const snapshotValid = state.snapshot !== null && snapshotMatchesConversation(state.snapshot, conversation)
    const draftValid = state.draft !== null && snapshotMatchesConversation(state.draft, conversation)
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const currentRoute = header?.config?.provider && header?.config?.model
      ? `${header.config.provider}/${header.config.model}`
      : null
    const snapshotRoute = state.snapshot?.route?.provider && state.snapshot?.route?.model
      ? `${state.snapshot.route.provider}/${state.snapshot.route.model}`
      : null
    const activePlan = (snapshotValid ? (state.snapshot?.ledger ?? state.snapshot?.memory?.plan) : null)
      ?? (draftValid ? state.draft?.ledger : null)
      ?? null
    const focusNode = activePlan?.nodes?.find(node => node.id === activePlan.focus?.nodeId) ?? null
    const draftCovered = draftValid ? state.draft.coveredCount : (snapshotValid ? state.snapshot.coveredCount : 0)
    const snapSelective = snapshotValid && state.snapshot?.selectionMode === 'selective' && Array.isArray(state.snapshot?.foldedIndices)
    const foldedMessages = snapshotValid
      ? (snapSelective ? state.snapshot.foldedIndices.length : (state.snapshot?.coveredCount ?? 0))
      : 0
    const draftFoldedMessages = draftValid && Array.isArray(state.draft?.foldedIndices)
      ? state.draft.foldedIndices.length
      : foldedMessages
    const ledgerLanguage = (snapshotValid ? state.snapshot?.ledgerLanguage : null)
      ?? (draftValid ? state.draft?.ledgerLanguage : null)
      ?? detectConversationLanguage(conversation, this.config.ledgerLanguage)
    const pressure = state.lastPressure ?? this.#computePressure(session, null, state)
    return {
      enabled: state.enabled,
      running: state.running,
      scheduled: state.scheduled || state.timer !== null,
      snapshotReady: this.config.injectMode === 'tail-handoff'
        ? activePlan !== null
        : (snapshotValid && (!snapSelective || foldedMessages > 0)),
      hasSnapshot: state.snapshot !== null,
      injectMode: this.config.injectMode,
      backgroundMode: this.config.backgroundMode,
      selectionMode: this.config.selectionMode,
      ledgerLanguage,
      pressureTokens: pressure.tokens,
      contextWindow: pressure.contextWindow,
      compactionTriggerTokens: pressure.compactionTriggerTokens,
      pressureRatio: pressure.pressureRatio,
      coveredMessages: state.snapshot?.coveredCount ?? 0,
      inspectedMessages: state.snapshot?.coveredCount ?? 0,
      foldedMessages,
      draftFoldedMessages,
      keptVerbatimMessages: Math.max(0, conversation.length - foldedMessages),
      draftCoveredMessages: draftCovered,
      epochCommits: state.epochCommits,
      roiSkips: state.roiSkips,
      tailInjections: state.tailInjections,
      compactionInjections: state.compactionInjections,
      compactionCount: state.compactionCount,
      toolFailureRecalls: state.toolFailureRecalls,
      plannerReactivations: state.plannerReactivations,
      userFailureRecalls: state.userFailureRecalls,
      cacheForkCalls: state.cacheForkCalls,
      cacheForkFallbacks: state.cacheForkFallbacks,
      cacheForkToolCallAttempts: state.cacheForkToolCallAttempts,
      peerNodesAbsorbed: state.peerNodesAbsorbed,
      summaryChars: state.snapshot?.summary?.length ?? 0,
      updatedAt: state.snapshot?.updatedAt ?? null,
      snapshotRoute,
      currentRoute,
      conversationMessages: conversation.length,
      eligibleMessages: cutoff,
      rewrites: state.rewrites,
      lastRewriteAt: state.lastRewriteAt,
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError,
      failures: state.failures,
      memoryReady: activePlan !== null,
      memoryFocusId: focusNode?.id ?? null,
      memoryFocusTitle: focusNode?.title ?? null,
      memoryNodeCount: activePlan?.nodes?.length ?? 0,
      memoryReactivateNodes: [...new Set((activePlan?.reactivate ?? []).flatMap(entry => entry.nodes ?? []))],
      lastMemoryError: state.lastMemoryError,
      memoryFailures: state.memoryFailures,
      timerPending: state.timer !== null,
      promise: state.promise,
      state,
    }
  }

  formatStatus(session) {
    const s = this.status(session)
    const lines = []
    lines.push(`增量上下文压缩（0.8.1）：${s.enabled ? '已开启（仅此对话）' : '未开启'}`)
    lines.push(`后台任务：${s.running ? '正在整理' : s.scheduled ? '已安排' : '空闲'}（注入：${s.injectMode}，后台：${s.backgroundMode}，折叠：${s.selectionMode}，语言：${s.ledgerLanguage}，推理：${this.config.backgroundReasoningEffort}）`)
    if (s.pressureRatio !== null && s.compactionTriggerTokens !== null) {
      lines.push(`上下文压力：${s.pressureTokens}/${s.compactionTriggerTokens} tok（${Math.round(s.pressureRatio * 100)}%，窗口 ${s.contextWindow}）`)
    }
    if (!s.enabled) {
      lines.push('主对话当前使用 DSH 原始上下文；本插件不写入 DSH 会话日志。')
    } else if (s.injectMode === 'tail-handoff') {
      lines.push(`尾注融合：账本节点 ${s.memoryNodeCount}，尾注 ${s.tailInjections} 次，压缩前注入 ${s.compactionInjections} 次，原生压缩 ${s.compactionCount} 次`)
      lines.push(`cache-fork 调用 ${s.cacheForkCalls} 次（降级 ${s.cacheForkFallbacks}，误调工具 ${s.cacheForkToolCallAttempts}）；工具失败回源 ${s.toolFailureRecalls} 次；规划回源 ${s.plannerReactivations} 次`)
    } else if (!s.snapshotReady) {
      lines.push(s.hasSnapshot && s.selectionMode === 'selective' && s.foldedMessages === 0
        ? `已审阅 ${s.draftCoveredMessages}/${s.conversationMessages} 条，暂未判定可折叠消息（全部保留原文；ROI 跳过 ${s.roiSkips} 次）。`
        : s.hasSnapshot
          ? '已有 Epoch 快照与当前对话前缀不一致，暂不使用；后台会重建。'
          : `主对话使用原始上下文（后台草稿已审阅 ${s.draftCoveredMessages} 条，ROI 跳过 ${s.roiSkips} 次）。`)
    } else {
      lines.push(`Epoch 快照：已提交 ${s.epochCommits} 次，已审阅 ${s.inspectedMessages}/${s.conversationMessages} 条，已折叠 ${s.foldedMessages} 条（保留原文 ${s.keptVerbatimMessages} 条），账本 ${s.summaryChars} 字符`)
      lines.push(`主对话已改写 ${s.rewrites} 次；工具失败回源 ${s.toolFailureRecalls} 次；ROI 跳过 ${s.roiSkips} 次；吸收 peer 节点 ${s.peerNodesAbsorbed} 个`)
    }
    lines.push(`当前 DSH 路由：${s.currentRoute ?? '尚未记录'}（自动继承）`)
    const project = this.projects?.statusFor(session)
    if (project?.enabled) {
      if (!project.available) {
        lines.push(`项目区索引：不可用（${project.reason ?? '服务不可用'}）`)
      } else {
        const stateLabel = project.running ? '后台构建中' : project.indexReady ? '已就绪' : '尚未生成'
        lines.push(`项目区索引：${stateLabel}`)
      }
    }
    if (s.memoryReady) {
      lines.push(`任务账本：${s.memoryNodeCount} 个节点，当前焦点「${s.memoryFocusTitle ?? s.memoryFocusId}」`)
    }
    if (s.lastError) lines.push(`上次失败：${s.lastError}`)
    return lines.join('\n')
  }

  projectStatus(session) {
    return this.projects?.statusFor(session) ?? { enabled: false }
  }

  projectText(session) {
    return this.projects?.latestForPrompt(session) ?? null
  }

  memoryStatus(session) {
    const state = this.#ensure(session.id)
    state.session = session
    const messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
    const conversation = conversationOf(messages)
    const valid = state.snapshot !== null && snapshotMatchesConversation(state.snapshot, conversation)
    const draftValid = state.draft !== null && snapshotMatchesConversation(state.draft, conversation)
    const ledger = (valid ? state.snapshot?.ledger : null) ?? (draftValid ? state.draft?.ledger : null) ?? null
    const legacyMemory = valid ? state.snapshot?.memory ?? null : null
    const plan = ledger ?? legacyMemory?.plan ?? null
    const savedPlan = plan === null
      ? (state.snapshot?.ledger ?? state.snapshot?.memory?.plan ?? null)
      : null
    const ledgerLanguage = (valid ? state.snapshot?.ledgerLanguage : null)
      ?? (draftValid ? state.draft?.ledgerLanguage : null)
      ?? null
    return {
      enabled: this.config.memoryFocusEnabled,
      ready: plan !== null,
      isStale: plan === null && savedPlan !== null,
      plan,
      savedPlan,
      savedCoveredCount: savedPlan !== null ? (state.snapshot?.coveredCount ?? state.snapshot?.memory?.coveredCount ?? 0) : 0,
      savedUpdatedAt: savedPlan !== null ? (state.snapshot?.updatedAt ?? state.snapshot?.memory?.updatedAt ?? null) : null,
      ledgerLanguage,
      coveredCount: ledger
        ? (valid && state.snapshot?.ledger ? state.snapshot.coveredCount : state.draft?.coveredCount ?? 0)
        : (legacyMemory?.coveredCount ?? 0),
      updatedAt: ledger
        ? (valid && state.snapshot?.ledger ? state.snapshot.updatedAt : state.draft?.updatedAt ?? null)
        : (legacyMemory?.updatedAt ?? null),
      lastError: state.lastMemoryError,
      failures: state.memoryFailures,
    }
  }

  memoryText(session) {
    const memory = this.memoryStatus(session)
    if (!memory.enabled) return '任务记忆已关闭（memoryFocusEnabled=false）。'
    if (!memory.ready || memory.plan === null) {
      return `任务记忆尚未生成。${memory.lastError ? `\n上次错误：${memory.lastError}` : ''}\n需要先开启对话并完成至少一次后台账本更新。`
    }
    if (memory.plan.version === 2) {
      const lang = memory.ledgerLanguage ?? undefined
      return [
        `任务账本 v2：${memory.plan.nodes.length} 个节点；已审阅 ${memory.coveredCount} 条对话消息`,
        '',
        renderLedgerFrame(memory.plan, this.config.memoryMainFocusMaxChars, lang ? { language: lang } : {}),
      ].join('\n')
    }
    return [
      `任务记忆：${memory.plan.nodes.length} 个节点；覆盖 ${memory.coveredCount} 条对话消息；${new Date(memory.updatedAt).toLocaleString()} 更新`,
      `主线目标：${memory.plan.goal}`,
      '',
      renderFocusPlan(memory.plan, this.config.memoryPromptMaxChars),
    ].join('\n')
  }

  refreshProjectIndex(session) {
    if (this.projects === null) return { ok: false, reason: '项目区索引已关闭' }
    const scope = this.projects.scopeForSession(session)
    if (scope === null) return { ok: false, reason: '当前会话没有工作区 cwd，无法确定项目区' }
    if (typeof this.projects.query?.listSessions !== 'function') {
      return { ok: false, reason: '缺少 sessionQuery 服务' }
    }
    void this.projects.refresh(session).catch(() => {})
    return { ok: true, scopeRoot: scope.root }
  }

  #onProjectIndexUpdated(scopeKey) {
    if (this.disposed || this.projects === null) return
    for (const state of this.states.values()) {
      if (!state.enabled || state.session === null || state.running || state.scheduled || state.timer !== null) continue
      if (this.projects.scopeKeyForSession(state.session) !== scopeKey) continue
      if (this.config.backgroundTwoPass) state.force = true
      state.dirty = true
      this.#schedule(state)
    }
  }

  async #run(state) {
    if (this.disposed || !state.enabled || state.running) return { kind: 'skipped' }
    state.running = true
    state.dirty = false
    const runKickSeq = state.kickSeq
    let retryDelayMs = 0
    const force = state.force
    state.force = false
    const generation = state.generation
    const controller = new AbortController()
    state.controller = controller
    state.abortReason = null
    state.lastAttemptAt = this.now()
    let timeoutSignal = null

    const work = (async () => {
      try {
        const session = state.session
        if (session === null || typeof session.deriveMessages !== 'function') {
          throw new Error('当前会话不可用')
        }
        const messages = session.deriveMessages()
        const conversation = conversationOf(messages)
        const cutoff = computeCutoff(conversation, this.config.recentMessages)
        if (cutoff <= 0) return { kind: 'noop', reason: 'not-enough-history' }

        const baseSnap = snapshotMatchesConversation(state.snapshot, conversation) ? state.snapshot : null
        const baseDraft = snapshotMatchesConversation(state.draft, conversation) ? state.draft : null
        // Invariant #4: if surface diverged from committed snapshot, discard stale draft too.
        if (state.snapshot !== null && baseSnap === null) {
          state.draft = null
        }
        const activeBase = baseDraft ?? baseSnap
        const covered = activeBase === null ? 0 : activeBase.coveredCount
        const available = cutoff - covered
        const contextOnlyLegacy = this.config.backgroundTwoPass && available <= 0 && force && baseSnap !== null
        if (available <= 0 && !contextOnlyLegacy) {
          // If a draft exists ahead of committed and force is requested, allow promoting it.
          const draftFoldChanged = baseDraft && JSON.stringify(baseDraft.foldedIndices ?? []) !== JSON.stringify(baseSnap?.foldedIndices ?? [])
          if (force && baseDraft && (!baseSnap || baseDraft.coveredCount > baseSnap.coveredCount || draftFoldChanged)) {
            return await this.#tryCommitEpoch(state, conversation, baseDraft, { force: true, phaseClosed: false })
          }
          return { kind: 'noop', reason: 'already-covered' }
        }

        // Resolve model metadata first so adaptive pressure gating has contextWindow on turn 1.
        const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
        const route = header?.config
        if (route?.provider === undefined || route?.provider === '' || route?.model === undefined || route?.model === '') {
          throw new Error('当前会话尚无已记录的 provider/model 路由，无法继承 DSH 模型配置')
        }

        let info
        try {
          info = await this.llm.resolveModelInfo?.(route.provider, route.model, controller.signal)
          const cw = info?.context?.contextWindow ?? info?.contextWindow
          if (Number.isFinite(cw) && cw > 0) this.modelWindows.set(`${route.provider}/${route.model}`, Math.floor(cw))
        } catch (error) {
          if (controller.signal.aborted) throw error
        }
        if (controller.signal.aborted) throw abortError(state.abortReason ?? 'cancelled')

        // In tail-handoff mode, stay asleep below warmup and milestone-throttle refreshes
        // (1st at warmupRatio, 1 forced refresh at injectRatio, then >= handoffRefreshMinRatioDelta).
        const prePressure = this.#computePressure(session, null, state)
        const tailHandoffMode = this.config.injectMode === 'tail-handoff'
        if (tailHandoffMode && prePressure.knownWindow && prePressure.tokens !== null) {
          if (prePressure.tokens < prePressure.warmupTokens) {
            state.lastWarmupRatio = null
            state.didInjectRefresh = false
            if (!force) return { kind: 'noop', reason: 'below-pressure-warmup' }
          } else if (!force && prePressure.pressureRatio !== null) {
            const enteringInject = prePressure.injectTokens !== null && prePressure.tokens >= prePressure.injectTokens && !state.didInjectRefresh
            if (
              state.lastWarmupRatio !== null
              && !enteringInject
              && (prePressure.pressureRatio - state.lastWarmupRatio) < this.config.handoffRefreshMinRatioDelta
            ) {
              return { kind: 'noop', reason: 'handoff-throttled' }
            }
          }
        }

        const fork = this.config.backgroundMode === 'cache-fork' ? state.lastMainRequest : null
        const canCacheFork = Boolean(
          fork
          && fork.provider === route.provider
          && fork.model === route.model
          && Array.isArray(fork.messages)
          && fork.messages.length > 0
          && fork.coveredCount > 0
          && conversation.length >= fork.coveredCount
          && conversationFingerprint(conversation, fork.coveredCount) === fork.fingerprint,
        )

        const fastFork = canCacheFork && !this.config.backgroundTwoPass
        let end = covered
        let transcript = ''
        let plannerTranscript = ''
        let inputChars = 0
        if (fastFork && fork.coveredCount > covered) {
          end = Math.min(cutoff, fork.coveredCount)
          inputChars = Math.max(0, measureRawCoveredChars(conversation, end) - measureRawCoveredChars(conversation, covered))
        }
        const loopStart = end
        const effectiveMaxInputChars = tailHandoffMode && this.config.backgroundMode === 'clean-incremental'
          ? Math.max(this.config.maxInputChars, 160000)
          : this.config.maxInputChars
        while (end < cutoff) {
          let rendered = renderConversationMessage(conversation[end], this.config.maxCharsPerMessage)
          if (rendered.length === 0) rendered = '[该消息没有可见文本或仅含隐藏推理]'
          const separator = transcript.length > 0 ? '\n\n' : ''
          const plannerSeparator = plannerTranscript.length > 0 ? '\n\n' : ''
          const addition = separator.length + rendered.length
          if (end > loopStart && inputChars + addition > effectiveMaxInputChars) break
          transcript += separator + rendered
          plannerTranscript += `${plannerSeparator}[#${end}] ${rendered}`
          inputChars += addition
          end += 1
        }
        if (end <= covered && !contextOnlyLegacy) return { kind: 'noop', reason: 'empty-batch' }
        if (!contextOnlyLegacy && !shouldTriggerBackground(available, inputChars, this.config, force)) {
          return { kind: 'noop', reason: 'below-trigger' }
        }

        const headerMax = Number.isFinite(route.maxTokens) && route.maxTokens > 0 ? route.maxTokens : undefined
        const modelDefault = Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : undefined
        const capFor = (cap) => Math.max(64, Math.min(cap, headerMax ?? modelDefault ?? cap))
        const bgEffort = resolveBackgroundEffort(this.config, route)

        // Two-pass legacy mode (for explicit A/B ablation against 0.4.0 style).
        if (this.config.backgroundTwoPass) {
          return await this.#runLegacyTwoPass({
            state, session, conversation, baseSnap, covered, end, cutoff,
            transcript, plannerTranscript, inputChars, route, capFor, bgEffort,
            controller, generation,
          })
        }

        // Replay the main prefix when available, or build a standalone curator prompt.
        const isSelective = this.config.injectMode !== 'tail-handoff' && this.config.selectionMode === 'selective'
        const language = detectConversationLanguage(conversation, this.config.ledgerLanguage)
        const baseLedger = activeBase?.ledger ?? migrateMemoryToLedger(activeBase?.memory) ?? null
        const baseFoldedIndices = Array.isArray(activeBase?.foldedIndices) ? activeBase.foldedIndices : []
        const baseFoldedNodeByIndex = activeBase?.foldedNodeByIndex && typeof activeBase.foldedNodeByIndex === 'object'
          ? activeBase.foldedNodeByIndex
          : {}
        const verbatimPreview = isSelective && covered > 0
          ? buildVerbatimPreview(conversation, covered, baseFoldedIndices, { language })
          : ''
        const peerCandidates = this.projects
          ? this.projects.latestCandidatesForPrompt(session, baseLedger, this.config.projectMaxPeerCandidates)
          : []

        timeoutSignal = AbortSignal.timeout(this.config.timeoutMs)
        const callSignal = AbortSignal.any([controller.signal, timeoutSignal])
        let reqOptions
        let usedCacheFork = false
        if (canCacheFork) {
          usedCacheFork = true
          state.cacheForkCalls += 1
          const forkMsgs = Array.isArray(fork.prefixMessages) ? fork.prefixMessages : fork.messages
          // When newer messages arrived after the last main request, append only those
          // compact rendered lines inside the directive so the warm prefix stays byte-identical.
          let tailDelta = ''
          if (end > fork.coveredCount) {
            const parts = []
            for (let i = fork.coveredCount; i < end; i += 1) {
              const r = renderConversationMessage(conversation[i], this.config.maxCharsPerMessage)
              if (r) parts.push(`[#${i}] ${r}`)
            }
            if (parts.length > 0) tailDelta = `\n<new-messages>\n${parts.join('\n\n')}\n</new-messages>`
          }
          const directive = buildCacheForkDirective({
            currentLedger: baseLedger,
            coveredCount: end,
            peerCandidates,
            language,
            selectionMode: this.config.selectionMode,
            foldedIndices: baseFoldedIndices,
            protectInitialPrompt: this.config.protectInitialPrompt,
            injectMode: this.config.injectMode,
          }) + tailDelta
          const forkHasSystem = forkMsgs.some(m => m?.role === 'system')
          reqOptions = {
            provider: route.provider,
            model: route.model,
            // Effort can change how the provider renders historical reasoning in the prefix.
            ...(fork.reasoningEffort === undefined ? {} : { reasoningEffort: fork.reasoningEffort }),
            ...(route.temperature === undefined ? {} : { temperature: route.temperature }),
            maxTokens: capFor(this.config.backgroundMaxTokens),
            ...(!forkHasSystem && fork.system !== undefined ? { system: fork.system } : {}),
            ...(fork.tools !== undefined ? { tools: [...fork.tools] } : {}),
            ...(fork.toolHistory !== undefined ? { toolHistory: fork.toolHistory } : {}),
            messages: [...forkMsgs, { role: 'user', content: [{ type: 'text', text: directive }] }],
            sessionId: session.id,
            purpose: SUMMARY_PURPOSE,
            signal: callSignal,
          }
        } else {
          if (this.config.backgroundMode === 'cache-fork') state.cacheForkFallbacks += 1
          const prompt = buildIncrementalLedgerPrompt({
            currentLedger: baseLedger,
            transcript: plannerTranscript,
            coveredCount: end,
            peerCandidates,
            language,
            selectionMode: this.config.selectionMode,
            foldedIndices: baseFoldedIndices,
            verbatimPreview,
            protectInitialPrompt: this.config.protectInitialPrompt,
            injectMode: this.config.injectMode,
          })
          reqOptions = {
            provider: route.provider,
            model: route.model,
            ...(bgEffort === undefined ? {} : { reasoningEffort: bgEffort }),
            ...(route.temperature === undefined ? {} : { temperature: route.temperature }),
            maxTokens: capFor(this.config.backgroundMaxTokens),
            system: prompt.system,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
            sessionId: session.id,
            purpose: SUMMARY_PURPOSE,
            signal: callSignal,
          }
        }

        let result
        try {
          result = await consumeModelTextStream(this.llm.stream(reqOptions), callSignal)
          if (usedCacheFork && result.toolCallCount > 0) state.cacheForkToolCallAttempts += result.toolCallCount
        } catch (err) {
          if (usedCacheFork && Number.isInteger(err?.toolCallCount) && err.toolCallCount > 0) {
            state.cacheForkToolCallAttempts += err.toolCallCount
          }
          throw err
        }
        if (timeoutSignal.aborted) {
          state.abortReason = 'timeout'
          throw abortError('timeout')
        }
        if (this.disposed || !state.enabled || state.generation !== generation || controller.signal.aborted) {
          throw abortError(this.disposed ? 'disposed' : state.abortReason ?? 'state-changed')
        }

        const patched = applyLedgerPatch(baseLedger, result.text, {
          maxCovered: end,
          maxNodes: this.config.memoryMaxNodes,
          maxNodeChars: this.config.memoryNodeMaxChars,
          previousFoldedIndices: isSelective ? baseFoldedIndices : [],
          previousFoldedNodeByIndex: isSelective ? baseFoldedNodeByIndex : {},
          protectInitialPrompt: this.config.protectInitialPrompt,
        })

        // Verify prefix still exists before storing draft/committing.
        const currentConversation = conversationOf(session.deriveMessages())
        const fingerprint = conversationFingerprint(conversation, end)
        if (currentConversation.length < end || conversationFingerprint(currentConversation, end) !== fingerprint) {
          state.dirty = true
          return { kind: 'discarded', reason: 'surface-changed' }
        }

        state.peerNodesAbsorbed += patched.peerNodesAbsorbed
        const renderedText = renderLedgerFrame(patched.ledger, this.config.memoryMainFocusMaxChars, { language })
        const draft = {
          selectionMode: this.config.selectionMode,
          protectInitialPrompt: this.config.protectInitialPrompt,
          ledgerLanguage: language,
          ...(isSelective ? { foldedIndices: patched.foldedIndices, foldedNodeByIndex: patched.foldedNodeByIndex, unfoldedCount: patched.unfoldedCount } : {}),
          ledger: patched.ledger,
          summary: renderedText,
          coveredCount: end,
          fingerprint,
          updatedAt: this.now(),
          route: { provider: route.provider, model: route.model },
          pendingPhaseCommit: patched.phaseClosed || Boolean(baseDraft?.pendingPhaseCommit),
          stats: {
            calls: (activeBase?.stats?.calls ?? 0) + 1,
            inputChars: (activeBase?.stats?.inputChars ?? 0) + inputChars,
            summaryChars: renderedText.length,
            memoryPlannerCalls: (activeBase?.stats?.memoryPlannerCalls ?? 0) + 1,
            memoryNodes: patched.ledger.nodes.length,
            foldedCount: patched.foldedCount,
            inspectedMessages: end,
            foldedMessages: tailHandoffMode ? 0 : (isSelective ? patched.foldedIndices.length : end),
            ledgerLanguage: language,
            peerNodesAbsorbed: state.peerNodesAbsorbed,
            ...(result.usage === undefined ? {} : { usage: result.usage }),
          },
        }
        state.draft = draft
        state.lastMemoryError = null
        state.lastError = null
        if (tailHandoffMode && end >= cutoff && prePressure.pressureRatio !== null) {
          state.lastWarmupRatio = prePressure.pressureRatio
          if (prePressure.injectTokens !== null && prePressure.tokens !== null && prePressure.tokens >= prePressure.injectTokens) {
            state.didInjectRefresh = true
          }
        }
        if (end < cutoff) state.dirty = true

        const commitRes = await this.#tryCommitEpoch(state, conversation, draft, {
          force,
          phaseClosed: draft.pendingPhaseCommit,
          usage: result.usage,
          added: end - covered,
        })
        return commitRes
      } catch (error) {
        const timedOut = timeoutSignal !== null && timeoutSignal.aborted && !controller.signal.aborted
        if (timedOut && !this.disposed && state.generation === generation) {
          state.lastError = `后台整理超时（${this.config.timeoutMs} ms），本次结果已丢弃`
          state.failures += 1
          if (state.kickSeq > runKickSeq) {
            state.dirty = true
            retryDelayMs = 50
          } else {
            state.dirty = false
          }
          this.logger?.warn?.(`incremental-context-compress: ${state.lastError}`)
          return { kind: 'timeout', error: state.lastError }
        }
        const reason = state.abortReason
        if (this.disposed || controller.signal.aborted || state.generation !== generation) {
          if (reason === 'timeout' && !this.disposed) {
            state.lastError = `后台整理超时（${this.config.timeoutMs} ms），本次结果已丢弃`
            state.failures += 1
            if (state.kickSeq > runKickSeq) {
              state.dirty = true
              retryDelayMs = 50
            }
            return { kind: 'timeout', error: state.lastError }
          }
          return { kind: 'aborted', reason: reason ?? 'cancelled' }
        }
        state.lastError = messageOf(error)
        state.lastMemoryError = state.lastError
        state.failures += 1
        state.memoryFailures += 1
        if (state.kickSeq > runKickSeq) {
          state.dirty = true
          retryDelayMs = 50
        } else {
          state.dirty = false
        }
        this.logger?.warn?.(`incremental-context-compress: background update failed for ${state.id}: ${state.lastError}`)
        return { kind: 'error', error: state.lastError }
      } finally {
        state.running = false
        state.controller = null
        state.abortReason = null
        state.promise = null
        if (state.dirty && state.enabled && !this.disposed) {
          this.#schedule(state, retryDelayMs)
        }
      }
    })()

    state.promise = work
    if (!state.running) state.promise = null
    return work
  }

  async #tryCommitEpoch(state, conversation, draft, { force = false, phaseClosed = false, usage, added = 0 } = {}) {
    const prevCommitted = snapshotMatchesConversation(state.snapshot, conversation) ? state.snapshot : null
    const prevCovered = prevCommitted?.coveredCount ?? 0
    const uncommittedMsgs = draft.coveredCount - prevCovered
    const isSelective = draft.selectionMode === 'selective' && Array.isArray(draft.foldedIndices)
    const hasReactivate = Array.isArray(draft.ledger?.reactivate) && draft.ledger.reactivate.length > 0

    let rawTotal
    let rawDelta
    let didUnfold = false
    let prevFoldedCount = 0
    let nextFoldedCount = draft.coveredCount
    if (isSelective) {
      const prevFolded = Array.isArray(prevCommitted?.foldedIndices) ? prevCommitted.foldedIndices : []
      const nextFolded = draft.foldedIndices
      prevFoldedCount = prevFolded.length
      nextFoldedCount = nextFolded.length
      const prevFoldSet = new Set(prevFolded)
      const nextFoldSet = new Set(nextFolded)
      const newlyFolded = nextFolded.filter(idx => !prevFoldSet.has(idx))
      didUnfold = (draft.unfoldedCount ?? 0) > 0 || prevFolded.some(idx => !nextFoldSet.has(idx))
      rawTotal = measureRawIndicesChars(conversation, nextFolded)
      rawDelta = measureRawIndicesChars(conversation, newlyFolded)
      // Default is KEEP: when AI folded zero messages and nothing was previously folded,
      // persist only the draft cursor and keep the main prompt 100% untouched (no ROI skip).
      if (nextFoldedCount === 0 && prevFoldedCount === 0) {
        draft.pendingPhaseCommit = false
        await this.#save(state)
        return { kind: 'draft', coveredCount: draft.coveredCount, foldedMessages: 0, added, epochCommitted: false }
      }
    } else {
      rawTotal = measureRawCoveredChars(conversation, draft.coveredCount)
      const rawPrev = measureRawCoveredChars(conversation, prevCovered)
      rawDelta = Math.max(0, rawTotal - rawPrev)
    }

    const isTailHandoff = this.config.injectMode === 'tail-handoff'
    if (isTailHandoff) {
      // tail-handoff never evicts prefix messages: commit the updated ledger directly
      // so both the tail anchor card and DSH's compaction hook always have fresh state.
      const hasNodes = Array.isArray(draft.ledger?.nodes) && draft.ledger.nodes.length > 0
      if (!hasNodes) {
        await this.#save(state)
        return { kind: 'draft', coveredCount: draft.coveredCount, foldedMessages: 0, added, epochCommitted: false }
      }
      state.epochCommits += 1
      draft.pendingPhaseCommit = false
      const snapshot = {
        selectionMode: draft.selectionMode ?? 'selective',
        protectInitialPrompt: draft.protectInitialPrompt !== false,
        ledgerLanguage: draft.ledgerLanguage ?? 'zh',
        summary: draft.summary,
        ledger: draft.ledger,
        coveredCount: draft.coveredCount,
        fingerprint: draft.fingerprint,
        updatedAt: draft.updatedAt,
        route: draft.route,
        stats: {
          ...draft.stats,
          epochCommits: state.epochCommits,
          rawCoveredChars: rawTotal,
          compressedChars: (draft.summary ?? '').length,
          foldedMessages: 0,
        },
        memory: {
          plan: draft.ledger,
          coveredCount: draft.coveredCount,
          updatedAt: draft.updatedAt,
          route: draft.route,
        },
      }
      state.snapshot = snapshot
      state.lastSuccessAt = snapshot.updatedAt
      await this.#save(state)
      return {
        kind: 'success',
        coveredCount: snapshot.coveredCount,
        foldedMessages: 0,
        added,
        epochCommitted: true,
        epochCommits: state.epochCommits,
        rawChars: rawTotal,
        compressedChars: (draft.summary ?? '').length,
        summary: snapshot.summary,
        usage,
      }
    }

    const wantCommit = force
      || phaseClosed
      || didUnfold
      || prevCommitted === null
      || (isSelective && prevFoldedCount === 0 && nextFoldedCount > 0)
      || hasReactivate
      || (rawDelta >= this.config.epochCommitChars && uncommittedMsgs >= this.config.epochMinIntervalMessages)

    if (!wantCommit) {
      await this.#save(state)
      return { kind: 'draft', coveredCount: draft.coveredCount, foldedMessages: nextFoldedCount, added, epochCommitted: false }
    }

    const compressedChars = (draft.summary ?? '').length
    const roiOk = hasReactivate || didUnfold || (isSelective && nextFoldedCount === 0) || rawTotal <= 0 || compressedChars < rawTotal * this.config.roiMaxRatio
    if (!roiOk) {
      state.roiSkips += 1
      await this.#save(state)
      this.logger?.info?.(
        `incremental-context-compress: ROI skip for ${state.id}: ledger=${compressedChars} >= ${rawTotal} * ${this.config.roiMaxRatio}`,
      )
      return { kind: 'roi-skip', coveredCount: draft.coveredCount, foldedMessages: nextFoldedCount, rawChars: rawTotal, compressedChars, epochCommitted: false }
    }

    state.epochCommits += 1
    draft.pendingPhaseCommit = false
    const snapshot = {
      selectionMode: draft.selectionMode ?? 'prefix',
      protectInitialPrompt: draft.protectInitialPrompt !== false,
      ledgerLanguage: draft.ledgerLanguage ?? 'zh',
      ...(isSelective ? { foldedIndices: draft.foldedIndices, foldedNodeByIndex: draft.foldedNodeByIndex ?? {} } : {}),
      summary: draft.summary,
      ledger: draft.ledger,
      coveredCount: draft.coveredCount,
      fingerprint: draft.fingerprint,
      updatedAt: draft.updatedAt,
      route: draft.route,
      stats: {
        ...draft.stats,
        epochCommits: state.epochCommits,
        rawCoveredChars: rawTotal,
        compressedChars,
        foldedMessages: nextFoldedCount,
      },
      memory: {
        plan: draft.ledger,
        coveredCount: draft.coveredCount,
        updatedAt: draft.updatedAt,
        route: draft.route,
      },
    }
    state.snapshot = snapshot
    state.lastSuccessAt = snapshot.updatedAt
    await this.#save(state)
    return {
      kind: 'success',
      coveredCount: snapshot.coveredCount,
      foldedMessages: nextFoldedCount,
      added,
      epochCommitted: true,
      epochCommits: state.epochCommits,
      rawChars: rawTotal,
      compressedChars,
      summary: snapshot.summary,
      usage,
    }
  }

  async #runLegacyTwoPass({
    state, session, conversation, baseSnap, covered, end, cutoff,
    transcript, plannerTranscript, inputChars, route, capFor, bgEffort,
    controller, generation,
  }) {
    if (this.projects !== null) {
      try {
        await this.projects.ensureForCompression(session, controller.signal)
      } catch (error) {
        if (controller.signal.aborted || this.disposed || state.generation !== generation) throw error
      }
    }
    const projectIndex = this.projects ? this.projects.latestForPrompt(session) : null
    if (end <= covered) {
      if (projectIndex === null) return { kind: 'noop', reason: 'no-new-messages-or-project-context' }
      transcript = '[系统说明：本次没有新的对话消息；项目区索引已更新。请根据最新项目区索引刷新已有摘要中的相关项目背景与进度；保留当前对话事实，不要虚构新进展。]'
    }
    let memory = baseSnap?.memory ?? null
    let memoryPlanned = false
    if (this.config.memoryFocusEnabled && end > covered) {
      try {
        const plannerPrompt = buildMemoryPlannerPrompt({
          previousMemory: baseSnap?.memory ?? null,
          previousSummary: baseSnap?.summary ?? '',
          transcript: plannerTranscript,
          coveredCount: end,
        })
        const pTimeout = AbortSignal.timeout(this.config.timeoutMs)
        const pSignal = AbortSignal.any([controller.signal, pTimeout])
        const pRes = await consumeModelTextStream(this.llm.stream({
          provider: route.provider,
          model: route.model,
          ...(bgEffort === undefined ? {} : { reasoningEffort: bgEffort }),
          ...(route.temperature === undefined ? {} : { temperature: route.temperature }),
          maxTokens: capFor(this.config.memoryPlanMaxTokens),
          system: plannerPrompt.system,
          messages: [{ role: 'user', content: [{ type: 'text', text: plannerPrompt.user }] }],
          sessionId: session.id,
          purpose: MEMORY_PURPOSE,
          signal: pSignal,
        }), pSignal)
        if (pTimeout.aborted && !controller.signal.aborted) throw new Error(`任务记忆规划超时（${this.config.timeoutMs} ms）`)
        const plan = parseMemoryPlan(pRes.text, {
          maxCovered: end,
          maxNodes: this.config.memoryMaxNodes,
          maxNodeChars: this.config.memoryNodeMaxChars,
        })
        memory = { plan, coveredCount: end, updatedAt: this.now(), route: { provider: route.provider, model: route.model } }
        memoryPlanned = true
        state.lastMemoryError = null
      } catch (error) {
        if (controller.signal.aborted || this.disposed || state.generation !== generation) throw error
        state.lastMemoryError = `任务记忆规划失败：${messageOf(error)}`
        state.memoryFailures += 1
      }
    }
    const focusPlan = this.config.memoryFocusEnabled && memory?.plan
      ? renderFocusPlan(memory.plan, this.config.memoryPromptMaxChars)
      : null
    const prompt = buildSummaryPrompt(baseSnap?.summary ?? '', transcript, projectIndex, focusPlan)
    const sTimeout = AbortSignal.timeout(this.config.timeoutMs)
    const sSignal = AbortSignal.any([controller.signal, sTimeout])
    const result = await consumeModelTextStream(this.llm.stream({
      provider: route.provider,
      model: route.model,
      ...(bgEffort === undefined ? {} : { reasoningEffort: bgEffort }),
      ...(route.temperature === undefined ? {} : { temperature: route.temperature }),
      maxTokens: capFor(this.config.summaryMaxTokens),
      system: prompt.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
      sessionId: session.id,
      purpose: SUMMARY_PURPOSE,
      signal: sSignal,
    }), sSignal)
    if (sTimeout.aborted) {
      state.abortReason = 'timeout'
      throw abortError('timeout')
    }
    const summary = clipSummaryForStorage(result.text, this.config.summaryMaxChars)
    if (summary.length === 0) throw new Error('摘要整理后为空')
    const currentConversation = conversationOf(session.deriveMessages())
    const fingerprint = conversationFingerprint(conversation, end)
    if (currentConversation.length < end || conversationFingerprint(currentConversation, end) !== fingerprint) {
      state.dirty = true
      return { kind: 'discarded', reason: 'surface-changed' }
    }
    state.epochCommits += 1
    const snapshot = {
      summary,
      coveredCount: end,
      fingerprint,
      updatedAt: this.now(),
      route: { provider: route.provider, model: route.model },
      stats: {
        calls: (baseSnap?.stats?.calls ?? 0) + 1,
        inputChars: (baseSnap?.stats?.inputChars ?? 0) + inputChars,
        summaryChars: summary.length,
        memoryPlannerCalls: (baseSnap?.stats?.memoryPlannerCalls ?? 0) + (memoryPlanned ? 1 : 0),
        memoryNodes: memory?.plan?.nodes?.length ?? 0,
        epochCommits: state.epochCommits,
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      },
      memory: memory ?? null,
    }
    state.snapshot = snapshot
    state.lastSuccessAt = snapshot.updatedAt
    state.lastError = null
    if (end < cutoff) state.dirty = true
    await this.#save(state)
    return { kind: 'success', coveredCount: end, added: end - covered, summary, inputChars, usage: result.usage }
  }

  async settle(sessionId, maxTurns = 400) {
    for (let i = 0; i < maxTurns; i += 1) {
      const state = this.states.get(sessionId)
      if (state === undefined) return
      if (state.promise !== null) {
        await state.promise
        continue
      }
      if (state.timer !== null || state.scheduled) {
        await new Promise(resolve => setTimeout(resolve, 2))
        continue
      }
      return
    }
    throw new Error('engine did not settle')
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.states.values()) {
      this.#clearTimer(state)
      state.dirty = false
      this.#abort(state, 'disposed')
    }
    this.timers.clear()
    this.projects?.dispose()
  }
}
