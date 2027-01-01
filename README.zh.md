# DSH Cerebellum（小脑）

给 DeepSeek Harness（DSH）做的长任务后台记忆、上下文压缩与提示词缓存优化插件。包名 `dsh-incremental-context-compress`，`0.8.1`，MIT，零第三方依赖。

**[English README](./README.md)** · [安装](#怎么装) · [实测数据](#实测数据) · [配置](#配置)

![DSH 输入框下方的小脑开关](./docs/ui/compact-light.png)

## 我为什么写这个插件

用 DSH 跑长任务时，DeepSeek 老师经常有点傻傻的。开头交代好的约束、口径、不能碰的东西，跑着跑着就没了，最后要么跑偏，要么没按我想要的做。挺奇怪的，同样的活我在 Codex 里用 GPT 就很少这么憋屈。

翻了一遍 DSH 代码，大概看出门道了。

它原生的压缩很像概率论里的 **马尔可夫假设**。上下文涨到窗口的约 `90%`（至少留 `32K` 余量）就触发压缩：前面一大段收成一份摘要，只留最近约 `16%` 的原文，接着靠这份“上一刻的状态”往下跑。

省事，直觉上也说得通。可一旦遇上 A → B → C 这种跨阶段任务，毛病就露出来了。默认离现在越近越重要，那开头给的硬约束怎么办？A 阶段踩完坑才确认的前提条件怎么办？压过一两次，细节不是被磨平就是直接没了。等到 C 阶段报错，模型根本想不起回头看 A，只能从头瞎试。

小脑干的事其实很简单：替模型管记忆，但不打扰它干活。

一开始我也想过阶段一收口就主动改前缀折叠，省空间嘛。算完账发现不行——改一次前缀，提示词缓存就废一次，省下的 token 全贴进 cache miss 里了。

干脆把两件事拆开：

- **平时干活不碰前缀**（`tail-handoff`）。没靠近压缩线，一个字节都别动。缓存稳吃 98% 以上。
- **快压了再借壳整理**（`cache-fork`）。压力走到压缩线的 `72%`，后台发一次整理请求，原样重放主对话的 `system + tools + 历史` 和同一个 `reasoningEffort`，只在最后补一句指令。连后台自己都能吃到 `99.76%` 的缓存。花一点小钱，把目标、硬约束、依赖关系、重开条件（`reopenWhen`）、收口结论和暂缓旁支写进一份小账本。
- **官方压缩前递张小抄**。到了 `88%`，先把锚点卡冻结贴在尾部。真触发官方压缩时，渲染成**纯 Markdown 备忘**，塞在官方压缩指令前面。这样摘要很难把关键约束漏掉，也没有任何 XML 标签泄漏。

后台的思考过程（`reasoning`）直接丢掉，只留最终 JSON。DSH 原生会话日志一笔不改。

![小脑详情弹窗（深色模式）](./docs/ui/floating-dark.png)

## 实测数据

### Terminal-Bench v4.1（24 道最长题，已跑完）

![Terminal-Bench 4.1 小脑插件对比图](./docs/benchmarks/tb41-comparison.png)

选的是基线峰值最大的 24 道长上下文题，统一跑在 `deepseek-flash`（`effort=max`），**两组都 24/24 干净完工，0 异常**。定价按 DeepSeek 官方美元价格算：**谷价 `$0.003 / $0.15 / $0.60` 每 M，峰价 `$0.006 / $0.30 / $1.20` 每 M**（命中 / 未命中 / 输出）。下面把主对话、后台记忆、官方压缩和辅助调用全算在里面：

<table>
  <thead>
    <tr>
      <th align="left">对比项</th>
      <th align="right">DSH 原生（off）</th>
      <th align="right">小脑 0.8.1（on）</th>
      <th align="right">变化</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>通过率（24 题）</td>
      <td align="right">12 / 24（50.0%）</td>
      <td align="right"><strong>13 / 24（54.2%）</strong></td>
      <td align="right"><strong>+4.2 pp</strong>（赢 2 输 1）</td>
    </tr>
    <tr>
      <td>总墙钟耗时</td>
      <td align="right">46.6 小时</td>
      <td align="right"><strong>38.7 小时</strong></td>
      <td align="right"><strong>-17.0%（省 7.9h）</strong></td>
    </tr>
    <tr>
      <td>总 Token（输入 + 输出）</td>
      <td align="right">725.98M</td>
      <td align="right"><strong>675.05M</strong></td>
      <td align="right"><strong>-7.0%（省 50.93M）</strong></td>
    </tr>
    <tr>
      <td>总输入 Token（含后台+压缩）</td>
      <td align="right">717.48M</td>
      <td align="right"><strong>666.81M</strong></td>
      <td align="right"><strong>-7.1%（省 50.67M）</strong></td>
    </tr>
    <tr>
      <td>整体缓存命中率</td>
      <td align="right">98.82%</td>
      <td align="right">98.73%</td>
      <td align="right">-0.09 pp</td>
    </tr>
    <tr>
      <td>后台 cache-fork 命中率</td>
      <td align="right">—</td>
      <td align="right"><strong>99.76%</strong>（47 次 / 18.12M）</td>
      <td align="right">0 标记泄漏</td>
    </tr>
    <tr>
      <td>官方压缩次数（含备忘）</td>
      <td align="right">13（0）</td>
      <td align="right"><strong>9（8 / 9 = 89%）</strong></td>
      <td align="right">-4 次</td>
    </tr>
    <tr>
      <td>谷价总费用（USD）</td>
      <td align="right">$8.50</td>
      <td align="right"><strong>$8.19</strong></td>
      <td align="right"><strong>省 $0.31（-3.6%）</strong></td>
    </tr>
    <tr>
      <td>峰价总费用（USD）</td>
      <td align="right">$17.00</td>
      <td align="right"><strong>$16.38</strong></td>
      <td align="right"><strong>省 $0.62（-3.6%）</strong></td>
    </tr>
  </tbody>
</table>

没有“省一半”那种夸张账。算上多出来的 47 次后台调用，总账还是便宜了 `3.6%`（谷价省 `$0.31`，峰价省 `$0.62`）。总 token 少 **50.93M**，时间快 **7.9 小时**，还多过了一道题。够实在了。

### 如果我早三个月用上它能省多少？

顺手统计了自己过去 3 个月（`2026-09-29` ～ `2027-01-01`）在 DSH 里跑过的真实 API 用量（已剔除本地/自建模型）：

<table>
  <thead>
    <tr>
      <th align="left">个人 3 个月 DeepSeek 用量</th>
      <th align="right">实测累计</th>
      <th align="right">按 TB4.1 比例估算节省</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>调用次数</td>
      <td align="right">74,051 次</td>
      <td align="right">—</td>
    </tr>
    <tr>
      <td>总 Token（输入 + 输出）</td>
      <td align="right">20.59B（命中率 97.04%）</td>
      <td align="right"><strong>少烧约 1.45B（-7.0%）</strong></td>
    </tr>
    <tr>
      <td>谷价折算（USD）</td>
      <td align="right">$195.50</td>
      <td align="right"><strong>约省 $7.09（-3.6%）</strong></td>
    </tr>
    <tr>
      <td>峰价折算（USD）</td>
      <td align="right">$390.99</td>
      <td align="right"><strong>约省 $14.17（-3.6%）</strong></td>
    </tr>
  </tbody>
</table>

### Terminal-Bench-Science 0.1（评测中）

<table>
  <thead>
    <tr>
      <th align="left">对比项</th>
      <th align="right">DSH 原生（off）</th>
      <th align="right">小脑 0.8.1（on）</th>
      <th align="right">状态</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>通过率 / 总 Token / 缓存命中 / 费用</td>
      <td align="right">待补</td>
      <td align="right">待补</td>
      <td align="right">正在跑基线，出数后补齐</td>
    </tr>
  </tbody>
</table>

## 怎么装

从 GitHub 装（推荐固定完整 40 位 commit SHA 以便 DSH 插件管理器识别更新，详见 [v0.8.1 Release](https://github.com/ywsldxk/dsh-cerebellum/releases/tag/v0.8.1) 页面给出的 SHA）：

```bash
pnpm add "git+https://github.com/ywsldxk/dsh-cerebellum.git#v0.8.1"
```

或者本地零拷贝挂载，写进 DSH profile 的 `package.json`：

```json
{
  "dependencies": {
    "dsh-incremental-context-compress": "link:/path/to/dsh-incremental-context-compress"
  }
}
```

兼容 `Node >= 20` 和 DSH `0.3.0-rc.4` / `0.4.0-rc.1` / `0.4.1-alpha.1`。

## 怎么用

默认关着，不会背着你调 API。

在需要跑长任务的对话里，点输入框下面那个 **「小脑」** 开关，或者敲命令：

- `/ctxpack on` 开启当前对话
- `/ctxpack off` 关闭，立刻切回 DSH 原始上下文
- `/ctxpack status` 看当前账本状态和后台进度
- `/ctxpack refresh` 手动触发一次后台整理（不卡主对话）
- `/ctxpack project status` 看同项目区历史索引（只在有多条会话时启用）

点开旁边的展开按钮能看详情窗：依赖图、活跃节点、收口结论、暂缓旁支都在里面。

## 费用和隐私

- 后台直接复用当前对话的模型和供应商，不用第二套 key。额外调用在支持缓存的供应商上几乎不额外烧钱。
- 状态只存本地 `%DSH_HOME%/storages/dsh-incremental-context-compress/<profile>/`。不存 key，不改 DSH 原生日志。
- 零第三方运行时依赖，只用到 Node 内置模块、`react` 和 `react-dom`。

## 配置

51 个默认配置在 `cordis.patch.yml`（和 `lib/config.js` 一一对应），一般不用动。最常调的几个：

| 配置项 | 默认值 | 用途 |
|---|---:|---|
| `enabledByDefault` | `false` | 是否默认开启 |
| `injectMode` | `'tail-handoff'` | 平时不动前缀，临压尾注 |
| `injectIntoCompaction` | `true` | 官方压缩前注入纯 Markdown 备忘 |
| `handoffWarmupRatio` / `handoffInjectRatio` | `0.72` / `0.88` | 后台预热和冻结尾注的压缩压力比例 |
| `backgroundMode` | `'cache-fork'` | 复用主请求前缀和实际推理档位（无前缀时回退 `clean-incremental`） |
| `backgroundMaxTokens` / `timeoutMs` | `32768` / `180000` | 后台输出上限与超时（3 分钟） |
| `memoryMaxNodes` | `16` | 活跃账本最大节点数 |
| `memoryMainFocusMaxChars` | `4800` | 尾注渲染上限（超出按 `parked → folded → core` 边界裁剪） |
| `toolFailureRecall` | `true` | 工具失败时按需提示回源旧证据（冷却 `180000ms`） |

## 测试

```bash
npm test
```

本地 `71/71` 单测全过（覆盖 `tail-handoff`、`cache-fork` 档位继承、前缀指纹校验、`kickSeq` 排队防吞、`compaction/end` 取消、边界裁剪、Cordis 4.x `remote:commands` 兼容等）。

[MIT](./LICENSE)
