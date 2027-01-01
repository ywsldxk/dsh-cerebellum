export class FakeSession {
  constructor(id = 'session-test') {
    this.id = id
    this.messages = []
    this.header = {
      config: {
        provider: 'demo-provider',
        model: 'DeepSeek-V4.1-Flash',
        reasoningEffort: 'high',
        temperature: 0.2,
        maxTokens: 131072,
      },
    }
    this.n = 0
  }

  deriveMessages() {
    return this.messages
  }

  requestHeader() {
    return this.header
  }

  add(message) {
    this.n += 1
    this.messages.push(Object.freeze({
      id: `${this.id}-m${this.n}`,
      ...message,
    }))
    return this
  }

  system(text = 'SYSTEM PROMPT') {
    return this.add({ role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
  }

  context(kind, text) {
    return this.add({ role: 'user', content: [{ type: 'text', text }], source: { kind } })
  }

  human(text) {
    return this.add({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  }

  assistant(text, { toolCalls = [] } = {}) {
    return this.add({
      role: 'assistant',
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...toolCalls.map(([name, args, id]) => ({
          type: 'tool-call', id, name, arguments: JSON.stringify(args),
        })),
      ],
      source: { kind: 'model', provider: 'demo-provider', model: 'DeepSeek-V4.1-Flash' },
    })
  }

  assistantTools(calls) {
    return this.assistant('', { toolCalls: calls })
  }

  tool(text, id = 'call-1') {
    return this.add({
      role: 'tool',
      toolCallId: id,
      content: [{ type: 'text', text }],
      source: { kind: 'tool', callId: id },
    })
  }

  developer(text = 'tool update') {
    return this.add({ role: 'developer', content: [{ type: 'text', text }], source: { kind: 'tool-registry' } })
  }
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Stream a text answer; optionally wait for a gate and honor abort. */
export function scriptedStream(text, { gate = null, signal = null, finish = 'stop', error = null } = {}) {
  return (async function* () {
    if (gate !== null) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('aborted'))
        signal?.addEventListener('abort', onAbort, { once: true })
        gate.promise.then(resolve, reject)
      })
    }
    if (error !== null) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: error } } }
      return
    }
    if (text !== null) {
      yield { type: 'text-delta', index: 0, text }
    }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } }
    yield { type: 'finish', reason: { kind: finish } }
  })()
}

export class FakeLlm {
  constructor(handler) {
    this.handler = handler
    this.calls = []
    this.infoCalls = 0
  }

  stream(options) {
    this.calls.push(options)
    return this.handler(options, this.calls.length)
  }

  async resolveModelInfo() {
    this.infoCalls += 1
    return { provider: 'demo-provider', id: 'DeepSeek-V4.1-Flash', defaultMaxTokens: 65536 }
  }
}

export function mainRequest(session, overrides = {}) {
  return {
    provider: 'demo-provider',
    model: 'DeepSeek-V4.1-Flash',
    messages: session.deriveMessages(),
    tools: [{ name: 'tool_a', description: 'A', parameters: {} }],
    toolHistory: { tools: [], updates: [] },
    sessionId: session.id,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/** Build a realistic history with injected context and an agentic tool batch. */
export function seedConversation(session, turns = 5) {
  session.system()
  session.context('agent-instructions', 'WORKSPACE RULES: keep this verbatim')
  session.context('skill-catalog', 'SKILL CATALOG: keep this verbatim')
  session.human('TURN1: read file alpha and report')
  session.assistantTools([['read_file', { path: 'alpha.txt' }, 'call-a'], ['read_file', { path: 'beta.txt' }, 'call-b']])
  session.tool('ALPHA CONTENTS ' + 'A'.repeat(120), 'call-a')
  session.tool('BETA CONTENTS', 'call-b')
  session.assistant('TURN1 ANSWER: alpha was read successfully')
  session.context('runtime-context', 'RUNTIME CONTEXT: cwd is stable')
  for (let i = 2; i <= turns; i += 1) {
    session.human(`TURN${i}: continue task ${i}`)
    session.context('time-context', `TIME REMINDER ${i}`)
    session.assistant(`TURN${i} ANSWER: completed step ${i}`)
  }
  session.developer('DEVELOPER TOOL UPDATE: keep tools fresh')
  return session
}
