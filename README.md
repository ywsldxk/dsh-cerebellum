# Cerebellum (`dsh-incremental-context-compress`)

A cache-friendly background memory, context compression, and agent memory plugin for long-context tasks in DeepSeek Harness (DSH), built around prompt caching (`tail-handoff` + `cache-fork`). Version `0.8.1`, MIT, zero third-party runtime dependencies.

**[中文说明 (README.zh.md)](./README.zh.md)** · [Install](#install) · [Benchmarks](#benchmarks) · [Config](#configuration)

![Compact Cerebellum switch in the DSH composer dock](./docs/ui/compact-light.png)

## Why I built this

Running long tasks in DSH, DeepSeek sometimes felt weirdly forgetful. Hard constraints and expectations I spelled out at the start would quietly vanish thirty steps later, and the task would wander off. Oddly enough, using GPT in Codex rarely gave me that headache.

Reading through DSH's code made it click.

Its native compaction acts a lot like a **Markov assumption**. Around `90%` of the context window (with at least `32K` headroom), it collapses everything earlier into a summary state, keeps roughly the latest `16%` verbatim, and carries on from there.

Simple. Intuitive. Until you hit an A → B → C multi-stage task. Treating recency as importance means a constraint from turn one or a precondition verified in stage A gets smoothed away after a compaction or two. When stage C breaks, the model never thinks to re-check stage A. It just starts guessing.

So I built **Cerebellum** to watch memory in the background without getting in the way.

Rewriting the prefix eagerly whenever a stage finishes sounds clever on paper. In practice, every rewrite breaks the KV prefix cache, and the extra cache misses eat whatever tokens you saved.

Splitting the two jobs worked much better:

- **Leave the prefix alone during normal turns** (`tail-handoff`). Below the compaction neighborhood, not a single byte moves. Cache hits stay above 98%.
- **Borrow the warm prefix near compaction** (`cache-fork`). At `72%` of the compaction trigger, a background curator replays the main request's `system + tools + history` with the same `reasoningEffort`, adding a short instruction at the end. Even the background call hits **`99.76%`** cache. It distills goals, hard constraints, dependencies, `reopenWhen` triggers, folded conclusions, and parked branches into a compact ledger.
- **Slip plain-Markdown notes into official compaction**. At `88%`, the anchor card freezes onto the tail. Right before DSH compacts, it gets rendered as **plain Markdown** ahead of the native compaction instruction. Key rules survive the summary, and no XML tags leak out.

Raw `reasoning` tokens are tossed. Only the final JSON ledger is kept. Native DSH session logs stay untouched.

![Cerebellum detail modal (dark mode)](./docs/ui/floating-dark.png)

## Benchmarks

### Terminal-Bench v4.1 (24 longest tasks, completed)

![Terminal-Bench 4.1 comparison chart (Cerebellum vs native DSH)](./docs/benchmarks/tb41-comparison.png)

The 24 longest-context tasks in `TB4.1`, run on `deepseek-flash` (`effort=max`). **Both arms finished 24/24 cleanly with 0 exceptions.** Priced at DeepSeek's official USD rates (**off-peak `$0.003 / $0.15 / $0.60` per 1M**, **peak `$0.006 / $0.30 / $1.20` per 1M** for cache hit / cache miss / output). Totals below include every call (main, background, compaction, and aux):

<table>
  <thead>
    <tr>
      <th align="left">Metric</th>
      <th align="right">DSH Native (off)</th>
      <th align="right">Cerebellum 0.8.1 (on)</th>
      <th align="right">Delta</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>Pass rate (24 tasks)</td>
      <td align="right">12 / 24 (50.0%)</td>
      <td align="right"><strong>13 / 24 (54.2%)</strong></td>
      <td align="right"><strong>+4.2 pp</strong> (2 wins, 1 loss)</td>
    </tr>
    <tr>
      <td>Total wall time</td>
      <td align="right">46.6 h</td>
      <td align="right"><strong>38.7 h</strong></td>
      <td align="right"><strong>-17.0% (-7.9 h)</strong></td>
    </tr>
    <tr>
      <td>Total tokens (in + out)</td>
      <td align="right">725.98M</td>
      <td align="right"><strong>675.05M</strong></td>
      <td align="right"><strong>-7.0% (-50.93M)</strong></td>
    </tr>
    <tr>
      <td>Total input tokens</td>
      <td align="right">717.48M</td>
      <td align="right"><strong>666.81M</strong></td>
      <td align="right"><strong>-7.1% (-50.67M)</strong></td>
    </tr>
    <tr>
      <td>Overall cache hit rate</td>
      <td align="right">98.82%</td>
      <td align="right">98.73%</td>
      <td align="right">-0.09 pp</td>
    </tr>
    <tr>
      <td>Background cache-fork hit</td>
      <td align="right">—</td>
      <td align="right"><strong>99.76%</strong> (47 calls / 18.12M)</td>
      <td align="right">0 marker leaks</td>
    </tr>
    <tr>
      <td>Official compactions (with notes)</td>
      <td align="right">13 (0)</td>
      <td align="right"><strong>9 (8 / 9 = 89%)</strong></td>
      <td align="right">-4 compactions</td>
    </tr>
    <tr>
      <td>Off-peak cost (USD)</td>
      <td align="right">$8.50</td>
      <td align="right"><strong>$8.19</strong></td>
      <td align="right"><strong>-$0.31 (-3.6%)</strong></td>
    </tr>
    <tr>
      <td>Peak cost (USD)</td>
      <td align="right">$17.00</td>
      <td align="right"><strong>$16.38</strong></td>
      <td align="right"><strong>-$0.62 (-3.6%)</strong></td>
    </tr>
  </tbody>
</table>

No exaggerated "50% cheaper" claim here. Even after paying for all 47 background passes, the bill came out `3.6%` lower (`-$0.31` off-peak / `-$0.62` peak). Total tokens dropped by `50.93M`, wall time dropped by `7.9` hours, and one extra task passed. Good trade.

### What if I had used it three months earlier?

Out of curiosity, I added up my own real API usage in DSH over the past 3 months (`2026-09-29` – `2027-01-01`, excluding local/self-hosted models):

<table>
  <thead>
    <tr>
      <th align="left">3-month personal DeepSeek usage</th>
      <th align="right">Measured total</th>
      <th align="right">Projected savings (at TB4.1 rate)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>API calls</td>
      <td align="right">74,051</td>
      <td align="right">—</td>
    </tr>
    <tr>
      <td>Total tokens (in + out)</td>
      <td align="right">20.59B (97.04% hit)</td>
      <td align="right"><strong>~1.45B saved (-7.0%)</strong></td>
    </tr>
    <tr>
      <td>Off-peak equivalent (USD)</td>
      <td align="right">$195.50</td>
      <td align="right"><strong>~$7.09 saved (-3.6%)</strong></td>
    </tr>
    <tr>
      <td>Peak equivalent (USD)</td>
      <td align="right">$390.99</td>
      <td align="right"><strong>~$14.17 saved (-3.6%)</strong></td>
    </tr>
  </tbody>
</table>

### Terminal-Bench-Science 0.1 (in progress)

<table>
  <thead>
    <tr>
      <th align="left">Metric</th>
      <th align="right">DSH Native (off)</th>
      <th align="right">Cerebellum 0.8.1 (on)</th>
      <th align="right">Status</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>Pass rate / tokens / cache hit / cost</td>
      <td align="right">TBD</td>
      <td align="right">TBD</td>
      <td align="right">Baseline running; will update when done</td>
    </tr>
  </tbody>
</table>

## Install

From GitHub (pinned to a full 40-char commit SHA so DSH Plugin Manager treats it as updatable — see the [Releases](https://github.com/ywsldxk/dsh-cerebellum/releases/tag/v0.8.1) page for the exact `v0.8.1` SHA):

```bash
pnpm add "git+https://github.com/ywsldxk/dsh-cerebellum.git#v0.8.1"
```

Or link locally in your DSH profile `package.json`:

```json
{
  "dependencies": {
    "dsh-incremental-context-compress": "link:/path/to/dsh-incremental-context-compress"
  }
}
```

Requires `Node >= 20`. Compatible with DSH `0.3.0-rc.4`, `0.4.0-rc.1`, and `0.4.1-alpha.1`.

## Usage

Off by default. Nothing runs unless you turn it on.

Click the **Cerebellum** switch below the composer box, or run:

- `/ctxpack on` — enable for the current conversation
- `/ctxpack off` — disable and switch back to raw DSH context
- `/ctxpack status` — inspect ledger state and background status
- `/ctxpack refresh` — run a non-blocking background curation pass
- `/ctxpack project status` — inspect the optional cross-session project index

Hit the expand button next to the switch for the detail modal (dependency graph, active nodes, folded conclusions, parked branches).

## Cost & Privacy

- Reuses the model and provider already configured in your conversation (no second key). Cache hits stay high on caching providers.
- State stays local under `%DSH_HOME%/storages/dsh-incremental-context-compress/<profile>/`. No API keys saved, no native logs touched.
- Zero third-party runtime dependencies (Node built-ins, `react`, `react-dom`).

## Configuration

All 51 keys live in `cordis.patch.yml` (matched with `lib/config.js`). The main ones:

| Key | Default | Notes |
|---|---:|---|
| `enabledByDefault` | `false` | Opt-in per conversation |
| `injectMode` | `'tail-handoff'` | Leave prefix alone; inject near compaction |
| `injectIntoCompaction` | `true` | Inject plain-Markdown notes before DSH compaction |
| `handoffWarmupRatio` / `handoffInjectRatio` | `0.72` / `0.88` | Warmup and tail-injection pressure thresholds |
| `backgroundMode` | `'cache-fork'` | Replay main prefix + actual effort (`clean-incremental` fallback) |
| `backgroundMaxTokens` / `timeoutMs` | `32768` / `180000` | Background output cap and 3-min timeout |
| `memoryMaxNodes` | `16` | Max active ledger nodes |
| `memoryMainFocusMaxChars` | `4800` | Handoff card cap (`parked → folded → core` boundary drop) |
| `toolFailureRecall` | `true` | Remind the model to recall earlier evidence on failure (`180000ms` cooldown) |

## Tests

```bash
npm test
```

`71/71` unit tests pass locally (`tail-handoff`, `cache-fork` effort inheritance, prefix fingerprinting, `kickSeq` retry queueing, `compaction/end` abort, boundary-priority truncation, Cordis 4.x `remote:commands` access, and i18n parity).

[MIT](./LICENSE)
