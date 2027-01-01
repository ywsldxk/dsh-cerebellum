import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULTS, normalizeConfig } from '../lib/config.js'
import { shouldTriggerBackground } from '../lib/messages.js'
import { applyLedgerPatch, buildIncrementalLedgerPrompt } from '../lib/task-memory.js'

test('0.7.0 lean trigger never wakes on small 10K-30K tool dumps or 4-message chatter', () => {
  const cfg = normalizeConfig({})
  assert.equal(cfg.backgroundReasoningEffort, 'none')
  assert.equal(cfg.backgroundMaxTokens, 32768)
  assert.equal(cfg.memoryMaxNodes, 16)
  assert.equal(cfg.memoryMainFocusMaxChars, 4800)

  // Single 15K tool dump -> MUST stay silent (0.6.0 fired on every 10K dump!).
  assert.equal(shouldTriggerBackground(2, 15000, cfg), false)
  // 4 short messages -> MUST stay silent (0.6.0 fired every 4 messages!).
  assert.equal(shouldTriggerBackground(4, 3000, cfg), false)
  // 16 tiny messages (<16K chars) -> still silent.
  assert.equal(shouldTriggerBackground(16, 8000, cfg), false)
  // 16 substantive messages (>=16K chars) -> wakes!
  assert.equal(shouldTriggerBackground(16, 20000, cfg), true)
  // Massive >=60K batch alone -> wakes!
  assert.equal(shouldTriggerBackground(6, 65000, cfg), true)
  // Manual force -> wakes!
  assert.equal(shouldTriggerBackground(1, 10, cfg, true), true)
})

test('0.7.0 prompt uses compact ledger outline (no giant JSON re-echo) and supports explicit first-turn no-op', () => {
  const ledger = {
    version: 2,
    goal: 'Finish TB4.1 benchmark cleanly',
    constraints: ['No C: writes'],
    focus: { nodeId: 'A', phase: 'impl', reason: 'coding' },
    nodes: [
      { id: 'A', title: 'Core implementation', tier: 'spine', status: 'active', summary: 'Editing messages.js', dependsOn: [], evidence: [1, 2] },
    ],
    conditions: [{ id: 'c1', if: 'no-python', because: 'alpine image', affects: ['A'], reopenWhen: '' }],
  }
  const prompt = buildIncrementalLedgerPrompt({
    currentLedger: ledger,
    transcript: '[#3] tool output',
    coveredCount: 4,
    language: 'en',
  })
  // Compact outline instead of raw JSON object with empty arrays.
  assert.match(prompt.user, /goal: Finish TB4\.1 benchmark cleanly/)
  assert.match(prompt.user, /- A \| spine\/active \| Core implementation: Editing messages\.js ev=\[1,2\]/)
  assert.doesNotMatch(prompt.user, /"foldedFrom":\[\]/)
  assert.doesNotMatch(prompt.user, /"rehydrateRules":\[\]/)

  // First-turn explicit no-op when baseLedger is null must NOT throw.
  const noop = applyLedgerPatch(null, '{"phaseClosed":false,"focus":{"nodeId":"init"},"foldIndices":[]}', { maxCovered: 4 })
  assert.equal(noop.ledger.nodes.length, 0)
  assert.deepEqual(noop.foldedIndices, [])
  assert.equal(noop.phaseClosed, false)
})
