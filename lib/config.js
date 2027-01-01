/**
 * Plugin defaults and defensive normalization (0.8.1).
 *
 * The bundle deliberately has no third-party runtime dependencies: user-local
 * DSH bundles are linked from arbitrary directories, while the host owns the
 * real Config validation. Keeping the defaults here makes the engine testable
 * with plain Node as well as inside DSH.
 */

const BACKGROUND_MODES = new Set(['cache-fork', 'clean-incremental'])
const INJECT_MODES = new Set(['tail-handoff', 'selective-prefix'])
const BACKGROUND_EFFORTS = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'max', 'inherit'])
const SELECTION_MODES = new Set(['selective', 'prefix'])
const LEDGER_LANGUAGES = new Set(['auto', 'zh', 'en'])

export const DEFAULTS = Object.freeze({
  /** New conversations start disabled; /ctxpack on enables one session. */
  enabledByDefault: false,
  /**
   * Main-request injection strategy:
   *  - tail-handoff (default): never rewrite the leading prefix cache during normal turns;
   *    wake memory curator adaptively near DSH compaction pressure, anchor the ledger once
   *    at the tail + inject right before DSH's official compaction instruction, and recall
   *    folded dependencies at the tail on failure.
   *  - selective-prefix (legacy 0.6/0.7 ablation): replace AI-selected folded indices in place.
   */
  injectMode: 'tail-handoff',
  /** When injectMode=tail-handoff, inject the distilled ledger before DSH's compaction instruction. */
  injectIntoCompaction: true,
  /** Adaptive fraction of real compaction trigger where the curator wakes up (no fixed token count). */
  handoffWarmupRatio: 0.72,
  /** Adaptive fraction of real compaction trigger where the anchor card attaches at the tail. */
  handoffInjectRatio: 0.88,
  /** Milestone throttle: min pressure-ratio delta between tail-handoff background refreshes (still refreshes once on crossing injectRatio). */
  handoffRefreshMinRatioDelta: 0.12,
  /** Optional explicit context window fallback (0 = rely strictly on tokenMeter/resolveModelInfo). */
  pressureFallbackWindowTokens: 0,
  /** Folding strategy for selective-prefix ablation: selective | prefix. */
  selectionMode: 'selective',
  /** Never fold conversation[0] when it is a human task instruction. */
  protectInitialPrompt: true,
  /** Ledger rendering & prompt language: auto-match conversation | zh | en. */
  ledgerLanguage: 'auto',
  /**
   * Background strategy:
   *  - cache-fork (default): replay main request's system + tools + exact history prefix verbatim
   *    with the same reasoning effort and one lean trailing curation directive.
   *  - clean-incremental (fallback or explicit selection): standalone tool-free prompt
   *    with the current ledger and a compact transcript.
   */
  backgroundMode: 'cache-fork',
  /** Effort for standalone background calls, including clean-incremental fallback. */
  backgroundReasoningEffort: 'none',
  /** Output token cap for background ledger calls (sized generously so reasoning + final JSON never truncate at 4096). */
  backgroundMaxTokens: 32768,
  /** When true, run legacy two-pass (causal planner -> separate summary). */
  backgroundTwoPass: false,
  /** Minimum uninspected safety tail buffer so active tool batches remain untouched. */
  recentMessages: 8,
  /** Wake background curator once this many new eligible messages arrive. */
  minNewMessages: 16,
  /** When waking on minNewMessages, still require at least this many raw chars. */
  minNewCharsWithMsgs: 16000,
  /** Or wake once this many raw chars accumulate (prevents firing on every single 10K tool output). */
  minNewChars: 60000,
  /** Minimum newly folded raw chars before committing a non-phase-close Epoch (protects prefix cache). */
  epochCommitChars: 48000,
  /** Minimum newly inspected messages between non-phase-close Epoch commits. */
  epochMinIntervalMessages: 16,
  /** ROI guard: rendered ledger chars must stay strictly below rawFoldedChars * roiMaxRatio (2x net shrink). */
  roiMaxRatio: 0.50,
  /** Maximum characters taken from any one message before condensation. */
  maxCharsPerMessage: 6000,
  /** Maximum characters of new transcript sent in one background pass. */
  maxInputChars: 80000,
  /** Hard cap for the stored rolling summary (legacy/fallback mode). */
  summaryMaxChars: 16000,
  /** Upper bound for legacy summarizer output budget (two-pass mode). */
  summaryMaxTokens: 16384,
  /** Per-run background call timeout in milliseconds (allows long-prefix + reasoning passes). */
  timeoutMs: 180000,
  /** Maintain a project-area background/progress index (always non-blocking). */
  projectIndexEnabled: true,
  /** Automatically skip project indexing when workspace scope has no other sessions (0 LLM calls). */
  skipSingleSessionProject: true,
  /** Optional ancestor root; empty means only sessions in this conversation's own workspace cwd. */
  projectRoot: '',
  /** Minimum interval between automatic project-index refreshes. */
  projectIndexRefreshMs: 300000,
  /** Safety bound; the most recently created sessions in the scope are indexed. */
  projectIndexMaxSessions: 300,
  /** Concurrent per-session dossier model calls. */
  projectIndexConcurrency: 2,
  /** Maximum peer candidate summaries passed into one incremental causality filter call. */
  projectMaxPeerCandidates: 4,
  /** Transcript budget for one session dossier. */
  projectSessionInputChars: 40000,
  /** Output token cap for one session dossier. */
  projectSessionMaxTokens: 2048,
  /** Stored character cap for one session dossier. */
  projectSessionMaxChars: 1200,
  /** Aggregate dossier budget sent to the project-index synthesizer. */
  projectIndexInputChars: 360000,
  /** Output token cap for the project-index synthesizer. */
  projectIndexMaxTokens: 8192,
  /** Stored character cap for the final project index. */
  projectIndexMaxChars: 12000,
  /** Per-model-call timeout in the project-index pipeline. */
  projectIndexTimeoutMs: 120000,
  /** Dependency/causality-aware task memory ledger. */
  memoryFocusEnabled: true,
  /** Output token cap for legacy two-pass planner (JSON). */
  memoryPlanMaxTokens: 4096,
  /** Maximum graph nodes retained in the stored ledger (strict focus, no bureaucracy). */
  memoryMaxNodes: 16,
  /** Maximum characters for one spine node summary. */
  memoryNodeMaxChars: 280,
  /** Maximum characters for the task-focus plan appended to legacy two-pass summary prompts. */
  memoryPromptMaxChars: 6000,
  /** Maximum characters for the main-request unified ledger block (4800 fits 7-8 spine nodes + conditions + folded items on 470K tasks without clipping). */
  memoryMainFocusMaxChars: 4800,
  /** Maximum characters for original archived messages reactivated on demand. */
  memoryEvidenceMaxChars: 12000,
  /** Per-message clip when replaying archived original evidence. */
  memoryEvidenceMessageChars: 2500,
  /** Maximum number of archived original messages reactivated per request. */
  memoryEvidenceMaxMessages: 6,
  /** Trigger synchronous dependency recall when an execution tool fails. */
  toolFailureRecall: true,
  /** Cooldown (ms) per tool failure burst/signature to avoid repeated tail-recall noise. */
  toolFailureCooldownMs: 180000,
})

function boundedInteger(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function boundedFloat(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function enumValue(value, allowed, fallback) {
  if (typeof value !== 'string') return fallback
  const norm = value.trim().toLowerCase()
  return allowed.has(norm) ? norm : fallback
}

/** Merge user config with defaults, rejecting dangerous extrema by clamping. */
export function normalizeConfig(input = {}) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const handoffWarmupRatio = boundedFloat(raw.handoffWarmupRatio, DEFAULTS.handoffWarmupRatio, 0.05, 0.98)
  const handoffInjectRatioRaw = boundedFloat(raw.handoffInjectRatio, DEFAULTS.handoffInjectRatio, 0.1, 1.0)
  const handoffInjectRatio = Math.max(handoffWarmupRatio, handoffInjectRatioRaw)
  return Object.freeze({
    enabledByDefault: raw.enabledByDefault === true,
    injectMode: enumValue(raw.injectMode, INJECT_MODES, DEFAULTS.injectMode),
    injectIntoCompaction: raw.injectIntoCompaction !== false,
    handoffWarmupRatio,
    handoffInjectRatio,
    handoffRefreshMinRatioDelta: boundedFloat(raw.handoffRefreshMinRatioDelta, DEFAULTS.handoffRefreshMinRatioDelta, 0.01, 0.5),
    pressureFallbackWindowTokens: boundedInteger(raw.pressureFallbackWindowTokens, DEFAULTS.pressureFallbackWindowTokens, 0, 10000000),
    selectionMode: enumValue(raw.selectionMode, SELECTION_MODES, DEFAULTS.selectionMode),
    protectInitialPrompt: raw.protectInitialPrompt !== false,
    ledgerLanguage: enumValue(raw.ledgerLanguage, LEDGER_LANGUAGES, DEFAULTS.ledgerLanguage),
    backgroundMode: enumValue(raw.backgroundMode, BACKGROUND_MODES, DEFAULTS.backgroundMode),
    backgroundReasoningEffort: enumValue(raw.backgroundReasoningEffort, BACKGROUND_EFFORTS, DEFAULTS.backgroundReasoningEffort),
    backgroundMaxTokens: boundedInteger(raw.backgroundMaxTokens, DEFAULTS.backgroundMaxTokens, 256, 100000),
    backgroundTwoPass: raw.backgroundTwoPass === true,
    recentMessages: boundedInteger(raw.recentMessages, DEFAULTS.recentMessages, 1, 500),
    minNewMessages: boundedInteger(raw.minNewMessages, DEFAULTS.minNewMessages, 1, 500),
    minNewCharsWithMsgs: boundedInteger(raw.minNewCharsWithMsgs, DEFAULTS.minNewCharsWithMsgs, 0, 500000),
    minNewChars: boundedInteger(raw.minNewChars, DEFAULTS.minNewChars, 500, 500000),
    epochCommitChars: boundedInteger(raw.epochCommitChars, DEFAULTS.epochCommitChars, 500, 500000),
    epochMinIntervalMessages: boundedInteger(raw.epochMinIntervalMessages, DEFAULTS.epochMinIntervalMessages, 1, 500),
    roiMaxRatio: boundedFloat(raw.roiMaxRatio, DEFAULTS.roiMaxRatio, 0.1, 1.5),
    maxCharsPerMessage: boundedInteger(raw.maxCharsPerMessage, DEFAULTS.maxCharsPerMessage, 300, 200000),
    maxInputChars: boundedInteger(raw.maxInputChars, DEFAULTS.maxInputChars, 1000, 2000000),
    summaryMaxChars: boundedInteger(raw.summaryMaxChars, DEFAULTS.summaryMaxChars, 500, 200000),
    summaryMaxTokens: boundedInteger(raw.summaryMaxTokens, DEFAULTS.summaryMaxTokens, 64, 1000000),
    timeoutMs: boundedInteger(raw.timeoutMs, DEFAULTS.timeoutMs, 1000, 3600000),
    projectIndexEnabled: raw.projectIndexEnabled !== false,
    skipSingleSessionProject: raw.skipSingleSessionProject !== false,
    projectRoot: typeof raw.projectRoot === 'string' ? raw.projectRoot.trim() : '',
    projectIndexRefreshMs: boundedInteger(raw.projectIndexRefreshMs, DEFAULTS.projectIndexRefreshMs, 1000, 86400000),
    projectIndexMaxSessions: boundedInteger(raw.projectIndexMaxSessions, DEFAULTS.projectIndexMaxSessions, 1, 2000),
    projectIndexConcurrency: boundedInteger(raw.projectIndexConcurrency, DEFAULTS.projectIndexConcurrency, 1, 8),
    projectMaxPeerCandidates: boundedInteger(raw.projectMaxPeerCandidates, DEFAULTS.projectMaxPeerCandidates, 0, 32),
    projectSessionInputChars: boundedInteger(raw.projectSessionInputChars, DEFAULTS.projectSessionInputChars, 2000, 2000000),
    projectSessionMaxTokens: boundedInteger(raw.projectSessionMaxTokens, DEFAULTS.projectSessionMaxTokens, 64, 1000000),
    projectSessionMaxChars: boundedInteger(raw.projectSessionMaxChars, DEFAULTS.projectSessionMaxChars, 300, 50000),
    projectIndexInputChars: boundedInteger(raw.projectIndexInputChars, DEFAULTS.projectIndexInputChars, 5000, 4000000),
    projectIndexMaxTokens: boundedInteger(raw.projectIndexMaxTokens, DEFAULTS.projectIndexMaxTokens, 64, 1000000),
    projectIndexMaxChars: boundedInteger(raw.projectIndexMaxChars, DEFAULTS.projectIndexMaxChars, 1000, 200000),
    projectIndexTimeoutMs: boundedInteger(raw.projectIndexTimeoutMs, DEFAULTS.projectIndexTimeoutMs, 1000, 3600000),
    memoryFocusEnabled: raw.memoryFocusEnabled !== false,
    memoryPlanMaxTokens: boundedInteger(raw.memoryPlanMaxTokens, DEFAULTS.memoryPlanMaxTokens, 128, 1000000),
    memoryMaxNodes: boundedInteger(raw.memoryMaxNodes, DEFAULTS.memoryMaxNodes, 4, 120),
    memoryNodeMaxChars: boundedInteger(raw.memoryNodeMaxChars, DEFAULTS.memoryNodeMaxChars, 120, 4000),
    memoryPromptMaxChars: boundedInteger(raw.memoryPromptMaxChars, DEFAULTS.memoryPromptMaxChars, 1000, 100000),
    memoryMainFocusMaxChars: boundedInteger(raw.memoryMainFocusMaxChars, DEFAULTS.memoryMainFocusMaxChars, 500, 50000),
    memoryEvidenceMaxChars: boundedInteger(raw.memoryEvidenceMaxChars, DEFAULTS.memoryEvidenceMaxChars, 500, 100000),
    memoryEvidenceMessageChars: boundedInteger(raw.memoryEvidenceMessageChars, DEFAULTS.memoryEvidenceMessageChars, 120, 20000),
    memoryEvidenceMaxMessages: boundedInteger(raw.memoryEvidenceMaxMessages, DEFAULTS.memoryEvidenceMaxMessages, 1, 50),
    toolFailureRecall: raw.toolFailureRecall !== false,
    toolFailureCooldownMs: boundedInteger(raw.toolFailureCooldownMs, DEFAULTS.toolFailureCooldownMs, 0, 600000),
  })
}
