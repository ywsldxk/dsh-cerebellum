import test from 'node:test'
import assert from 'node:assert/strict'
import {
  conversationOf,
  conversationFingerprint,
  computeCutoff,
  rewriteMessages,
  isConversationMessage,
  clipMiddle,
} from '../lib/messages.js'
import { normalizeConfig } from '../lib/config.js'
import { FakeSession, seedConversation } from './helpers.js'

test('config clamps dangerous values and defaults to opt-in', () => {
  const defaults = normalizeConfig()
  assert.equal(defaults.enabledByDefault, false)
  assert.equal(defaults.recentMessages, 8)
  const clamped = normalizeConfig({ recentMessages: -5, summaryMaxTokens: 1, timeoutMs: 1, enabledByDefault: 'yes' })
  assert.equal(clamped.recentMessages, 1)
  assert.equal(clamped.summaryMaxTokens, 64)
  assert.equal(clamped.timeoutMs, 1000)
  assert.equal(clamped.enabledByDefault, false)
})

test('only human/assistant/tool conversation is compressible; injected context is protected', () => {
  const session = seedConversation(new FakeSession(), 2)
  const conv = conversationOf(session.deriveMessages())
  assert.equal(conv.some(m => m.source?.kind === 'user' && m.content[0].text === 'TURN1: read file alpha and report'), true)
  assert.equal(isConversationMessage({ role: 'user', source: { kind: 'runtime-context' } }), false)
  assert.equal(isConversationMessage({ role: 'user', source: { kind: 'agent-instructions' } }), false)
  assert.equal(isConversationMessage({ role: 'user', source: { kind: 'skill-catalog' } }), false)
  assert.equal(isConversationMessage({ role: 'user', content: [{ type: 'text', text: 'request only' }] }), true)
  assert.equal(isConversationMessage({ role: 'developer', source: { kind: 'tool-registry' } }), false)
  assert.equal(conv.every(m => m.role !== 'system' && m.role !== 'developer'), true)
})

test('safe cutoff keeps recent messages and never splits a tool call from its result', () => {
  const a = { role: 'user' }
  const at = { role: 'assistant' }
  const t = { role: 'tool' }
  // Cutting at index 2 would start the tail at a tool result with its tool call in the prefix.
  const conversation = [a, at, t, at, a, at]
  assert.equal(computeCutoff(conversation, 4), 0)
  // Index 3 starts with an assistant continuing after the tool batch, so it is safe.
  assert.equal(computeCutoff(conversation, 3), 3)
  // Index 4 is a user turn boundary.
  assert.equal(computeCutoff(conversation, 2), 4)
  assert.equal(computeCutoff(conversation, 0), conversation.length)
  assert.equal(computeCutoff([a, at], 12), 0)
})

test('realistic conversation cutoff retains a safe recent tail', () => {
  const session = seedConversation(new FakeSession(), 5)
  const conv = conversationOf(session.deriveMessages())
  const cutoff = computeCutoff(conv, 6)
  assert.ok(cutoff > 0)
  assert.ok(conv.length - cutoff >= 6)
  const tail = conv[cutoff]
  assert.ok(tail.role === 'user' || (tail.role === 'assistant' && conv[cutoff - 1].role === 'tool'))
})

test('rewrite replaces only covered conversation, keeps injected context/system, drops developer/toolHistory', () => {
  const session = seedConversation(new FakeSession(), 4)
  const messages = session.deriveMessages()
  const originalJson = JSON.stringify(messages)
  const conv = conversationOf(messages)
  const covered = 6
  const fingerprint = conversationFingerprint(conv, covered)
  const snapshot = { summary: 'ROLLING FACT: alpha done', coveredCount: covered, fingerprint, updatedAt: 1766000000000 }
  const rewritten = rewriteMessages(messages, snapshot, 16000)
  assert.ok(Array.isArray(rewritten))
  assert.equal(JSON.stringify(messages), originalJson, 'frozen input must not be mutated')
  assert.equal(rewritten.some(m => m.role === 'developer'), false)
  const summaryMessage = rewritten.find(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'text' && b.text.includes('<rolling-summary')))
  assert.ok(summaryMessage)
  assert.ok(summaryMessage.content.some(b => b.type === 'text' && b.text.includes('ROLLING FACT: alpha done')))
  assert.ok(rewritten.some(m => m.role === 'system' && m.content[0].text === 'SYSTEM PROMPT'))
  assert.ok(rewritten.some(m => m.source?.kind === 'agent-instructions' && m.content[0].text.includes('keep this verbatim')))
  assert.ok(rewritten.some(m => m.source?.kind === 'skill-catalog'))
  assert.ok(rewritten.some(m => m.source?.kind === 'runtime-context'))
  assert.ok(rewritten.some(m => m.source?.kind === 'time-context' && m.content[0].text === 'TIME REMINDER 2'))
  // Tail conversation messages are the exact immutable originals.
  const rewrittenConv = conversationOf(rewritten)
  const synthetic = rewrittenConv[0]
  assert.ok(synthetic.content[0].text.includes('<rolling-summary'))
  for (let i = 0; i < conv.length - covered; i += 1) {
    assert.equal(rewrittenConv[i + 1], conv[covered + i])
  }
})

test('stale fingerprint or covered count invalidates a snapshot', () => {
  const session = seedConversation(new FakeSession(), 3)
  const messages = session.deriveMessages()
  const conv = conversationOf(messages)
  const snapshot = {
    summary: 'old',
    coveredCount: 4,
    fingerprint: conversationFingerprint(conv, 4),
    updatedAt: 1766000000000,
  }
  assert.ok(rewriteMessages(messages, snapshot, 16000))
  // Simulate DSH native compaction replacing an early message.
  const changed = [...messages]
  const firstHuman = changed.findIndex(m => m.source?.kind === 'user')
  changed[firstHuman] = { ...changed[firstHuman], content: [{ type: 'text', text: 'replaced by native compaction' }] }
  assert.equal(rewriteMessages(changed, snapshot, 16000), null)
  assert.equal(rewriteMessages(messages, { ...snapshot, coveredCount: 999 }, 16000), null)
  assert.equal(rewriteMessages(messages, { ...snapshot, summary: '   ' }, 16000), null)
})

test('clipMiddle keeps head and tail with an explicit omission marker', () => {
  const text = 'HEAD-' + 'x'.repeat(5000) + '-TAIL'
  const clipped = clipMiddle(text, 400)
  assert.ok(clipped.startsWith('HEAD-'))
  assert.ok(clipped.endsWith('-TAIL'))
  assert.ok(clipped.includes('chars omitted'))
  assert.ok(clipped.length < 450)
})
