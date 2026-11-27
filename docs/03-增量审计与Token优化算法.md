# 03 · 增量审计与 Token 优化算法

> 目标：**多轮开发下，审计成本随"变更量"增长，而不是随"轮数 × 项目规模"增长。**
> 状态：待拍板 · 版本 v0.1 · 本文是 M5 的实现依据，含公式、伪代码、失效矩阵与算例。

---

## 1. 问题定义：三种"重复"才是 token 黑洞

| 重复类型 | 表现 | 本质 | 本设计的解法 |
|---|---|---|---|
| **R1 同内容重复审计** | 每轮把没改过的 40 个模块再喂一遍 | 没做变更检测 | 三层指纹 + Merkle 变更闭包（§3） |
| **R2 同问题重复判定** | 同一个 P2 问题每轮都被重新发现、重新解释 | 没做问题生命周期 | Finding 稳定 ID + 基线差分（§5） |
| **R3 同类型问题重复出现** | "缺错误处理""命名不一致"每轮换个文件再来一次 | 没做知识沉淀 | 审计即编译：LLM 发现 → 确定性规则（§8） |

> 一句话：**R1 用哈希消灭，R2 用状态机消灭，R3 用编译消灭。** 三者叠加后 LLM 只处理"真正新出现的、需要判断的"东西。

---

## 2. 总体漏斗（每轮审计经过 6 层过滤）

```
 全仓文件 (n=320)
   │ ① stat 预筛（mtime+size 未变直接跳过，不读文件）
   ▼
 读取 ≤ 变更文件
   │ ② rawHash 未变 → 内容未变
   ▼
 raw 变更文件
   │ ③ astHash 相同 → 仅格式/空白/注释差异（"伪变更"）
   ▼
 实质变更文件
   │ ④ 汇总到模块 Merkle → 变更模块 + 一跳反向依赖
   ▼
 审计集合 A（通常 3–8 个模块，而不是 40 个）
   │ ⑤ 风险预算分配（B=8000 tokens）→ 只把最值得看的放进去
   ▼
 送 LLM 的 token
   │ ⑥ finding 生命周期 + 规则编译 → 已解决/已豁免/已规则化的问题不再问
   ▼
 实际花费
```

**实测目标（M5 验收）**：典型单轮 L1 审计落在 **4–8k tokens**（40 模块项目），相对全量 LLM 审计节省 **≥80%**。

---

## 3. 指纹体系（消灭 R1）

### 3.1 三层哈希

| 哈希 | 计算对象 | 用途 | 成本 |
|---|---|---|---|
| `rawHash` | 文件原始字节（sha256，16KB 分块流式） | 内容是否变化 | 低（I/O 主导） |
| `astHash` | tree-sitter AST 的规范序列化（去掉注释、空白、尾逗号；保留标识符/字面量/结构） | 区分"实质变更"与"伪变更" | 中（需解析） |
| `moduleHash` | 模块内所有文件 rawHash + 子模块 moduleHash 的有序拼接 | Merkle 增量定位 | 极低（增量更新） |
| `treeHash` | 所有顶层 moduleHash 的有序拼接（= Merkle 根） | 整轮幂等/跳过判定 | O(1) |

```ts
// 规范化 AST 序列化：只保留结构，使格式化工具不产生语义差异
function astHash(ast: Tree, lang: Lang): string {
  const parts: string[] = [];
  walkPreorder(ast.rootNode, (n) => {
    if (n.type === 'comment' || n.type === 'line_comment' || n.type === 'block_comment') return;
    parts.push(n.type);
    if (n.childCount === 0) parts.push(n.text);          // 叶子：标识符/字面量原文
  });
  return sha256(parts.join('\u0001'));
}
```

> 注意：**不排序 import、不规范化字面量**——这些可能有语义（side-effect 顺序、字符串内容）。宁可把"伪变更"判少，也不能把"真变更"判成没变故而漏审。

### 3.2 模块划分算法

```
输入：项目根、语言识别结果、可选 modules.map（人工/智能体覆盖）
1) 若 modules.map 存在 → 以其为准（每个条目：path, name, kind, exclude[]）
2) 否则自动划分：
   a. 取"模块根候选"：src/、app/、lib/、packages/*/、以及包含 __init__.py / index.ts 的二级目录
   b. 每个候选目录 = 一个模块；根级散文件按语言放进 "<lang>-root" 模块
   c. 单模块文件数 > 80 或 LOC > 8000 → 按子目录递归一分为多
   d. 默认排除：node_modules, .venv, venv, dist, build, out, .next, target, vendor, .git, .aihub,
      coverage, __pycache__, *.min.*, 以及 .aihubignore 中的条目
3) 计算每个模块的：文件列表、LOC、导出符号（tree-sitter query）、import 边
4) 由 import 边构建反向依赖图 G（谁依赖我）
```

### 3.3 增量与变更闭包

```ts
function planAudit(prev: Baseline, cur: RepoState, cfg: AuditConfig): AuditPlan {
  // ① 整轮等价：什么都没变 → 零成本跳过
  if (cur.treeHash === prev.treeHash) return { kind: 'NOOP' };

  // ② 只有文档/配置变化
  const changed = diffModules(prev.modules, cur.modules);          // 对比 moduleHash
  if (changed.size === 0) return { kind: 'DOC_ONLY' };             // 只做 L0 文档检查

  // ③ 伪变更剔除（astHash 相同 → 不送 LLM，但计入"格式化"统计）
  const substantive = [...changed].filter(m => cur.modules[m].astHash !== prev.modules[m].astHash);

  // ④ 一跳反向依赖：改了下层 API，上层消费者要一起看
  const neighbors = new Set();
  for (const m of substantive) for (const c of cur.graph.reverseDeps[m] ?? []) neighbors.add(c);

  // ⑤ 全局触发器
  const global = hasChanged(cur, prev, ['package.json','pyproject.toml','uv.lock','pnpm-lock.yaml',
                                       'tsconfig.json','.eslintrc*','ruff.toml','Dockerfile','src/main.*']);

  return {
    kind: 'INCREMENTAL',
    deterministic: { all: true, files: cur.files },                       // L0 永远全量（成本≈0）
    llm: {
      changed: [...substantive],
      consumers: [...neighbors].filter(m => !substantive.has(m)),
      global,                                                             // true → 追加全局一致性检查
      skipped: [...changed].filter(m => !substantive.has(m)),             // 伪变更（节省解释）
    },
  };
}
```

**成本**：整轮跳过 O(1)；模块定位 O(模块数)；文件哈希只算 stat 变化的文件（stat 缓存表 `path→(mtime,size,rawHash,astHash)` 持久在 SQLite）。

### 3.4 伪变更分类器（避免"改个空格也审计"）

| 判定 | 条件 | 动作 |
|---|---|---|
| 无变更 | rawHash 相同 | 全跳过 |
| **仅格式** | rawHash 变、astHash 不变、且 diff 中非空白行占比 <5% | 跳过 LLM；L0 跑格式化一致性检查；记 `format-only` |
| **仅注释** | AST 树相同但注释文本变 | 跳过 LLM；L0 检查"删除注释"（可能丢失文档）并提示 |
| **批量重排** | 单次提交中 >60% 文件 rawHash 变、astHash 不变 | 识别为格式化工具批量作用 → 只跑 L0 + 记事件 |
| 实质变更 | astHash 变 | 进入 §7 预算分配 |

> 安全阀：伪变更分类只影响 **LLM 审计**，L0 确定性检查始终全量（成本≈0），所以不存在"改坏但没查"。

### 3.5 缓存失效矩阵（正确性的核心，必须逐条有测试）

| 变化 | 失效对象 | 不失效 |
|---|---|---|
| 文件内容（实质） | 该模块 moduleHash、LLM 缓存、上下文缓存、findings 复核 | 其他模块 |
| 文件内容（伪变更） | rawHash/moduleHash；LLM 缓存**保留**（因为语义相同，用 astHash 做 key 的一部分） | LLM 缓存 |
| 模块内符号导出 | 该模块 + 一跳消费者的上下文缓存 | L0 规则库 |
| 分析器版本 | 全部 `analyzerKey` 相关缓存（含 L0 结果） | 用户可写的 context 文档 |
| 规则库（rulesetHash） | L0 结果缓存、findings（按规则增量重算） | LLM 账本 |
| Prompt 模板版本 | 全部 `llmKey` | L0 |
| 模型更换 | 全部 `llmKey` | L0 |
| `.aihubignore` | 文件集合、模块树 | 其他 |
| 依赖/配置/入口变化 | 全局检查、上下文缓存 | 各模块 L0 |

---

## 4. 缓存体系（三级 + 幂等）

### 4.1 层级

| 层 | Key | Value | 命中收益 | TTL/容量 |
|---|---|---|---|---|
| **L1 分析缓存** | `sha256("l0"+analyzerVer+moduleHash+rulesetHash+lang)` | 该模块 L0 结果 JSON | 省 CPU | 30 天 / 200MB |
| **L2 LLM 缓存** | `sha256("llm"+tmplVer+model+moduleHash+neighborApiHashes+rulesetHash+schemaVer)` | 判定结果 JSON | 省 token | 90 天 / 无上限（按 LRU 5000 条） |
| **L3 上下文缓存** | `sha256("ctx"+compilerVer+taskSig+diffHash+level+budget+setHash)` | 上下文包 | 省 CPU + 稳定输出 | 7 天 / 500 条 |
| 幂等 run | `runId = sha256(treeHash+mode+rulesetHash+model+tmplVer)` | 审计报告引用 | 重复点击 0 成本 | 永久 |

### 4.2 LLM 调用规范（省 token 的细节）

1. **一次调用审一批**：指令+输出 schema 只付一次（~1.2k），而不是每个模块付一次（×N）。
2. **只给 diff + 签名**：变更文件给 hunk + 上下文 3 行；未变更消费者只给导出签名。
3. **结构化输出**：要求 JSON（findings 数组，字段 `rule,severity,file,line,evidence,fix_hint`），禁止让模型写长篇分析。
4. **不要求解释"为什么没问题"**：只输出问题；无问题返回空数组（省下大量"我检查了…没有问题"）。
5. **模板版本化**：`promptTemplateVersion` 进缓存 key，改模板自动失效，避免"悄悄用了旧结论"。
6. **温度 0** + 固定 system prompt → 提高缓存命中与结果一致性。
7. **token 计数按模型校准**：优先用对应提供方的 tokenizer；没有则用保守估算（1 个汉字 ≈1.6 tokens），并在报告里标注误差。换模型会让预算口径漂移，前后对比必须用同一把尺子。
8. **语义缓存只用于解释文案**：命中阈值 ≥0.97 且必须再校验一次，不进审计结论主链路（误命中代价太高）。

### 4.3 幂等

用户连点"运行审计"、或中断后重试时：`runId` 已存在且 `completed` → 直接返回原报告（并对 UI 显示"复用上次结果，0 token"）。只有 `treeHash` 或 `rulesetHash` 变化才会产生新 run。

---

## 5. Finding 生命周期与稳定 ID（消灭 R2）

### 5.1 稳定指纹

```ts
findingKey = sha256([
  ruleId,                      // 规则/检查项标识（如 structure.max-depth / llm.unhandled-error）
  normalizedRelPath,           // 归一化相对路径（小写盘符、统一分隔符）
  normalizeSnippet(codeSnippet),// 去空白/去注释后的片段哈希（定位"同一个问题"，容忍行号漂移）
  lineBucket(line, 10),        // 行号取整到 10 的桶，容忍小范围移动
].join('|'))
```

> 与 SARIF `partialFingerprints` 语义对齐：**行号只作 hint**（`lineBucket`），真正的身份 = 规则 + 路径 + 归一化片段 + 上下文哈希。这样代码上下移动不会把老问题当新问题重新判定，也不会把不同问题误合并。

### 5.2 状态机

```
        ┌──────────── 代码变更后复检命中 ────────────┐
        ▼                                          │
   [open] ──修复/验证通过──▶ [resolved] ──再次出现──┘
      │  ▲
      │  └── 人工/智能体带理由豁免 ──▶ [waived]（永久不再报，除非规则版本变）
      └── 文件/片段已不存在 ──▶ [stale] ──清理──▶ (归档)
```

### 5.3 基线差分（每轮只处理增量）

```ts
function diffFindings(prev: Finding[], cur: Finding[]) {
  const prevMap = indexBy(prev, f => f.key);
  const curSet  = new Set(cur.map(f => f.key));
  return {
    new:     cur.filter(f => !prevMap.has(f.key)),
    still:   cur.filter(f => prevMap.has(f.key)),
    resolved: prev.filter(f => !curSet.has(f.key) && f.status === 'open')
                .map(f => ({...f, status: 'resolved', resolvedAt: now})),
    reopened: cur.filter(f => prevMap.get(f.key)?.status === 'resolved'),
  };
}
```

- 只有 `new` 会进入 LLM 判定（`still` 若 severity 高可抽样复核，默认 0）。
- `resolved` 自动处理，不需要任何模型调用。
- `waived` 存规则+理由+到期（默认永不过期），除非规则版本升级。
- **跨轮报告只写 delta**：`+3 new, -5 resolved, 2 reopened`。

### 5.4 去重与聚合

- 同一规则在同一模块出现 >20 次 → 聚合为一条"批量问题"（带样本 3 例 + 计数），避免刷屏与浪费判定。
- 同 `ruleId` 跨模块出现 → UI 按规则聚合展示。
- 同一根因（如"缺少统一错误处理"）→ 允许在 `TASKS.md` 建一条根因工单，关联多个 findings。

---

## 6. 风险评分与预算分配（把 token 花在刀刃上）

### 6.1 风险分

```
risk(m) = 0.30·churn + 0.20·centrality + 0.20·complexity + 0.15·testGap + 0.10·findingsOpen + 0.05·ageDecay

churn        = 1 − exp(−commits_30d(m) / 5)                     // 近 30 天提交次数
centrality   = log(1+fanIn(m)) / log(1+maxFanIn)                 // 被多少模块依赖
complexity   = min(1, cyclomatic_avg(m) / 40)                    // tree-sitter 圈复杂度近似
testGap      = 1 − min(1, testLOC(m)/srcLOC(m) / 0.5)            // 测试覆盖代理
findingsOpen = min(1, Σ severityWeight / 20)                     // P0=8 P1=4 P2=2 P3=1
ageDecay     = 0.5 ^ (daysSinceTouched(m) / 30)                  // 越久没动的越不紧急
```

### 6.2 预算分配（带保底的贪心背包）

```ts
function allocateBudget(items: RiskItem[], B: number): ModuleSel[] {
  const OVERHEAD = 1200;                       // system + schema + 输出预留
  let remain = B - OVERHEAD;

  // ① 保底：带 P0/P1 未决发现的必审（风险最高）
  const must = items.filter(i => i.openP0P1 > 0);
  for (const i of must) remain -= i.estTokens;

  // ② 其余按 "风险/成本" 降序填充
  const rest = items.filter(i => !must.includes(i))
                    .sort((a,b) => b.risk/b.estTokens - a.risk/a.estTokens);
  const picked = [...must];
  for (const i of rest) {
    if (i.risk < 0.35) break;                  // 低风险直接放弃（下一轮可能自然降到）
    if (i.estTokens <= remain) { picked.push(i); remain -= i.estTokens; }
  }
  return picked;                                // 剩余预算不使用（不做"凑满"）
}
```

> 设计取向：**宁可少审，不刷满预算**。未审模块在报告里明确列出（"本轮因预算跳过 2 个，风险 0.41/0.38"），下轮可续；这让成本可控且可解释。

---

## 7. 上下文编译器（也是省 token 的核心，见 01 §8）

### 7.1 图排序公式（参数对齐 aider repo map 的实现）

在符号依赖图 G(V,E) 上做**个性化 PageRank**，种子 S = {本次 diff 文件、任务意图命中、上次交接提到}：

```
r = α·Mᵀ·r + (1−α)·p        α = 0.85，max_iter = 100，tol = 1e-6（通用实现默认值）
p = 100/N 分配给种子节点（其余为 0）
边权  w = mul · √ref_count
      mul：变更/对话相关文件作源 ×50；被提及的标识符 ×10；
           长标识符（snake/kebab/camel 且 len≥8）×10；以下降权 ×0.1：`_` 前缀、被 >5 处定义
rank(v) = PR(v) · (1 + 0.5·isSeed(v)) · langWeight(v)     langWeight：源码 1.0、文档 0.6、配置 0.4
预算装箱：按 rank 降序二分（接受 ±15% token 误差），超出即降级为签名行
```

复杂度 `O(iters·|E|)`；40 模块 / 320 文件的项目约 20–40ms，可缓存（diff 未变则复用）。
来源：aider `repomap.py` + networkx PageRank 默认参数（见 §16 参考）。

### 7.2 预算装箱（保证不超预算）

```
按 rank 降序依次尝试放入：
  - 变更文件：给 diff + 完整函数体
  - 未变更文件：给"导出签名 + 1 行注释"（每文件约 40–120 tokens）
  - 超预算则降级为"文件名 + 一句话职责"
  - 文档：按章节切块，只取命中排名前 3 的块
装箱结束再裁掉与任务无关的引用（保留固定骨架：身份/命令/红线/看板）
```

输出固定骨架 + 动态内容，并返回 `{ tokens, hash, included[], omitted[] }`；`omitted` 告诉智能体"还有哪些没给你，可再要"——避免它瞎猜。

---

## 8. 审计即编译（消灭 R3，本设计最有"复利"的部分）

### 8.1 触发条件

同一规则/模式满足任一：
- 同类问题出现 ≥ **3** 次且跨 ≥ **2** 个会话；
- 某条人工/LLM 建议被重复采纳 ≥ 2 次；
- 你手动标记"这条值得做成规则"。

### 8.2 流水线

```
候选模式 ──① 抽象──▶ 规则草案（Semgrep YAML / ESLint rule / Ruff rule）
        ──② 回放验证──▶ 在历史代码快照上跑，算 precision/recall
        ──③ 精度门槛──▶ precision ≥0.90 自动启用；0.80–0.90 需你点一次批准
        ──④ 落库──▶ .aihub/rules/<id>.yml + 正负样本测试 + 来源溯源
        ──⑤ 生效──▶ 此后由 L0 免费复检，LLM 不再判定此类问题
        ──⑥ 监控──▶ 后续 20 次命中里误报率 >10% → 自动停用并提示
```

### 8.3 示例（真实形态）

```yaml
# .aihub/rules/generated/py-unhandled-io-error.yml
id: py-unhandled-io-error
message: 文件 IO 未处理异常（历史 3 次由 LLM 发现，已固化为规则）
severity: P2
languages: [python]
rule:
  pattern: |
    with open($P) as $F:
        $BODY
  # 且函数内无 try/except
  patterns:
    - pattern-not-inside: |
        try:
            ...
        except ...:
            ...
metadata:
  source: llm-compiled
  provenance: [finding:F-3a91, finding:F-7c02, finding:F-91be]
  precision: 0.94
  created_at: 2026-11-27
```

> **工程与法务注意（已核实）**
> - Semgrep 社区版（CE）引擎为 **LGPL-2.1**：随桌面软件分发需遵守 LGPL（以独立进程调用最稳，最终以法务确认为准）。
> - 官方 registry 规则使用 **Semgrep Rules License v1.0，不可再分发** → 内置规则只能是我们自己编写或由本项目编译生成，禁止打包官方规则集。
> - CE 在 Windows 的原生可用性与性能需实测；不达标时降级为：**自研 AST 匹配器（默认）+ ESLint / Ruff 成熟生态**，规则编译产物同时输出这两种格式。
> - 编译规则必须先在历史快照 `--dry-run` 回放，精度门槛不达标不启用；规则来源、正负样本、精度、命中次数全部可追溯。

### 8.4 防规则爆炸

- 每项目规则上限 **50** 条；超出需归档旧规则。
- 每条规则必须有：来源、正负样本、精度、启用状态、最后命中时间。
- 规则错误导致的误报可一键 `waive`（按规则+路径豁免，不污染 finding）。
- 规则库分两层：`builtin`（工具自带，跨项目共享）+ `generated`（本项目编译）。
- **跨项目复用**：`_cache/rules-global/` 里同一语言同一模式的规则可被新项目直接引用（只审一次，处处免费）。

### 8.5 提示词级"编译"

重复出现的是**指令性要求**（如"新增模块必须登记到 modules.map"）时，不生成代码规则，而是写入 `context/conventions.md` 一条 → 此后每次上下文包都带（成本 1 行），比每轮让 LLM 重新发现便宜两个数量级。

---

## 9. 降级与"工单模式"

| 情况 | 行为 |
|---|---|
| 无 API Key 且无可用 CLI | 跳过 L1 LLM；生成 `audit/tickets/<runId>.md`：含 diff 摘要、涉及模块、检查清单、期望输出 JSON schema |
| 预算耗尽 | 同上；已审部分照常入库 |
| 断网 | L0 正常；L1 入队，恢复后自动执行（可关） |
| 模型返回不合 schema | 重试 1 次（带错误提示），仍失败 → 记 `LLM_FAILED`，不污染 findings |
| 用户拒绝某类审计 | 配置里关闭对应检查；报告显示"已关闭" |

工单可被任意智能体执行：`aihub audit import --run <id> --file result.json` 回填，之后流程与自动模式一致（含规则编译候选）。

---

## 10. 数量级算例（用于验收与 UI 展示口径）

**场景**：40 个模块 / 320 个源文件 / 每模块平均 1800 tokens 源码；30 轮开发，每轮平均改 3 个模块；里程碑 2 次全量。

| 方案 | 单轮成本 | 30 轮总成本 | 相对基线 |
|---|---|---|---|
| 朴素全量（每轮把所有模块全文喂 LLM） | 40×1800 + 40×800 ≈ **104k** | **3.12M** | 100% |
| 仅去重/缓存（不做增量） | 仍有整仓扫描与解释 | ~2.0M | 64% |
| **本设计（增量+缓存+生命周期）** | 1.2k 指令 + 2.5k 上下文 + 3×700 diff + 0.75k 消费者签名 + 0.8k 输出 ≈ **7.6k** | ≈ 0.23M + 2×104k(全量) ≈ **0.44M** | **14%** |
| 再叠加"审计即编译"（第 10 轮起 12 条规则生效） | 单轮降至 ~5.5k | ≈ **0.36M** | **11.5%** |

**结论**：节省率 **~86%–89%**，与 01 文档目标（≥80%）一致；实际值以 M5 埋点为准，UI 只显示实测值，不用估算值充数。

> ⚠️ **可达性前提（重要，不吹牛）**：≥80% 是有条件目标，取决于两个必须实测的变量——
> **(a) 单轮实质变更模块占比 r**（需 ≤10–15%，否则闭包本身就大）；
> **(b) 可规则化审计项覆盖率 k**（需 ≥50%，否则 R3 的复利拿不到）。
> 因此 M5 第一件事是用你 3–5 个真实项目的 git 历史回放校准 r / 伪变更占比 / k，再承诺具体数字。**批量重构或格式化轮的最差表现可能只有 50–75%**，报告必须给 P50 / P90 / 最差轮，而不是只报均值。

> token 估算口径：**1 个汉字 ≈ 1.6 tokens**（保守），代码 ≈3.5 字符/token；统一用 core 里同一个 tokenizer 计算，禁止"拍脑袋数字"。

---

## 11. 可解释性（用户能看懂为什么省钱、为什么跳过）

`aihub audit --explain` 固定输出：

```
[plan] treeHash 9f2c1ab → 3fa9c21（变化）
[skip] 31 个模块指纹未变                → 省 ≈ 55.8k tokens
[skip] 4 个模块仅格式/注释变更(astHash 同) → 省 ≈ 7.2k tokens
[skip] 2 个模块命中 LLM 缓存(内容同)      → 省 ≈ 3.6k tokens
[full] 依赖清单变化 → 追加全局一致性检查
[audit] 3 个变更模块: src/core/pomodoro.py(risk .81), src/ui/pomodoro_widget.py(.64), ...
[audit] 2 个一跳消费者: src/ui/main_window.py(.42), src/core/__init__.py(.31)
[budget] 8000 上限，已分配 6120，未用 1880（低风险模块不再凑满）
[rule] 命中 5 条已编译规则（免费），新增发现 2 条
[result] +2 new / -5 resolved / 0 reopened · 本次实际 6.1k tokens
```

UI「审计中心」右侧固定卡片展示：**跳过的模块数 / 省下的 tokens / 缓存命中率 / 已编译规则数**——让"省钱"可见，而不是玄学。

---

## 12. 正确性保障（省 token 不能省正确性）

1. **L0 永远全量**：确定性检查成本≈0，不参与任何跳过逻辑（文件级 stat 预筛除外）。
2. **失效矩阵逐条测试**：每种变化构造 fixture 仓库，断言"该失效的失效、不该失效的不失效"（约 25 个用例）。
3. **伪变更保守判定**：只有 astHash 严格相等才算伪变更；解析失败 → 退回"实质变更"（宁多审）。
4. **Prompt/模型/规则库版本全部进 key**：升级不会静默复用旧结论。
5. **金标准回归**：`fixtures/audit-corpus/` 内 10 个小仓库，每次改算法跑一遍，输出 finding 集合与基线比对，允许差异必须显式更新基线。
6. **可重建**：删除全部缓存后结果必须与冷启动一致（`aihub audit --cold` 对照测试）。
7. **审计无写权限**：L1 进程只读源码树，只写 `.aihub/audit/`；修复必须另走分支。

---

## 13. 性能目标与实现注意

| 指标 | 目标（5000 文件项目） | 手段 |
|---|---|---|
| 冷启动 L0 全量 | ≤ 8s | hash 流式 + AST 并行（worker 池 8） |
| 热启动 L0 增量 | ≤ 400ms | stat 缓存 + 模块 Merkle |
| 单轮 L1 规划 | ≤ 100ms | 图预计算 + 缓存 |
| 内存占用 | ≤ 400MB | AST 用完即弃、文件流式处理 |
| LLM 单次调用 | p95 ≤ 20s | 预算上限 + 超时 + 重试 1 次 |

实现注意：
- **stat 预筛**：先比 `(mtime,size)`，未变则不读文件（省 I/O 90%+）。
- **zstd 会话解析**用 `node:zlib`（Node ≥22.15）或纯 JS `fzstd` 兜底，不引入 native 编译。
- AST 只解析支持的语言；不支持的语言降级为 regex 规则（导入数、TODO 数、重复行）。
- 大文件（>1MB 或 >5000 行）跳过 AST，只做规则检查，标记 `large-file`。
- 所有耗时任务在 utility process / worker 线程，UI 不阻塞。

---

## 14. 与其它模块的接口（core 内部契约）

```ts
export interface AuditEngine {
  plan(p: { projectId: string; mode: 'L0'|'L1'|'L2'; budget?: number }): Promise<AuditPlan>;
  runDeterministic(plan: AuditPlan): Promise<DeterministicResult>;   // 无 LLM
  runLLM(plan: AuditPlan, llm: LlmGateway, budget: number): Promise<LlmResult>;
  importTicket(runId: string, result: TicketResult): Promise<LlmResult>;
  explain(plan: AuditPlan): string;                                  // §11 的可读输出
}
export interface RuleCompiler {
  candidates(projectId: string): Promise<RuleCandidate[]>;
  validate(c: RuleCandidate): Promise<{ precision: number; samples: Sample[] }>;
  compile(c: RuleCandidate): Promise<CompiledRule>;                  // 写 .aihub/rules/
}
```

---

## 15. M5 验收标准（可勾选）

- [ ] 构造 40 模块 fixture，跑 30 轮模拟提交：总 token ≤ 基线的 20%，且 finding 集合与全量审计差异 ≤ 5%（漏报率可测）。
- [ ] 同一 treeHash 重复运行 → 0 token、报告一致（幂等）。
- [ ] 仅格式化提交 → L1 调用 0 次，UI 显示"伪变更"。
- [ ] 30 个缓存失效用例全部通过。
- [ ] 规则编译：3 次重复问题 → 生成规则 → 回放 precision 达标 → 后续轮次该类问题 LLM 调用为 0。
- [ ] `--explain` 输出可直接解释每轮节省来源。
- [ ] 预算耗尽/断网/无 Key 三种降级路径均有自动化测试。
- [ ] 真实历史校准报告（r / 伪变更占比 / 规则可覆盖率 k）已产出，节省率以 **P50 / P90 / 最差轮** 三档呈现。

---

## 16. 参考与依据（摘录）

| 主题 | 来源 |
|---|---|
| repo map / 个性化 PageRank | Aider `aider/repomap.py`（<https://github.com/Aider-AI/aider>）；networkx `pagerank` 默认 α=0.85（<https://networkx.org/documentation/stable/reference/algorithms/generated/networkx.algorithms.link_analysis.pagerank_alg.pagerank.html>） |
| 增量构建缓存键 | Bazel Action Cache / CAS；Turborepo / Nx 的两层 hash（文件内容 + 依赖锁 + 工具版本 + 配置） |
| 问题指纹 / 基线差分 | SARIF `partialFingerprints`（<https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/sarif-support-for-code-scanning>）；SonarQube incremental analysis / New Code |
| 规则编译 | Semgrep 规则语法/测试（<https://semgrep.dev/docs/writing-rules/overview>）；CE 引擎 LGPL-2.1；官方规则 Semgrep Rules License v1.0（不可再分发） |
| 变更实质判定 | `git diff -w` / `--ignore-all-space`（本机 git 2.54 实测）；AST 归一化哈希（本设计） |
| 完整调研 | [docs/research/02-省token审计算法调研.md](research/02-省token审计算法调研.md)（8 项技术逐条结论/公式/来源/待实测项） |

> 说明：本文所有"节省比例"均为**量级/目标**，不是外部 benchmark 数字；M5 用真实项目历史回放产出实测值后才对外承诺。
