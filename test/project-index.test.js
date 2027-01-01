import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { IncrementalCompressionEngine } from '../lib/engine.js'
import { MemoryStateStore } from '../lib/store.js'
import { SUMMARY_PURPOSE, buildSummaryPrompt } from '../lib/messages.js'
import {
  PROJECT_DOSSIER_PURPOSE,
  PROJECT_INDEX_PURPOSE,
  ProjectIndexer,
  buildSessionExcerpt,
  clipTextForStorage,
  conversationFromSurface,
  cwdMatchesScope,
  normalizePathKey,
  resolveProjectScope,
} from '../lib/project-index.js'
import { apply } from '../lib/index.js'
import { FakeLlm, FakeSession, scriptedStream, mainRequest, seedConversation } from './helpers.js'

const quietLogger = { info() {}, warn() {} }

function eventsFromMessages(messages) {
  const events = []
  for (const message of messages) {
    if (message.role === 'user') events.push({ type: 'user/message', data: message })
    else if (message.role === 'assistant') events.push({ type: 'assistant/message', data: { message } })
    else if (message.role === 'tool') events.push({ type: 'tool/result', data: { message, step: 1, turn: 1 } })
  }
  return events
}

class FakeWorkspace {
  constructor() {
    this.records = new Map()
    this.events = new Map()
    this.titles = new Map()
    this.revisions = new Map()
    this.live = new Map()
    this.surfaceCalls = []
    this.titleCalls = []
    this.statCalls = []
  }

  add({ id, cwd, title, createdAt, messages = [], revision = 1 }) {
    this.records.set(id, {
      header: { id, cwd, createdAt, version: 4 },
      live: this.live.has(id),
      persisted: true,
    })
    this.events.set(id, eventsFromMessages(messages))
    this.titles.set(id, title)
    this.revisions.set(id, revision)
    return this
  }

  update(id, messages, revision) {
    this.events.set(id, eventsFromMessages(messages))
    this.revisions.set(id, revision)
    if (this.live.has(id)) {
      const session = this.live.get(id)
      session.messages = messages
      session.seq += 1
      session.surface.contentGeneration += 1
    }
  }

  async listSessions(signal) {
    signal?.throwIfAborted()
    return [...this.records.values()]
      .map(record => structuredClone(record))
      .sort((a, b) => Date.parse(b.header.createdAt) - Date.parse(a.header.createdAt))
  }

  async readTitleSnapshots(ids, signal) {
    signal?.throwIfAborted()
    this.titleCalls.push([...ids])
    return ids.map(id => ({
      status: 'fulfilled',
      value: {
        title: this.titles.get(id) === undefined ? undefined : { title: this.titles.get(id) },
      },
    }))
  }

  async readSurface(id) {
    this.surfaceCalls.push(id)
    const events = this.events.get(id)
    if (events === undefined) throw new Error(`missing session ${id}`)
    return { events: structuredClone(events) }
  }

  async stat(id, options) {
    this.statCalls.push(id)
    options?.signal?.throwIfAborted()
    if (!this.records.has(id)) return undefined
    return { revision: `rev-${this.revisions.get(id)}`, eventCount: this.events.get(id).length }
  }

  get(id) {
    return this.live.get(id)
  }
}

function workspaceFixture() {
  const root = path.resolve('virtual-project-root')
  const workspace = new FakeWorkspace()
  const sessionA = seedConversation(new FakeSession('session-a'), 3)
  sessionA.header.cwd = path.join(root, 'zone')
  sessionA.seq = 10
  sessionA.surface = { contentGeneration: 1 }
  const sessionB = new FakeSession('session-b')
  sessionB.header.cwd = path.join(root, 'zone')
  sessionB.human('B BACKGROUND: migrate the benchmark dashboard')
  sessionB.assistant('B PROGRESS: dashboard migration verified on local port')
  const sessionChild = new FakeSession('session-child')
  sessionChild.human('CHILD SECRET should be excluded from same-workspace default')
  sessionChild.header.cwd = path.join(root, 'zone', 'sub')
  const sessionOther = new FakeSession('session-other')
  sessionOther.human('OTHER SECRET should never leak')
  sessionOther.header.cwd = path.join(root, 'other')
  workspace
    .add({ id: sessionA.id, cwd: sessionA.header.cwd, title: '主对话：压缩插件', createdAt: '2026-12-19T10:00:00.000Z', messages: sessionA.deriveMessages(), revision: 3 })
    .add({ id: sessionB.id, cwd: sessionB.header.cwd, title: 'B 会话：基准面板', createdAt: '2026-12-19T11:00:00.000Z', messages: sessionB.deriveMessages(), revision: 2 })
    .add({ id: sessionChild.id, cwd: sessionChild.header.cwd, title: '子目录会话', createdAt: '2026-12-19T12:00:00.000Z', messages: sessionChild.deriveMessages() })
    .add({ id: sessionOther.id, cwd: sessionOther.header.cwd, title: '其他项目区', createdAt: '2026-12-19T13:00:00.000Z', messages: sessionOther.deriveMessages() })
  workspace.live.set(sessionA.id, sessionA)
  return { root, workspace, sessionA, sessionB, sessionChild, sessionOther }
}

function scriptedProjectLlm({ failDossier = () => false, failAggregate = false } = {}) {
  const seen = { dossier: [], aggregate: [], summary: [] }
  const llm = new FakeLlm((options) => {
    if (options.purpose === PROJECT_DOSSIER_PURPOSE) {
      const user = options.messages[0].content[0].text
      const id = /^session_id: (.+)$/m.exec(user)?.[1]
      const n = seen.dossier.length + 1
      seen.dossier.push({ id, user, options })
      if (failDossier(id, n)) return scriptedStream(null, { error: 'dossier provider offline' })
      return scriptedStream(`DOSSIER[${id}] #${n}\n目标与约束：项目测试背景\n当前进度：可验证的会话进度 ${id}`)
    }
    if (options.purpose === PROJECT_INDEX_PURPOSE) {
      const user = options.messages[0].content[0].text
      seen.aggregate.push({ user, options })
      if (failAggregate) return scriptedStream(null, { error: 'aggregate provider offline' })
      return scriptedStream(`## 项目背景\nPROJECT-CONTEXT v${seen.aggregate.length}\n## 当前进度\n基础进度 ${seen.aggregate.length}`)
    }
    if (options.purpose === SUMMARY_PURPOSE) {
      seen.summary.push({ user: options.messages[0].content[0].text, options })
      return scriptedStream(`ROLLING-SUMMARY-${seen.summary.length}: project-aware conversation state`)
    }
    throw new Error(`unexpected auxiliary purpose ${String(options.purpose)}`)
  })
  return { llm, seen }
}

function projectEngine(workspace, llm, config = {}) {
  return new IncrementalCompressionEngine({
    llm,
    store: new MemoryStateStore(),
    logger: quietLogger,
    sessionQuery: workspace,
    sessionPersistence: workspace,
    sessions: workspace,
    config: {
      enabledByDefault: false,
      recentMessages: 1,
      minNewMessages: 1,
      minNewCharsWithMsgs: 0,
      summaryMaxTokens: 512,
      summaryMaxChars: 4000,
      timeoutMs: 5000,
      injectMode: 'selective-prefix', backgroundMode: 'clean-incremental',
      projectIndexEnabled: true, skipSingleSessionProject: false, backgroundTwoPass: true, backgroundReasoningEffort: 'inherit',
      projectIndexRefreshMs: 3600000,
      projectSessionMaxTokens: 256,
      projectSessionMaxChars: 1200,
      projectIndexMaxTokens: 512,
      projectIndexMaxChars: 4000,
      projectIndexTimeoutMs: 5000,
      memoryFocusEnabled: false,
      maxCharsPerMessage: 3000,
      projectSessionInputChars: 12000,
      ...config,
    },
  })
}

async function waitFor(fn, label, timeoutMs = 3500) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test('project scope: same DSH workspace by default, explicit projectRoot includes descendants', () => {
  const fixture = workspaceFixture()
  const scope = resolveProjectScope(fixture.sessionA, { projectRoot: '' })
  assert.equal(scope.root, path.join(fixture.root, 'zone'))
  assert.equal(scope.includeDescendants, false)
  assert.equal(cwdMatchesScope(scope, fixture.sessionB.header.cwd), true)
  assert.equal(cwdMatchesScope(scope, fixture.sessionChild.header.cwd), false)
  assert.equal(cwdMatchesScope(scope, fixture.sessionOther.header.cwd), false)
  const wide = resolveProjectScope(fixture.sessionA, { projectRoot: fixture.root })
  assert.equal(wide.includeDescendants, true)
  assert.equal(cwdMatchesScope(wide, fixture.sessionChild.header.cwd), true)
  assert.equal(cwdMatchesScope(wide, fixture.sessionOther.header.cwd), true)
  assert.equal(cwdMatchesScope(wide, path.resolve('virtual-project-root-other', 'zone')), false)
  if (process.platform === 'win32') {
    assert.equal(normalizePathKey('E:\\Core\\PROJECT\\'), normalizePathKey('e:/core/project'))
  }
})

test('dossier extraction and excerpt budget preserve boundaries and native compact checkpoints', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }], source: { kind: 'system-prompt' } },
    { role: 'user', content: [{ type: 'text', text: 'INJECTED RUNTIME' }], source: { kind: 'runtime-context' } },
    { role: 'user', content: [{ type: 'text', text: 'Native earlier summary' }], source: { kind: 'compact-checkpoint' } },
    { role: 'user', content: [{ type: 'text', text: 'HUMAN ROOT GOAL' }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT RESULT' }] },
    { role: 'tool', content: [{ type: 'text', text: 'TOOL OUTPUT' }], source: { kind: 'tool' } },
  ]
  const events = [
    ...eventsFromMessages(messages),
    { type: 'compaction/start', data: {} },
  ]
  const conversation = conversationFromSurface({ events })
  assert.deepEqual(conversation.map(message => message.source?.kind ?? message.role), ['compact-checkpoint', 'user', 'assistant', 'tool'])
  const text = buildSessionExcerpt(conversation, {
    maxCharsPerMessage: 500,
    projectSessionInputChars: 2000,
  }).text
  assert.match(text, /Native earlier summary/)
  assert.match(text, /HUMAN ROOT GOAL/)
  assert.match(text, /ASSISTANT RESULT/)
  assert.doesNotMatch(text, /INJECTED RUNTIME|SYSTEM|compaction\/start/)

  const many = Array.from({ length: 12 }, (_, index) => ({ role: 'assistant', content: `MESSAGE-${index} ${'x'.repeat(180)}` }))
  const excerpt = buildSessionExcerpt(many, { maxCharsPerMessage: 500, projectSessionInputChars: 1000 })
  assert.ok(excerpt.chars <= 1100, `bounded excerpt, got ${excerpt.chars}`)
  assert.ok(excerpt.omitted > 0)
  assert.match(excerpt.text, /MESSAGE-0/)
  assert.match(excerpt.text, /MESSAGE-11/)
  assert.match(excerpt.text, /省略了 \d+ 条中间消息/)
  assert.equal(clipTextForStorage('a'.repeat(500), 300, '测试').length, 300)
})

test('rolling summary prompt appends the project index only when available and preserves priority rules', () => {
  const transcript = '[用户]\nCURRENT TASK'
  const without = buildSummaryPrompt('OLD SUMMARY', transcript)
  assert.doesNotMatch(without.user, /<project-index/)
  const withIndex = buildSummaryPrompt('OLD SUMMARY', transcript, {
    text: '## 项目背景\nINDEX-BACKGROUND\n## 当前进度\nINDEX-PROGRESS',
    updatedAt: 1766116800000,
  })
  assert.match(withIndex.system, /project-index/)
  assert.match(withIndex.system, /不要整段抄录索引/)
  const projectAt = withIndex.user.indexOf('<project-index')
  const previousAt = withIndex.user.indexOf('<previous-summary>')
  const newAt = withIndex.user.indexOf('<new-messages>')
  assert.ok(projectAt >= 0 && projectAt < previousAt && previousAt < newAt)
  assert.match(withIndex.user, /INDEX-BACKGROUND/)
  assert.match(withIndex.user, /INDEX-PROGRESS/)
  assert.match(withIndex.user, /请结合项目区索引/)
})

test('enable builds dossiers for every same-workspace session, appends index to compression prompt, caches unchanged work, and refreshes only changed sessions', async () => {
  const fixture = workspaceFixture()
  const { llm, seen } = scriptedProjectLlm()
  const engine = projectEngine(fixture.workspace, llm)
  try {
    await engine.setEnabled(fixture.sessionA, true)
    await engine.settle(fixture.sessionA.id)

    assert.equal(seen.dossier.length, 2, 'two same-workspace sessions, excluding child cwd and other workspace')
    assert.deepEqual(new Set(seen.dossier.map(call => call.id)), new Set(['session-a', 'session-b']))
    assert.equal(seen.aggregate.length, 1)
    assert.equal(seen.summary.length, 1)
    assert.equal(llm.calls.at(-1).purpose, SUMMARY_PURPOSE, 'summary is dispatched only after project index is ready')
    assert.match(seen.summary[0].user, /<project-index updated_at=/)
    assert.match(seen.summary[0].user, /## 项目背景\nPROJECT-CONTEXT v1/)
    assert.ok(seen.summary[0].user.indexOf('<project-index') < seen.summary[0].user.indexOf('<previous-summary>'))

    const aDossier = seen.dossier.find(call => call.id === 'session-a')
    const bDossier = seen.dossier.find(call => call.id === 'session-b')
    assert.match(aDossier.user, /TURN1: read file alpha/)
    assert.doesNotMatch(aDossier.user, /B BACKGROUND/)
    assert.match(bDossier.user, /B BACKGROUND: migrate the benchmark dashboard/)
    assert.match(bDossier.user, /B PROGRESS: dashboard migration verified/)
    assert.doesNotMatch(bDossier.user, /TURN1: read file alpha|CHILD SECRET|OTHER SECRET/)
    assert.match(seen.aggregate[0].user, /已生成可用档案 2，实际送入本提示 2；未选入 0/)
    assert.match(seen.aggregate[0].user, /DOSSIER\[session-a\]/)
    assert.match(seen.aggregate[0].user, /DOSSIER\[session-b\]/)
    assert.doesNotMatch(seen.aggregate[0].user, /CHILD SECRET|OTHER SECRET/)

    for (const call of [...seen.dossier, ...seen.aggregate]) {
      const options = call.options
      assert.equal(options.provider, 'demo-provider')
      assert.equal(options.model, 'DeepSeek-V4.1-Flash')
      assert.equal(options.reasoningEffort, 'high')
      assert.equal(options.temperature, 0.2)
      assert.equal(options.sessionId, undefined, 'project-wide calls are not attributed as current conversation output')
      assert.equal(options.tools, undefined)
    }
    assert.equal(seen.dossier[0].options.maxTokens, 256)
    assert.equal(seen.aggregate[0].options.maxTokens, 512)
    assert.equal(seen.summary[0].options.sessionId, 'session-a')
    assert.equal(seen.summary[0].options.maxTokens, 512)

    const status = engine.projectStatus(fixture.sessionA)
    assert.equal(status.indexReady, true)
    assert.equal(status.sessionsTotal, 2)
    assert.equal(status.sessionsSynthesized, 2)
    assert.equal(status.sessionsIncludedInPrompt, 2)
    assert.equal(status.sessionsOmitted, 0)
    assert.equal(status.route.provider, 'demo-provider')
    assert.match(status.text, /PROJECT-CONTEXT v1/)

    const scope = resolveProjectScope(fixture.sessionA, { projectRoot: '' })
    const saved = engine.store.loadProject(scope.key)
    assert.ok(saved)
    assert.deepEqual(new Set(Object.keys(saved.dossiers)), new Set(['session-a', 'session-b']))
    assert.match(saved.index.text, /PROJECT-CONTEXT v1/)

    const rewritten = engine.rewriteIfReady(mainRequest(fixture.sessionA))
    assert.ok(rewritten)
    assert.ok(rewritten.messages.some(message => message.content?.some?.(block => block.text?.includes('ROLLING-SUMMARY-1'))))

    // Force-check with no source change: signatures match caches and no model is called.
    const callsBefore = llm.calls.length
    const surfacesBefore = fixture.workspace.surfaceCalls.length
    const unchanged = await engine.projects.ensureFresh(scope, { force: true, manual: true })
    assert.equal(unchanged.ok, true)
    assert.equal(unchanged.updated, false)
    assert.equal(llm.calls.length, callsBefore, 'unchanged project refresh must not spend model tokens')
    assert.equal(fixture.workspace.surfaceCalls.length, surfacesBefore, 'cached sessions are not re-read')

    // Only session-b changes: only its dossier and the aggregate are regenerated.
    const bMessages = [...fixture.sessionB.deriveMessages()]
    bMessages.push({ role: 'user', content: [{ type: 'text', text: 'B NEW PROGRESS: fixed replay cache invalidation' }], source: { kind: 'user' } })
    fixture.workspace.update('session-b', bMessages, 3)
    const dossierBefore = seen.dossier.length
    const aggregateBefore = seen.aggregate.length
    const summaryBefore = seen.summary.length
    const refreshed = await engine.projects.ensureFresh(scope, { force: true, manual: true })
    assert.equal(refreshed.ok, true)
    assert.equal(refreshed.updated, true)
    assert.equal(seen.dossier.length, dossierBefore + 1)
    assert.equal(seen.dossier.at(-1).id, 'session-b')
    assert.equal(seen.aggregate.length, aggregateBefore + 1)
    assert.match(seen.dossier.at(-1).user, /B NEW PROGRESS: fixed replay cache invalidation/)
    assert.match(seen.aggregate.at(-1).user, /DOSSIER\[session-a\]/)

    // The completed manual refresh kicks an idle enabled conversation so its
    // next rolling summary is regenerated with the updated index.
    await engine.settle(fixture.sessionA.id)
    assert.equal(seen.summary.length, summaryBefore + 1)
    assert.match(seen.summary.at(-1).user, /PROJECT-CONTEXT v2/)
    assert.match(engine.projectStatus(fixture.sessionA).text, /PROJECT-CONTEXT v2/)
  } finally {
    engine.dispose()
  }
})

test('periodic project refresh runs automatically, updates changed sessions, and re-summarizes with the new index', async () => {
  const fixture = workspaceFixture()
  const { llm, seen } = scriptedProjectLlm()
  const engine = projectEngine(fixture.workspace, llm, { projectIndexRefreshMs: 1000 })
  try {
    await engine.setEnabled(fixture.sessionA, true)
    await engine.settle(fixture.sessionA.id)
    assert.equal(seen.summary.length, 1)
    assert.match(seen.summary[0].user, /PROJECT-CONTEXT v1/)
    const first = engine.projectStatus(fixture.sessionA)
    assert.equal(first.indexReady, true)
    assert.equal(first.waitingTimedRefresh, true)

    const bMessages = [...fixture.sessionB.deriveMessages()]
    bMessages.push({ role: 'assistant', content: [{ type: 'text', text: 'AUTO REFRESH MARKER: new benchmark results uploaded' }] })
    fixture.workspace.update('session-b', bMessages, 3)

    await waitFor(async () => engine.projectStatus(fixture.sessionA).updatedAt > first.updatedAt, 'automatic periodic project refresh')
    await engine.settle(fixture.sessionA.id)
    assert.equal(seen.aggregate.length, 2, 'periodic timer made exactly one new aggregate call')
    assert.equal(seen.dossier.length, 3, 'only the changed session got a new dossier')
    assert.equal(seen.dossier.at(-1).id, 'session-b')
    assert.match(seen.dossier.at(-1).user, /AUTO REFRESH MARKER: new benchmark results uploaded/)
    assert.equal(seen.summary.length, 2, 'idle enabled conversation re-summarized automatically with new project index')
    assert.match(seen.summary[1].user, /PROJECT-CONTEXT v2/)
  } finally {
    engine.dispose()
  }
})

test('project-index failures never block rolling summaries; partial dossier failures still produce an index with coverage', async () => {
  const fixture = workspaceFixture()
  const failed = scriptedProjectLlm({ failAggregate: true })
  const engineFailed = projectEngine(fixture.workspace, failed.llm)
  try {
    await engineFailed.setEnabled(fixture.sessionA, true)
    await engineFailed.settle(fixture.sessionA.id)
    assert.equal(failed.seen.summary.length, 1, 'rolling summary still succeeds when index synthesis fails')
    assert.doesNotMatch(failed.seen.summary[0].user, /<project-index/)
    assert.equal(engineFailed.status(fixture.sessionA).snapshotReady, true)
    const project = engineFailed.projectStatus(fixture.sessionA)
    assert.equal(project.indexReady, false)
    assert.match(project.lastError, /aggregate provider offline|辅助模型调用失败/)
    assert.match(engineFailed.formatStatus(fixture.sessionA), /项目区索引：尚未生成/)
    // A recent failed attempt backs off until the refresh interval or an explicit refresh.
    const dossierCalls = failed.seen.dossier.length
    assert.equal(engineFailed.projects.touch(fixture.sessionA), null)
    await engineFailed.projects.ensureForCompression(fixture.sessionA, new AbortController().signal)
    assert.equal(failed.seen.dossier.length, dossierCalls, 'failed project attempts do not retry-spin inside the refresh interval')
  } finally {
    engineFailed.dispose()
  }

  const partial = scriptedProjectLlm({ failDossier: id => id === 'session-b' })
  const enginePartial = projectEngine(fixture.workspace, partial.llm)
  try {
    await enginePartial.setEnabled(fixture.sessionA, true)
    await enginePartial.settle(fixture.sessionA.id)
    assert.equal(partial.seen.dossier.length, 2)
    assert.equal(partial.seen.aggregate.length, 1)
    assert.match(partial.seen.aggregate[0].user, /已生成可用档案 1，实际送入本提示 1；未选入 0，因字符预算未送入 0，本次档案生成失败 1/)
    assert.match(partial.seen.aggregate[0].user, /DOSSIER\[session-a\]/)
    const status = enginePartial.projectStatus(fixture.sessionA)
    assert.equal(status.indexReady, true)
    assert.equal(status.sessionsTotal, 2)
    assert.equal(status.sessionsSynthesized, 1)
    assert.equal(status.lastDossierFailures, 1)
    assert.equal(partial.seen.summary.length, 1)
    assert.match(partial.seen.summary[0].user, /PROJECT-CONTEXT v1/)
  } finally {
    enginePartial.dispose()
  }
})

test('ProjectIndexer excludes missing projectRoot sessions and fails safely when sessionQuery is absent', async () => {
  const workspace = new FakeWorkspace()
  const session = seedConversation(new FakeSession('lonely'), 2)
  session.header.cwd = path.resolve('virtual-missing-root', 'zone')
  const { llm } = scriptedProjectLlm()
  const store = new MemoryStateStore()
  const indexer = new ProjectIndexer({
    llm,
    query: null,
    persistence: null,
    store,
    config: {
      injectMode: 'selective-prefix', backgroundMode: 'clean-incremental',
      projectIndexEnabled: true, skipSingleSessionProject: false, backgroundTwoPass: true, backgroundReasoningEffort: 'inherit',
      projectRoot: '',
      projectIndexRefreshMs: 60000,
      projectIndexMaxSessions: 300,
      projectIndexConcurrency: 2,
      projectSessionInputChars: 4000,
      projectSessionMaxTokens: 128,
      projectSessionMaxChars: 500,
      projectIndexInputChars: 8000,
      projectIndexMaxTokens: 128,
      projectIndexMaxChars: 2000,
      projectIndexTimeoutMs: 5000,
      maxCharsPerMessage: 1000,
    },
  })
  try {
    const scope = indexer.scopeForSession(session)
    const outcome = await indexer.ensureFresh(scope, { force: true, manual: true })
    assert.equal(outcome.ok, false)
    assert.match(outcome.error, /缺少 sessionQuery/)
    const status = indexer.statusFor(session)
    assert.equal(status.available, false)
    assert.match(status.reason, /sessionQuery/)
    assert.equal(status.indexReady, false)
    assert.equal(workspace.records.size, 0)
  } finally {
    indexer.dispose()
  }
})

test('Host commands expose /ctxpack project status, show and refresh through optional DSH services', async () => {
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-icc-project-cmd-'))
  process.env.DSH_HOME = tempHome
  process.env.DSH_PROFILE = 'project-unit-test'
  const fixture = workspaceFixture()
  const { llm, seen } = scriptedProjectLlm()
  const disposers = []
  let command
  let cleanup
  const ctx = {
    logger: quietLogger,
    llm,
    get(service) {
      if (service === 'sessionQuery' || service === 'sessionPersistence' || service === 'sessions') return fixture.workspace
      return undefined
    },
    on() { return () => {} },
    effect(fn) {
      const result = fn()
      if (typeof result === 'function' || (result && typeof result.then === 'function')) disposers.push(result)
      return () => {}
    },
    commands: {
      register(definition) {
        command = definition
        return () => { command = undefined }
      },
    },
  }
  const run = rawInput => command.handler({ agent: { session: fixture.sessionA }, rawInput, attachments: [], signal: new AbortController().signal })
  try {
    apply(ctx, {
      enabledByDefault: false,
      recentMessages: 1,
      minNewMessages: 1,
      minNewCharsWithMsgs: 0,
      summaryMaxTokens: 512,
      projectSessionMaxTokens: 128,
      projectIndexMaxTokens: 256,
      projectIndexRefreshMs: 60000,
      timeoutMs: 3000,
      projectIndexTimeoutMs: 3000,
    })
    assert.match(command.input.hint, /project/)
    const before = await run('project status')
    assert.equal(before.kind, 'success')
    assert.match(before.text, /项目区索引：尚未生成/)
    assert.match(before.text, /虚拟项目区|virtual-project-root|zone/)
    const refreshed = await run('project refresh')
    assert.equal(refreshed.kind, 'success')
    assert.match(refreshed.text, /已请求后台刷新项目区索引/)
    await waitFor(async () => (await run('project status')).text.includes('项目区索引：已就绪'), 'command-built project index')
    const status = await run('project')
    assert.equal(status.kind, 'success')
    assert.match(status.text, /发现 2 个会话，可用档案 2 个，最终综合 2 个/)
    assert.match(status.text, /PROJECT-CONTEXT v1/)
    assert.match(status.text, /最新项目区索引/)
    const shown = await run('project show')
    assert.equal(shown.kind, 'success')
    assert.match(shown.text, /## 项目背景\nPROJECT-CONTEXT v1/)
    const bad = await run('project bogus')
    assert.equal(bad.kind, 'error')
    assert.match(bad.text, /用法/)
    const offStatus = await run('status')
    assert.match(offStatus.text, /项目区索引：已就绪/)
    assert.equal(seen.summary.length, 0, 'viewing/refreshing the project index does not enable conversation compression')
    assert.equal(seen.aggregate.length, 1)
  } finally {
    for (const dispose of disposers.reverse()) {
      try { await dispose() } catch { /* best effort */ }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
})
