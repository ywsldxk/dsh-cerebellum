/**
 * Plugin-owned durable state for per-conversation opt-in and rolling snapshots.
 *
 * This is deliberately separate from the DSH session log: enabling, disabling
 * or compressing here never appends, replaces or hides a DSH session event.
 * Each session gets one small JSON document written atomically.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { STATE_VERSION } from './messages.js'
import { normalizeStoredMemory } from './task-memory.js'

function safeSegment(value, fallback) {
  const text = String(value ?? '').trim()
  if (text.length === 0) return fallback
  return text.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) || fallback
}

/** Default state directory, outside the DSH session log and keyed by profile. */
export function defaultStateDir(env = process.env) {
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profile = safeSegment(env.DSH_PROFILE || 'default', 'default')
  return path.join(home, 'storages', 'dsh-incremental-context-compress', profile)
}

const VALID_SELECTION_MODES = new Set(['selective', 'prefix'])
const VALID_LANGUAGES = new Set(['zh', 'en'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeFoldedIndices(raw, coveredCount) {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set()
  for (const entry of raw) {
    if (Number.isInteger(entry) && entry >= 0 && entry < coveredCount) seen.add(entry)
  }
  return [...seen].sort((a, b) => a - b)
}

function normalizeFoldedNodeMap(raw, foldedIndices) {
  if (!isPlainObject(raw) || !Array.isArray(foldedIndices)) return {}
  const allowed = new Set(foldedIndices.map(String))
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (allowed.has(k) && typeof v === 'string' && v.trim()) out[k] = v.trim()
  }
  return out
}

function normalizeLedger(raw) {
  if (!isPlainObject(raw)) return undefined
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) return undefined
  return raw
}

function normalizeRecord(s, { allowEmptySummary = false } = {}) {
  if (!isPlainObject(s)) return null
  const ledger = normalizeLedger(s.ledger)
  const hasSummary = typeof s.summary === 'string' && s.summary.trim().length > 0
  if (!hasSummary && !(allowEmptySummary && ledger)) return null
  if (!Number.isInteger(s.coveredCount) || s.coveredCount <= 0) return null
  if (typeof s.fingerprint !== 'string' || s.fingerprint.length === 0) return null
  if (!Number.isFinite(s.updatedAt) || s.updatedAt <= 0) return null

  const selectionMode = typeof s.selectionMode === 'string' && VALID_SELECTION_MODES.has(s.selectionMode)
    ? s.selectionMode
    : undefined
  const foldedIndices = normalizeFoldedIndices(s.foldedIndices, s.coveredCount)
  const ledgerLanguage = typeof s.ledgerLanguage === 'string' && VALID_LANGUAGES.has(s.ledgerLanguage)
    ? s.ledgerLanguage
    : undefined

  return {
    summary: typeof s.summary === 'string' ? s.summary : '',
    coveredCount: s.coveredCount,
    fingerprint: s.fingerprint,
    updatedAt: s.updatedAt,
    route: isPlainObject(s.route)
      ? { provider: String(s.route.provider ?? ''), model: String(s.route.model ?? '') }
      : undefined,
    stats: isPlainObject(s.stats) ? s.stats : undefined,
    memory: normalizeStoredMemory(s.memory),
    ...(ledger ? { ledger } : {}),
    ...(selectionMode ? { selectionMode } : {}),
    ...(typeof s.protectInitialPrompt === 'boolean' ? { protectInitialPrompt: s.protectInitialPrompt } : {}),
    ...(ledgerLanguage ? { ledgerLanguage } : {}),
    ...(foldedIndices !== undefined ? { foldedIndices } : {}),
    ...(foldedIndices !== undefined ? { foldedNodeByIndex: normalizeFoldedNodeMap(s.foldedNodeByIndex, foldedIndices) } : {}),
    ...(s.pendingPhaseCommit === true ? { pendingPhaseCommit: true } : {}),
    ...(Number.isInteger(s.unfoldedCount) && s.unfoldedCount > 0 ? { unfoldedCount: s.unfoldedCount } : {}),
  }
}

/** Validate just enough of an on-disk document to fail safe to disabled. */
function normalizeLoaded(raw) {
  if (!isPlainObject(raw)) return null
  if (raw.version !== STATE_VERSION) return null
  const enabled = raw.enabled === true
  const snapshot = normalizeRecord(raw.snapshot, { allowEmptySummary: false })
  const draft = normalizeRecord(raw.draft, { allowEmptySummary: true })
  return {
    enabled,
    snapshot,
    ...(draft ? { draft } : {}),
  }
}

/** Atomic, per-session serialized JSON state store. */
export class JsonStateStore {
  constructor({ dir = defaultStateDir(), logger = null } = {}) {
    this.dir = dir
    this.logger = logger
    this.chains = new Map()
    this.counter = 0
  }

  fileFor(sessionId) {
    return path.join(this.dir, `${safeSegment(sessionId, 'unknown-session')}.json`)
  }

  fileForProject(scopeKey) {
    const digest = createHash('sha256').update(String(scopeKey)).digest('hex').slice(0, 32)
    return path.join(this.dir, 'projects', `${digest}.json`)
  }

  /** Synchronous first read; the returned state is cached by the engine. */
  load(sessionId) {
    const file = this.fileFor(sessionId)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`incremental-context-compress: cannot read ${file}: ${error?.message ?? error}`)
      }
      return null
    }
    try {
      return normalizeLoaded(JSON.parse(text))
    } catch (error) {
      this.logger?.warn?.(`incremental-context-compress: ignoring malformed state ${file}: ${error?.message ?? error}`)
      return null
    }
  }

  /** Persist a complete state document and resolve after the atomic rename. */
  save(sessionId, payload) {
    return this.#queue(`session:${sessionId}`, this.fileFor(sessionId), () => {
      const document = JSON.stringify({
        version: STATE_VERSION,
        enabled: payload.enabled === true,
        snapshot: payload.snapshot ?? null,
        ...(payload.draft ? { draft: payload.draft } : {}),
      }, null, 2)
      return this.#writeDocument(this.fileFor(sessionId), document)
    })
  }

  /** Load the persisted project-area index/dossier cache (validated by ProjectIndexer). */
  loadProject(scopeKey) {
    const file = this.fileForProject(scopeKey)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`incremental-context-compress: cannot read project state ${file}: ${error?.message ?? error}`)
      }
      return null
    }
    try {
      return JSON.parse(text)
    } catch (error) {
      this.logger?.warn?.(`incremental-context-compress: ignoring malformed project state ${file}: ${error?.message ?? error}`)
      return null
    }
  }

  /** Persist the project-area state document atomically and serially per scope. */
  saveProject(scopeKey, payload) {
    const file = this.fileForProject(scopeKey)
    return this.#queue(`project:${scopeKey}`, file, () => this.#writeDocument(file, JSON.stringify(payload, null, 2)))
  }

  #queue(key, file, write) {
    const previous = this.chains.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(write)
    this.chains.set(key, next)
    next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key)
    }).catch(() => {})
    return next
  }

  async #writeDocument(file, document) {
    await fs.promises.mkdir(this.dir, { recursive: true })
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.tmp-${process.pid}-${++this.counter}`
    await fs.promises.writeFile(temp, document, 'utf8')
    try {
      await fs.promises.rename(temp, file)
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  /** Wait for queued writes; useful for deterministic tests and shutdown. */
  async flush() {
    await Promise.allSettled([...this.chains.values()])
  }
}

/** In-memory store used by unit tests. */
export class MemoryStateStore {
  constructor() {
    this.values = new Map()
    this.projects = new Map()
    this.saves = 0
  }

  load(sessionId) {
    const raw = this.values.get(sessionId)
    return raw === undefined ? null : normalizeLoaded(JSON.parse(JSON.stringify(raw)))
  }

  async save(sessionId, payload) {
    this.values.set(sessionId, JSON.parse(JSON.stringify({
      version: STATE_VERSION,
      enabled: payload.enabled === true,
      snapshot: payload.snapshot ?? null,
      ...(payload.draft ? { draft: payload.draft } : {}),
    })))
    this.saves += 1
  }

  loadProject(scopeKey) {
    const raw = this.projects.get(scopeKey)
    return raw === undefined ? null : JSON.parse(JSON.stringify(raw))
  }

  async saveProject(scopeKey, payload) {
    this.projects.set(scopeKey, JSON.parse(JSON.stringify(payload)))
    this.saves += 1
  }

  async flush() {}
}
