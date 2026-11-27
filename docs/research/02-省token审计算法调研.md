# 02 · 省 Token 审计算法调研（增量 / 可缓存 / 可编译为确定性规则）

> 调研目标：为「多智能体项目治理中枢」（Windows 桌面软件）设计"每轮 AI 开发/QA 后审计"的最低 token 方案。
> 目标：相对"每轮全量 LLM 审计"节省 ≥ 80% token。
> 调研日期：2026-11-27。可联网核实；本机 git 版本：`git version 2.54.0.windows.1`。
>
> **证据等级标记**（全文强制使用）：
> - 【已核实】：读过一手文档/源码/本机实测输出，可引用。
> - 【推断】：由已核实事实 + 工程常识推出，未直接验证。
> - 【待实测】：必须在本项目环境跑数据才能定论；本文只给方法与量级。
>
> **本文不编造 benchmark 数字**。所有"节省比例"均为**解析估算/量级**，并给出估算方法与前提；上线前必须用历史轮次回放校准。

---

## 0. TL;DR（结论速览）

| # | 技术 | 解决什么 | 预计节省（量级，非 benchmark） | 证据等级 |
|---|------|----------|-------------------------------|----------|
| 1 | Aider repo map（tree-sitter 符号图 + 个性化 PageRank + token 预算二分） | 用固定预算替代"全仓源码/全仓符号"上下文 | 大仓上下文成本从 O(仓库) → 固定 2–8k tokens；对 1k+ 文件仓库上下文部分可省 80%+ | 公式/参数【已核实】，节省比例为【推断】 |
| 2 | 内容寻址指纹 + 增量审计（Bazel/Turbo/Nx/Gradle 式 hash 输入清单） | 只重算"输入真的变了"的审计单元 | 单轮变更文件占比 r 时，被审内容 ≈ r；r=5–10% 时该维度省 70–90% | hash 机制【已核实】，r 分布【待实测】 |
| 3 | 变更实质判定（-w / AST 归一化哈希 / formatter 识别） | 过滤格式化、空白、注释、纯移动 → 不触发审计 | 格式化类提交可 100% 跳过；典型仓库 5–20% 提交为"非实质" | 机制【已核实】，占比【待实测】 |
| 4 | 规则编译层（LLM 发现 → Semgrep/ESLint/Ruff 规则 + 历史样本回放） | 把可确定问题从 LLM 挪到零 token 的规则引擎 | 规则覆盖率 50–70% 时，同轮 LLM token 省 40–60% | Semgrep/规则机制【已核实】，覆盖率【待实测】 |
| 5 | 决策缓存（prompt+context 哈希缓存 + 保守语义缓存） | 未变模块重复审计零调用 | 命中部分省 100%；命中率 ≈ 未变内容占比（与 #2 部分重叠，需去重记账） | 机制【已核实】，命中率【待实测】 |

**核心结论**：≥80% 是**有条件可达**的。若单轮真实变更文件占比 ≤10%、非实质变更占比 ≥10%、可规则化审计项 ≥50%，则组合后落在 **80–95%** 区间是合理量级；若单轮出现全仓重构/批量格式化/大依赖升级，可能只有 50–70%。**必须建立按阶段、按轮的 token 记账与回放校准，否则任何比例都是猜测。**

### 0.1 统一记账模型（所有"节省比例"都按这个口径算）

对第 t 轮审计：

```
T_full(t)  = 全量 LLM 审计该轮的 token（对照基线：所有审计员 × 全仓范围）
T_round(t) = T_rules(t) + T_parse(t) + T_ctx(t) + T_llm(t) + T_retry(t)
             T_rules: 确定性规则引擎 token = 0（只花钱在算力/时间）
             T_parse: tree-sitter/AST 解析 = 0 token
             T_ctx  : repo map / 签名 / 摘要等上下文 token（有固定预算 B）
             T_llm  : 真正调用 LLM 的增量审计 token
             T_retry: 重试、多智能体互评、解释生成等

节省率 S = 1 - Σ_t T_round(t) / Σ_t T_full(t)
```

关键：**S 是回放期总和的比值，不是任意单轮最优值**；报告时必须给 P50/P90 与最差轮（大重构轮）。所有组合的估算都在这个口径下给区间。

### 0.2 本机环境约束（与本文方案的关系）

同目录 [`00-本机实测证据.md`](<00-本机实测证据.md>) 已实测：**本机无 Rust/cargo → 桌面端选 Electron**；系统 Node v16.13.1 过旧（开发用随附 Node 24）。对本文方案的影响【推断，待实测】：

- **利好**：本文推荐的 `web-tree-sitter`（WASM）、`gpt-tokenizer`（纯 JS）、SQLite 缓存、Semgrep 外部二进制，**都不需要原生编译**（无需 MSVC/node-gyp），与本机"无 Rust/无 C++ 工具链"的前提一致。
- **约束**：构建脚本必须用随附 Node 24（`engines` 写死）；Electron **主进程**的 Node 版本由 Electron 自身决定（不是系统 Node 16），因此运行时不依赖系统 Node。
- **待确认**：Electron 版本 ↔ `web-tree-sitter` wasm 加载的行为（asar 外置、`Language.load` 路径）必须在 M2 用真实 Electron 包体验证。

---

## 1. Aider 的 repo map 算法

### 【结论】

Aider 的 repo map 是一条完整可抄的「tree-sitter 抽符号 → 文件级依赖图 → PageRank 类排序 → 按 token 预算裁剪 → 只渲染关键行」流水线，且**参数全部可以从源码读出**（`aider/repomap.py`）：

1. 用 tree-sitter + 各语言 `*-tags.scm` 查询抽取 `definition` / `reference` 两类 tag；
2. 以"文件"为节点、`referencer → definer` 为有向边建 `MultiDiGraph`；边权做启发式加权（见公式）；
3. 调 `networkx.pagerank(G, weight="weight", personalization=..., dangling=...)`，**未覆盖 alpha/max_iter/tol，即全部用 networkx 默认值**；
4. 把每个源节点的 rank 按出边权重分摊到 `(文件, 符号)` 上得到 `ranked_definitions`；
5. 对排序后的 tag 列表**二分搜索**"能塞进预算的最长前缀"，用 `grep-ast` 的 `TreeContext` 只渲染这些符号所在的关键行（`⋮...` 省略其余）；
6. token 计数对长文本用**行采样外推**，短文本精确计数；
7. 缓存：tags 缓存按 `(文件名, mtime)` 存 SQLite（`.aider.tags.cache.vN`）；repo map 结果按 `(chat 文件集, other 文件集, 预算, 提及文件, 提及标识符)` 做内存缓存。

【已核实】关键默认值：`--map-tokens` 默认 **1k**；`map_mul_no_files=8`；无 chat 文件时预算上限 `min(1k*8, max_context_window - 4096)`；二分初始 `middle = min(max_map_tokens // 25, num_tags)`，可接受误差 `ok_err = 0.15`（±15%）。

### 【公式 / 伪代码】

```python
# ---------- 1) 个人化向量（"当前对话相关性"注入） ----------
N = len(all_files)                  # chat ∪ other
personalize = 100.0 / N             # 源码注释：默认 personalization 为 1/num_nodes，
                                    # 这里放大 100 倍只是整体缩放，不改变 argmax
p[f] = 0
if f in chat_files:            p[f] += personalize          # 用户已加入对话的文件
if rel(f) in mentioned_fnames: p[f] = max(p[f], personalize) # 用户显式 @ 的文件
if any(path_component(f) in mentioned_idents): p[f] += personalize
# 只有 p>0 的文件进入 personalization dict；dangling 也传同一个 dict

# ---------- 2) 建图与边权 ----------
# defines[ident] -> {files defining it}; references[ident] -> [files referencing it]
# 只保留既被定义又被引用的 ident（defines ∩ references）
for ident in idents:
    mul = 1.0
    if ident in mentioned_idents:                      mul *= 10
    if (is_snake or is_kebab or is_camel) and len(ident) >= 8: mul *= 10
    if ident.startswith("_"):                          mul *= 0.1
    if len(defines[ident]) > 5:                        mul *= 0.1   # 过于通用的名字降权
    for referencer, num_refs in Counter(references[ident]).items():
        use_mul = mul * (50 if referencer in chat_files else 1)   # 对话文件作为源节点 ×50
        w = use_mul * sqrt(num_refs)                   # sqrt 抑制高频引用
        G.add_edge(referencer, definer, weight=w, ident=ident)
# 兜底：无任何引用的定义 → 自环 weight=0.1（让孤立文件也有非零 rank）
# 兜底：全仓库无 reference → references = defines

# ---------- 3) PageRank（networkx 默认参数，aider 未覆盖） ----------
r = pagerank(G, alpha=0.85, personalization=p, dangling=p,
             max_iter=100, tol=1e-6, weight="weight")
# 幂迭代式等价于： r_{k+1} = alpha * M^T r_k + (1-alpha) * p ，M 按 out-edge weight 归一化

# ---------- 4) 把节点 rank 分摊到 (file, ident) ----------
for src in G.nodes:
    total = sum(w for _,_,w in G.out_edges(src))
    for (src, dst, w) in G.out_edges(src):
        rank_def[(dst, w.ident)] += r[src] * w / total
ranked_tags = sort_by_desc(rank_def)                 # 再补 chat 外文件、以及"无 tag 文件"占位

# ---------- 5) token 预算二分 ----------
middle = min(B // 25, num_tags)                      # 初始猜测
best = None
while lo <= hi:
    tree = render(ranked_tags[:middle])              # 关键行渲染 + 行截断 100 字符
    toks = token_count(tree)
    if toks <= B and toks > best_toks: best = tree
    pct_err = abs(toks - B) / B
    if pct_err < 0.15: break                          # ±15% 就接受
    if toks < B: lo = middle + 1
    else:        hi = middle - 1
    middle = (lo + hi) // 2

# ---------- 6) token 计数（长文本采样外推） ----------
def token_count(text):
    if len(text) < 200: return model.tokenizer(text)   # 短文本精确
    lines = text.splitlines(keepends=True)
    step = max(len(lines) // 100, 1)
    sample = "".join(lines[::step])
    return model.tokenizer(sample) / len(sample) * len(text)
```

**可抄的关键设计（按价值排序）**：
- ① **符号级裁剪**而不是文件级裁剪（repo map 的本质：只给签名+关键行，不给全文）；
- ② **个性化向量**把"当前任务相关文件"注入排序（我们不一定要用户 @ 文件，可以由"本轮 diff 所在文件 + 其模块入口 + 依赖闭包"构成 personalization）；
- ③ 边权里 `sqrt(ref_count)` 抑制高频符号、`>5 个定义者 ×0.1` 抑制通用名、`_` 前缀 ×0.1、对话文件源节点 ×50 —— 这些是**可直接照搬的调参起点**；
- ④ **二分预算**（而不是贪心逐个添加）保证上下界可控，且天然支持"预算固定 → 缓存稳定"；
- ⑤ 渲染时 `line[:100]` 截断长行（minified JS 防护）。

### 【来源 URL】

- Aider 文档 Repo map（`--map-tokens` 默认 1k、动态扩张）：https://aider.chat/docs/repomap.html
- Aider 博客（tree-sitter、tags.scm 来源、ctags 对比）：https://aider.chat/2023/10/22/repomap.html
- **源码**：https://raw.githubusercontent.com/Aider-AI/aider/main/aider/repomap.py （`get_ranked_tags` / `get_ranked_tags_map_uncached` / `token_count` / `to_tree`）
- networkx PageRank 默认参数（alpha=0.85, max_iter=100, tol=1e-6）：https://networkx.org/documentation/stable/reference/algorithms/generated/networkx.algorithms.link_analysis.pagerank_alg.pagerank.html
- grep-ast（Aider 的 TreeContext 渲染/上下文裁剪）：https://github.com/Aider-AI/grep-ast

### 【落地建议】

1. **移植到 TypeScript**：tree-sitter 抽 tag → `Map<ident, Set<file>>` → 自建稀疏矩阵幂迭代（不要引 Python/networkx；见 §3）。图节点用 `fileId`（相对路径归一化 + `\`→`/`），边权用上面的启发式。
2. **personalization 换成"变更相关性"**：本轮 diff 文件 p=100/N；同模块其他文件 0.5×；被 diff 文件的**反向依赖方**（谁 import 它）也注入，防止只看到被改文件看不到调用方。
3. **预算 B 分级**：守卫审计（红线/结构）B=1.5k；质量审计 B=4k；深审 B=8k；且 **B 必须进缓存 key**（B 变则 map 变）。
4. **缓存从 mtime 升级为内容哈希**：aider 用 mtime 缓存 tags，git checkout / touch / 换分支都会失效（浪费重算），我们用 `SHA256(文件字节)` 做 tag 缓存 key（见 §4）。
5. **不要每轮全量 PageRank**：PageRank 对"符号引用图"是全局的，但一轮内只有变更文件及其邻域会变；可做"上一轮 rank 作为 nstart 热启动 + 只更新脏节点邻域"的近似（【推断】可显著降 CPU；正确性需实测，必要时保留全量回退）。
6. **tags.scm 维护**：直接复用 tree-sitter 官方 grammar 的 `queries/tags.scm`（Aider 用的是修改版，见博客 credits）。我们只覆盖内圈语言（TS/TSX/JS、Python、Go、Java、Rust、C#、Java/Kotlin 视项目而定）。

### 【风险】

- **结果不稳定 = 缓存毒化**：PageRank 幂迭代浮点求和顺序、树的遍历顺序、tag 排序并列时，跨平台/跨版本可能给出不同 tie-break → 同一输入两次渲染结果不同 → 上层 LLM 缓存 key 抖动。对策：对输出做**确定性串行化**（固定排序键 = `(-rank, path, startLine, name)`），必要时把 rank 量化到 1e-6 再排序。
- **tags.scm 质量差异大**：某些语言只有 defs 没有 refs（Aider 源码注释明确提到 cpp 的情况，并用 pygments 回填 refs）。我们用 tree-sitter 时若 refs 缺失，图会退化成"只有 def 节点"→ PageRank 无意义。对策：refs 缺失时回退到"import/require 图 + 文件名启发式"。
- **性能**：全仓解析 + 建图在 1w 文件量级可能秒级~十秒级；Electron 主进程会卡 UI。必须放 `worker_threads` + 增量解析（见 §3）。
- **可解释性/可审计性**：rank 数值不能直接给用户看，审计报告只能引用"为何选中该文件"（被 X 引用 n 次）。
- **法律**：Aider 是 Apache-2.0；但 tags.scm 来自各 grammar（MIT/Apache），复制时保留声明。我们只借鉴算法与参数，不复用代码文本。【已核实：博客 credits 列明各 grammar 许可证】

---

## 2. repomix / code2prompt / gitingest 与 token 计数

### 【结论】

- **repomix**（Node/TS）：把仓库打包成 XML/Markdown/JSON 单文件；token 计数用 **`gpt-tokenizer`（tiktoken BPE 的纯 JS 实现）**，支持多种 encoding（源码里以 `TOKEN_ENCODINGS` 枚举 + `resolveEncodingAsync` 懒加载 BPE 词表，示例用 `o200k_base`）。工程上最有价值的是它的 **include/exclude glob、`.gitignore` 尊重、输出格式、token 分文件统计**（便于预算裁剪）。
- **code2prompt**（CLI，另有 Go 重写版）：源码树 + **Handlebars 模板**生成 prompt，**内置 token 计数**（文档明确"计算生成 prompt 的 token 数"以适配模型上限），可按模板/忽略规则裁剪。价值点是**模板化**（不同审计员用不同模板，便于缓存分区）。
- **gitingest**：把仓库（本地或 URL）转成"digest"文本，**用 tiktoken 系列做 token 估算**（【部分核实】其生态/派生项目文档说明使用 tiktoken 估算；一手 README 抓取失败，标记 推断+待核实）。
- **token 计数结论**：桌面端**不要**依赖 OpenAI 的 tokenizer 做"真值"，用 **tiktoken 兼容的 BPE（cl100k_base / o200k_base）做预算估算**，并用**实际 API 返回的 usage 做在线校准**。DeepSeek/Claude/Gemini 各自 tokenizer 不同，tiktoken 只是近似（【推断】常见偏差 ±10–20%，需实测）。
  - `cl100k_base`：GPT-4 / GPT-3.5-turbo / text-embedding-ada-002 时代。
  - `o200k_base`：GPT-4o / o1 / o3 / GPT-4.1 系列。
- **近似公式**（仅用于粗预算/降级，不可用于计费）：英文代码 ≈ `chars/3.5 ~ chars/4`；中文 ≈ `chars/1.0 ~ chars/1.7`（CJK 每字约 0.6–1 token，随模型而异）；混合内容用 `tokens ≈ a*ascii_chars + b*cjk_chars`，a≈0.28–0.30、b≈0.8–1.2（【推断】，必须用回归校准）。

### 【公式 / 伪代码】

```ts
// 预算用 token 计数：BPE + 采样外推（大文件不必逐字节 BPE）
function countTokens(text: string, enc: 'cl100k_base'|'o200k_base'): number {
  if (text.length <= 4000) return encoder[enc].encode(text).length;
  const lines = text.split('\n');
  const step = Math.max(1, Math.floor(lines.length / 128));
  const sample = lines.filter((_, i) => i % step === 0).join('\n');
  return Math.round(encoder[enc].encode(sample).length / sample.length * text.length);
}

// 在线校准（用 API usage 回归）：每次真实调用记录 (chars, cjk_chars, prompt_tokens)
// 最小二乘拟合 tokens ≈ a*ascii + b*cjk + c；偏差 > 15% 时切回精确 BPE
```

**省 token 的取舍清单（工程上真正有效的顺序）**：

| 取舍 | 收益 | 代价 | 建议 |
|------|------|------|------|
| 只送变更文件 / 变更 hunk + 文件头 | 最大（∝ r） | 跨文件语义丢失 | 必做，配 §1 repo map 补全结构上下文 |
| 送 AST outline/签名而不是全文 | 大（压缩比 0.1–0.3，【推断】） | 实现复杂 | 必做，作为"上下文层" |
| 去注释/去空白/minify | 中（代码注释占比 10–25%，【推断】） | 注释里可能有契约 | 只对"结构审计"层去注释；"质量审计"层保留 |
| 忽略 lock/dist/generated/vendor | 大（仓库体积常 50%+） | 误排除真实源码 | 必做（.gitignore + 硬编码排除表） |
| 多文件合并成一个 prompt（减少 system 重复） | 中（system 占比高时显著） | 缓存 key 变粗 | 必做，且利于 provider prompt 前缀缓存 |
| 分块并行审计 | 单块小、总量近似 | 总 token 不变 | 用于并发/延迟，不用于省 token |

### 【来源 URL】

- repomix TokenCounter 源码（gpt-tokenizer / encoding 枚举）：https://raw.githubusercontent.com/yamadashy/repomix/main/src/core/metrics/TokenCounter.ts
- repomix 包（`--compress` 等选项以实际版本 README 为准）：https://www.npmjs.com/package/repomix
- code2prompt（Handlebars 模板 + token 计数，Go 重写版文档）：https://pkg.go.dev/github.com/holistic-engineering/code2prompt
- code2prompt 原版（Python）：https://github.com/mduck/code2prompt
- gitingest（digest + token 估算；README 未能抓取，token 实现标记待核实）：https://github.com/cyclotruc/gitingest
- gitingest 生态派生项目文档（明确写 tiktoken 估算）：https://pypi.org/project/gitingest-tddschn/
- tiktoken 使用与 model→encoding 映射（OpenAI Cookbook）：https://developers.openai.com/cookbook/examples/how_to_count_tokens_with_tiktoken
- tiktoken 仓库（encoding 定义）：https://github.com/openai/tiktoken

### 【落地建议】

1. **只做"预算估算器"，不做"计费器"**：审计报告里的 token 数用于内部预算与节省率统计；对外账以 provider usage 为准（否则会被质疑）。
2. **用 `o200k_base` 做默认估算**（对代码更接近现代模型），保留 `cl100k_base` 切档；**每次真实调用后用 usage 斜率校准**，把 `a,b` 存进项目配置，实现"自校准 token 估计器"。
3. **不引入 repomix/code2prompt 作为运行时依赖**（Node 桌面软件分包成本高），抄它们的**排除规则 + 模板分区 + 逐文件 token 统计**思想即可；tokenizer 用 `gpt-tokenizer` 或 `@dqbd/tiktoken`/`js-tiktoken`（纯 WASM/JS，Electron 无需原生编译）。
4. **模板按"审计员 × 审计层"分区**：`structure` / `modularity` / `redline` / `quality` 四个模板各自独立缓存 key，避免一个模板改动把全部缓存打挂。
5. **压测口径**：对同一仓库，记录"全量源码 token / repo map token / outline token / diff token"四个数，用作 §8 估算的输入。

### 【风险】

- tokenizer WASM 包体积与冷启动（首次加载 BPE 词表 100–300ms 级【推断】）：懒加载 + 缓存实例。
- 近似计数的**系统性偏差**会让预算超限（尤其 CJK 代码注释/文档）：预算留 15% 安全余量。
- provider 端 prompt caching 的"命中粒度"与我们自己的 token 估算口径不同，别把"我们算的 8k"当成"provider 计费的 8k"。
- repomix/gitingest 的"压缩"是有损的（去注释/去空白/截断），审计场景可能丢关键信息 → 只能用于"结构感知"，不能用于"质量判定"。

---

## 3. tree-sitter 在 Node/Electron 中的可用方案

### 【结论】

- **推荐 `web-tree-sitter`（WASM）**，不要 `node-tree-sitter` 原生绑定，理由：桌面分发不需要 MSVC/node-gyp 工具链、不需要 `electron-rebuild`、跨 Windows 版本/架构（x64/arm64）一致、无 ABI 破裂风险。
- **代价**：README 明确 "running .wasm in Node.js is **considerably slower** than the Node.js bindings"（【已核实】原文），对"每轮增量审计、只解析变更文件 + 邻域"的场景可接受；首次冷启动要 `Parser.init()` 加载 `tree-sitter.wasm`（约 1MB 级【推断】），之后常驻。
- **Electron 关键点**：README 明确 "for **Electron** ... use the `web-tree-sitter.cjs` file instead"（【已核实】）；打包时 `tree-sitter.wasm` 与各语言 `tree-sitter-<lang>.wasm` 都要作为 **资源外置**（asarUnpack 或 extraResources），运行时用绝对路径 `Language.load(absPath)`。
- **语言包获取**：① 官方 grammar npm 包（`tree-sitter-javascript`、`tree-sitter-typescript`、`tree-sitter-python`、`tree-sitter-go`、`tree-sitter-rust`、`tree-sitter-java`、`tree-sitter-c-sharp`、`tree-sitter-cpp`、`tree-sitter-css`、`tree-sitter-html`、`tree-sitter-json`、`tree-sitter-yaml`、`tree-sitter-markdown`）里自带 `.wasm`；② 或 `@kreuzberg/tree-sitter-language-pack-wasm` 这类预编译合集（覆盖数百语言，但体积大，不要整包塞进安装包）。
- **ABI 兼容**（【已核实】README 表格）：web-tree-sitter 0.24.x 支持 parser ABI 13–14；≥0.25.0 支持 ABI 13–15；**旧动态链接格式的预编译 wasm 新版加载不了**，需用当前 CLI 重建。→ 版本锁死：`web-tree-sitter` 与所有 grammar wasm 在同一 package.json 里升级、并在启动时做一次 `Language.load` 自检。
- **与 `@tree-sitter/cli` 原生绑定对比**：

| 维度 | web-tree-sitter（WASM） | native `node-tree-sitter` + `tree-sitter-cli` |
|------|--------------------------|----------------------------------------------|
| Windows 打包 | 纯资源，无编译 | 需 MSVC/Build Tools、Python、node-gyp；Electron 需 electron-rebuild |
| 分发一致性 | 高（一份 wasm 跨机型） | 低（ABI/架构/系统库差异） |
| 性能 | 慢（README 明确） | 快（数倍，【推断】2–10× 量级） |
| 内存 | wasm 线性内存，需注意泄漏 | 原生堆，GC 行为不同 |
| 语法升级 | 换 wasm 文件 | 重新编译/换包 |
| 适用位置 | **桌面端运行时（推荐）** | CI/服务端批处理、离线建索引 |

### 【公式 / 伪代码】

```ts
// Electron 主进程 / worker_threads 中的最小可用封装
import { Parser, Language } from 'web-tree-sitter';   // Electron 用 web-tree-sitter.cjs
// 资源路径：app.isPackaged ? path.join(process.resourcesPath,'ts') : ...
await Parser.init({ locateFile: (f) => path.join(wasmDir, f) }); // 非浏览器场景通常给绝对路径即可
const parser = new Parser();
const langs = new Map<string, Language>();
async function getLang(name: 'typescript'|'tsx'|'python'|'go'|...) {
  if (!langs.has(name)) langs.set(name, await Language.load(path.join(wasmDir, `tree-sitter-${name}.wasm`)));
  return langs.get(name)!;
}
async function parseFile(relPath: string, src: string) {
  parser.setLanguage(await getLang(extToLang(relPath)));
  const tree = parser.parse(src);
  // 只取顶层声明 + 关键节点，控制内存：不要长期持有全仓 Tree
  return outline(tree.rootNode);   // [{kind,name,startLine,endLine,parent}]
}
```

**打包 checklist（Windows / Electron）**：
1. `tree-sitter.wasm` + 需要的 `tree-sitter-<lang>.wasm` 放 `resources/ts/`，`asarUnpack` 或 `extraResources`（**asar 内的 wasm 用 `fs.readFile` 可能可以，但 `Language.load` 走路径加载不可靠 → 一律外置**【推断】）。
2. 启动自检：对每个 wasm 执行 `Language.load`，失败则降级到"仅用正则/文本启发式 + LLM 审计"并显式告警（不要静默失败）。
3. 语言 wasm 总数控制在 8–12 个（安装包体积），或首次使用按需下载（需签名/校验）。
4. 中文路径/空格路径：`Language.load` 参数用 `fileURLToPath` 后的绝对路径，避免 `file://` 拼接问题。
5. 每个文件解析后 `tree.delete()`（web-tree-sitter 的 Tree 需手动释放，防 wasm 内存涨）。

### 【来源 URL】

- web-tree-sitter README（`Parser.init`、`Language.load`、Electron `.cjs`、ABI 表、性能说明、`tree-sitter build --wasm` 与 wasi-sdk）：https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md
- npm 包页（含同一段 Electron 说明）：https://www.npmjs.com/package/web-tree-sitter
- 原生绑定（对照方案）：https://github.com/tree-sitter/node-tree-sitter
- tree-sitter CLI（`build --wasm`，v0.26.1+ 自动下载 wasi-sdk）：https://github.com/tree-sitter/tree-sitter-cli
- wasi-sdk：https://github.com/WebAssembly/wasi-sdk
- 预编译多语言 wasm 合集（备选，体积大）：https://www.npmjs.com/package/@kreuzberg/tree-sitter-language-pack-wasm
- 从原生迁移到 web-tree-sitter 的实践笔记（API 差异/异步加载/性能对比）：https://github.com/proffesor-for-testing/agentic-qe/blob/3b569fdf0169f78f5e0eb6cbb1527e410d876c27/docs/plans/web-tree-sitter-migration.md

### 【落地建议】

1. **解析只做"变了的东西"**：先用 §7 的实质判定得到真正需要 AST 的文件集，再解析；解析结果（outline + normalized hash）写本地库（SQLite），下轮直接复用。
2. **worker_threads 池**（2–4 个），消息传递用 Transferable（源码字符串）+ 结构化 outline；避免主进程卡顿。
3. **语言降级链**：tree-sitter（结构化）→ 失败则 regex 提取符号（`function/class/def/import`）→ 再失败则只做文件级 diff/LLM。
4. **版本锁定 + 自检**：`web-tree-sitter` 与 grammar wasm 版本写入项目元数据并纳入 §4 的 `tool_version` 哈希（否则换 wasm 后旧缓存会错）。
5. **CI 端可选原生**：如果未来做服务端批处理，用原生绑定建全量索引，把结果（outline/call graph）作为资产同步给桌面端，桌面端只做增量。

### 【风险】

- **性能不确定**：wasm 解析速度在 Electron 上的实测数据必须自己打表（README 只说"considerably slower"，无数字）→【待实测】。
- **ABI/预编译 wasm 陷阱**：加载失败在运行时才暴露；必须启动自检 + 明确降级。
- **Tree 泄漏**：web-tree-sitter 是 wasm，不 delete Tree 会内存持续涨（长时间运行的桌面软件尤其危险）。
- **grammar 覆盖**：模板语言（Vue/Svelte/JSP）、混合文件（HTML 内嵌 JS）需要多个 grammar 或 injection 查询，复杂度上升；先不做。
- **Windows 文件名大小写/长路径**：归一化 relPath 时要 `toLowerCase()` 仅在大小写不敏感卷（NTFS 默认不敏感）上做，否则缓存 key 跨平台不一致。

---

## 4. 内容寻址指纹做增量分析（Bazel / Turborepo / Nx / Gradle）

### 【结论】

四个系统的共同本质：**"输出能否复用" = "这个计算单元的全部输入指纹是否完全相同"**。差别只在"输入清单"的完备程度与归一化策略：

- **Bazel**：action 的 key 由 **输入文件内容哈希 + 输出文件名 + 命令行 + 环境变量** 决定；AC（action cache）存 `action hash → 结果元数据`，CAS（content-addressable store）按 `SHA256(内容)` 存 blob。**已知坑**：只把 `--action_env` 白名单里的环境变量纳入 action 定义（否则 env 泄漏导致跨机不命中）；**不追踪 workspace 外的工具**（`/usr/bin/gcc` 版本不进 hash → 会错命中）→ 教训：**工具版本必须显式进 hash**。
- **Turborepo**：两层 hash —— **global hash**（root `turbo.json` 任务定义、lockfile、`globalDependencies` 文件内容、`globalEnv` 变量值、影响运行时行为的 flag、透传参数）+ **task hash**（包配置、与包相关的 lockfile 变化、`package.json`、包内受版本控制的源文件，可用 `inputs` 收窄）。两层任一变化即 miss。
- **Nx**：computation hash 默认包含：**项目及其依赖的全部源文件 + 相关全局配置 + 外部依赖版本 + 运行时（如 Node 版本）+ CLI 命令 flags**；可用 `inputs`（fileset/runtime/env）收窄。官方明确"**宁多勿少**（err on the side of caution）"。
- **Gradle**：build cache key = **task 实现 + action 实现 + 输出属性名 + 输入名与值**；提供**输入归一化**：路径敏感度（`ABSOLUTE`/`RELATIVE`/`NAME_ONLY`）、classpath 归一化（忽略 jar 内时间戳/条目顺序、只看 ABI）、可 `ignore("build-info.properties")` 掉易变文件；**重叠输出目录的任务自动禁用缓存**。

**对我们的直接映射**：审计 = 一次"action"，输入 = (变更代码内容/归一化 AST, 审计规则集版本, 审计员 prompt 模板版本, 模型与采样参数, 依赖/工具版本, 项目治理配置)。**缓存 key 必须把这些全放进去**，否则会出现"换了规则还命中旧结果"的严重错判。

### 【公式 / 伪代码】

```text
# 建议三级指纹（file → unit → project），全部 SHA-256，域分隔防碰撞
H_file    = SHA256( "file:v1" || H_content_normalized )      # 见 §7：归一化后内容
H_unit    = SHA256( "unit:v1"
                  || sorted( relPath_i || H_file_i )          # 单元内文件（排序后拼接）
                  || H_dep_lock                               # 依赖锁文件内容哈希（package-lock/pnpm-lock/uv.lock/go.sum）
                  || tool_versions                            # 解析器/规则引擎/模型版本
                  || audit_config_hash )                      # 阈值/开关/审计员配置
H_project = SHA256( "proj:v1" || sorted(H_unit_i) || global_config_hash )

# 缓存条目（本地 SQLite 表）
CACHE(key=H_unit, output=findings_json, schema_version, created_at, source_round)
# 命中条件：key 完全相等 且 schema_version 相等 且 不在失效集合内
```

**可照搬的 hash 输入清单（我们的版本，比四家都更全）**：

| 类别 | 必须进 hash 的项 | 说明 / 教训来源 |
|------|------------------|-----------------|
| 代码内容 | 每文件归一化内容哈希（§7），含排序后的相对路径 | Bazel/Gradle 的内容寻址；路径敏感度参照 Gradle `RELATIVE` |
| 路径 | 仓库内相对路径（`\`→`/`，小写化仅按卷策略） | Gradle 路径敏感度；避免换机器/换盘符 miss |
| 依赖 | lockfile 内容（`package-lock.json`/`pnpm-lock.yaml`/`yarn.lock`/`uv.lock`/`go.sum`/`Cargo.lock`）、workspace 内部包版本/源码 | Turbo 的 lockfile + 内部包；Nx 的外部依赖版本 |
| 工具链 | tree-sitter 版本 + 每个 grammar wasm 版本、规则引擎版本（Semgrep/ESLint/Ruff 版本）、tokenizer 版本 | **Bazel 的教训：workspace 外工具不进 hash 会错命中** |
| 规则 | 规则集哈希（排序后的 `rule_id + rule_version + 规则体哈希`） | 我们新增；四家都没有"规则"概念 |
| 模型 | provider + model id + 版本/快照（如 `-2026-xx`）+ temperature/top_p/max_tokens/response_format/seed | 确定性缓存必需；模型静默升级会导致旧缓存过期 |
| 提示词 | prompt 模板 id + 版本（内容哈希）+ system prompt 哈希 | 模板改动必须全失效 |
| 配置 | 审计阈值、严重级别映射、忽略清单、项目治理策略版本 | Turbo `turbo.json` 任务定义的同位物 |
| 环境 | **显式白名单**：OS/架构、locale、`NODE_ENV` 等影响结果的变量（其它一律不进，防 env 泄漏不命中） | Bazel `--action_env` 白名单的反面教材 |
| 命令/参数 | 审计动作 + 参数（depth、是否含上下文、预算 B、语言、目标模块） | Bazel 命令行进 hash；Turbo 透传参数 |
| 输出契约 | 结果 schema 版本（finding 字段结构） | Gradle "输出属性名进 key"的同位物 |
| 不进的项 | mtime、绝对路径、用户、时间戳、随机 id、未白名单 env | Gradle 的 volatile 输入 ignore；Aider mtime 缓存的教训 |

**失效矩阵（可直接实现为规则表）**：

| 变更类型 | H_file | H_unit | H_project | 期望行为 |
|----------|--------|--------|-----------|----------|
| 改代码语义 | 变 | 变 | 变 | 重审该单元 + 反向依赖单元（**依赖方向要建图**，见 §1/§6） |
| 仅改注释/空白/格式 | **不变**（AST 归一化） | 不变 | 不变 | 不触发任何 LLM 审计（仅可选"注释质量"检查） |
| 纯移动/重命名文件 | 内容不变 → 命中 | 路径进 hash 则变 | 变 | 建议路径归一化策略：`unit` 用"内容引用"而非路径，避免移动全失效 |
| 改 lockfile | 不变 | 变 | 变 | 重审依赖相关单元（全量或按受影响包） |
| 升级 tree-sitter/wasm | 不变 | 变 | 变 | 重解析 + 重审（因为结构信息可能变） |
| 升级规则集 | 不变 | 变 | 变 | 只重跑规则层；LLM 结论可保留（若规则只增不减），但**默认全失效更安全** |
| 换模型/改温度 | 不变 | 变 | 变 | LLM 缓存失效，规则缓存保留 |
| 改 prompt 模板 | 不变 | 变 | 变 | 该审计员全部失效（其余审计员保留） |
| 换机器/换盘符 | 不变 | **不变** | 不变 | 远程缓存可命中（路径已相对化） |
| 改审计配置阈值 | 不变 | 变 | 变 | 失效 |
| 回滚到旧 commit | 全部回到旧值 | 命中历史条目 | 命中 | 内容寻址天然支持；缓存保留策略要够久 |

### 【来源 URL】

- Bazel Remote Caching（action hash 输入、AC/CAS、env 白名单、不追踪外部工具）：https://bazel.build/remote/caching （可读镜像：https://bazel.google.cn/versions/7.0.0/remote/caching?hl=en）
- Bazel HTTP 缓存协议示例（`/ac/<sha256>`、`/cas/<sha256>`）：同上页面 "HTTP caching protocol" 节
- Turborepo Caching（global hash / task hash 输入表、`globalDependencies`、`globalEnv`、透传参数）：https://turborepo.dev/docs/crafting-your-repository/caching
- Nx How Caching Works（computation hash 的默认输入）：https://19.nx.dev/concepts/how-caching-works
- Nx Configure Inputs（inputs = fileset/runtime/env，"宁多勿少"）：https://19.nx.dev/recipes/running-tasks/configure-inputs
- Gradle Build Cache 概念（cache key 四要素、输入归一化、path sensitivity、runtime classpath 归一化、ignore volatile、重叠输出禁用缓存）：https://docs.gradle.org/current/userguide/build_cache_concepts.html

### 【落地建议】

1. **本地缓存用 SQLite 单文件**（`<project>/.governance/cache.db`），表：`files(hash, outline_json, lang, parsed_at)`、`units(key, findings_json, schema_ver)`、`llm_calls(key, response_json, usage_json)`；**不要**在仓库里落几万个散文件。
2. **CAS 可选**：审计产物小（JSON），直接 key-value 即可；若存 outline/AST 摘要再考虑内容寻址目录（`objects/ab/cdef...`）。
3. **全局清单（manifest）落盘**：每轮审计生成 `manifest.json`：工具版本、规则集 hash、配置 hash、每文件 H_file、每单元 H_unit。**下一轮只 diff manifest**，这是增量判断的唯一真源（比 mtime / git 状态可靠）。
4. **反向依赖图**：改一个文件，要失效"引用它的单元"（Gradle 的 classpath 归一化/compile avoidance 思想的服务端翻版）。用 §1 的 def/ref 图或 import 图建 `file → importers` 索引。
5. **缓存清理策略**：按"最近 N 轮 / 最近 30 天 / 总量上限"LRU；回滚场景要保留旧条目（内容寻址下 key 会重放）。Gradle 也会定期清理缓存目录。
6. **不要把 mtime 当输入**：Aider 的 tags 缓存用 mtime，git checkout 会把 mtime 全变 → 全量重解析。我们用内容哈希。
7. **远程缓存（可选，团队/多机）**：先不做；接口按 `GET /cache/{key}` 设计，便于以后接 S3/HTTP（Bazel 协议思路）。

### 【风险】

- **hash 不全 = 静默错误复用**（最危险）：漏掉"规则版本"或"模型版本"可能导致审计结论错误。对策：**保守失效**（Nx 的"宁多勿少"+ 我们默认规则集变动即全失效）。
- **过度纳入 = 命中率崩溃**：把整个仓库 hash 进每个单元，改一个文件全失效（等于没做增量）。对策：严格分层，单元粒度 = 模块/目录。
- **归一化太激进**：把"注释/空白"归一化掉的同时可能把"字符串内空白/文档注释"也归掉 → 见 §7 风险。
- **跨平台浮点/编码差异**：hash 输入必须全用 UTF-8/NFKC 归一化后的字节；换行统一 `\n`（CRLF→LF），否则 Windows 协作会全 miss。
- **缓存安全**：桌面软件里缓存键若包含用户可控的 `model id` 字符串，注意 path traversal/注入（缓存文件命名用 hex）。

---

## 5. LLM 调用的确定性缓存、语义缓存与"LLM 发现 → 确定性规则"

### 【结论】

1. **确定性缓存（必做）**：精确 key = `SHA256(model || params || prompt_template_hash || context_hashes || schema_ver)`。对"审计"场景天然友好：同样的代码 + 同样的规则 + 同样的模型，结论应当一致。**temperature=0 且输出结构固定**时可直接复用；temperature>0 时记录 `n` 次结果的一致性，仅在一致时缓存（或用"规则可验证的部分"缓存）。
2. **语义缓存（谨慎）**：embedding 相似度 + 阈值（GPTCache 路线；vCache 进一步用"验证+动态阈值"降低误命中）。**成本**：embedding 便宜（数量级：每 1k 次查询的 embedding 成本远低于 1 次长上下文 LLM 调用【推断】），但**误命中代价高**（代码审计里"近似但不同"= 漏报）。建议只用于：解释/建议文案、跨项目相似问题归类；**不要**用于"是否通过红线"这类判定。
3. **规则编译（省 token 的最大杠杆）**：LLM 每发现一类可确定的问题（例如"禁止 `any` 类型逃逸""模块跨层依赖""硬编码密钥""超过 N 行的函数"），就把它**编译**成 Semgrep/ESLint/Ruff 规则，之后零 token 检测；LLM 只处理规则覆盖不到的语义/架构判断。
4. **Semgrep 适配性**：规则 YAML 声明式、跨 30+ 语言、CE 引擎免费（LGPL 2.1），自定义规则 CE 可用；**但**：① 官方 registry 规则自 2024 起是 **Semgrep Rules License v1.0**（仅内部/非竞品/非 SaaS 场景，商业再分发受限）→ 我们自己写规则，不打包官方规则；② 跨文件/过程间分析（Pro Engine）是**商业功能**，CE 以单文件/函数内为主【推断，需以最新版文档确认】；③ Windows 上可用 pip/pipx 安装（OWASP 指南明确提 Windows + Python 环境）【部分核实】，但原生 Windows 的稳定性/性能/路径问题必须实测，建议作为**可选外部引擎**并保留自研降级。
5. **回放验证（规则精度的唯一可信手段）**：把历史 LLM 发现（正样本）与历史上被人工/多智能体判定为误报的片段（负样本）做成测试集，用 Semgrep 的 `--test` 注解机制跑 precision/recall；**新规则精度不达标不进生产**。

### 【公式 / 伪代码】

```python
# ---------- 5.1 确定性缓存 key ----------
def llm_cache_key(task) -> str:
    parts = [
      "llm:v1",
      task.provider, task.model, task.model_snapshot or "",
      f"temp={task.temperature}", f"top_p={task.top_p}",
      f"max_tokens={task.max_tokens}", task.response_format, f"seed={task.seed}",
      hash_of(task.prompt_template_bytes),
      hash_of(task.system_prompt_bytes),
      hash_of(sorted(f"{p}:{h}" for p, h in task.context_files)),   # 上下文文件内容哈希
      task.audit_ruleset_hash, task.audit_config_hash,
      task.output_schema_version,
    ]
    return sha256("|".join(parts))

# 命中即返回；temperature>0 时要求 n=3 次结果规范化后一致才写缓存
# 失败/超时/被截断（finish_reason=length）一律不写缓存

# ---------- 5.2 语义缓存（保守版，仅用于"自然语言结论"） ----------
def semantic_lookup(q_embed, store, require_same_rule_and_files=True):
    cands = store.topk(q_embed, k=16)
    for c in cands:
        if require_same_rule_and_files and (c.rule_id != q.rule_id or c.file_set != q.file_set):
            continue
        if cosine(q_embed, c.embed) >= 0.97:        # 阈值从严（代码场景）
            # vCache 式验证：用确定性检查器复核候选结论是否与当前代码一致
            if verify(c.answer, q.code_snippet):
                return c.answer
    return None

# ---------- 5.3 LLM 发现 → 规则编译 → 回放验证 ----------
# (a) 从 findings 里聚类出"可规则化"的问题类型
#     coverage = 该类型历史问题数 / 全部历史问题数     # 决定是否值得写规则
# (b) 写规则（Semgrep YAML / ESLint / Ruff）
# (c) 回放：正样本必须命中（protect against false negatives）
#           负样本必须不命中（protect against false positives）
# (d) 发布门槛（示例，需按项目调）：
#     precision >= 0.90 且 负样本命中数 == 0 且 规则运行耗时 < 500ms/千文件
#     （样本量 < 30 时门槛更高或缓发，避免过拟合）
```

**Semgrep 规则 YAML 要点**（结构【已核实】自 docs；字段语义按官方语法）：

```yaml
rules:
  - id: governance.no-any-escape          # 稳定 id，进规则集 hash
    languages: [typescript]
    severity: ERROR
    message: 禁止通过 any 逃逸类型检查（治理红线 G-007）
    metadata:
      governance_rule: G-007
      source_findings: [F-2026-0012, F-2026-0031]   # 溯源：由哪些历史 LLM 发现编译而来
      rule_version: 3
      owner: structure-auditor
    patterns:
      - pattern: |
          function $F(...) { ... $X: any ... }
      - pattern-not-inside: |
          // 白名单：第三方边界
          ...
    paths:
      exclude: ["tests/**", "**/*.d.ts"]
```

常见算子：`pattern` / `patterns`（AND）/ `pattern-either`（OR）/ `pattern-not` / `pattern-inside` / `pattern-not-inside` / `pattern-regex` / `metavariable-regex` / `metavariable-comparison` / `focus-metavariable`；数据流用 `taint mode`（`sources`/`sinks`/`sanitizers`）。

**规则测试注解**（【已核实】）：`ruleid: <id>`（必须命中）、`ok: <id>`（必须不命中）、`todoruleid:` / `todook:`（未来期望），`semgrep --test` 执行；规则文件 `path/rule.yaml` 会去找同目录 `rule.<lang>` 测试文件。

### 【来源 URL】

- Semgrep 定价（Free Edition 含 custom rules；Teams $30/contributor/月起；Pro Engine 商业）：https://semgrep.dev/pricing/
- Semgrep CE 许可证（LGPL 2.1）：https://docs.semgrep.dev/licensing.md ；仓库：https://github.com/semgrep/semgrep
- 官方规则许可证变更（Semgrep Rules License v1.0，内部/非竞品/非 SaaS）：https://semgrep.dev/blog/2024/important-updates-to-semgrep-oss/
- 规则结构语法（patterns / metavariable-* / taint / paths / metadata）：https://docs.semgrep.dev/writing-rules/rule-syntax
- 规则测试注解与 `--test`（ruleid:/ok:/todoruleid:/todook:）：https://docs.semgrep.dev/writing-rules/testing-rules
- Windows + Python 安装 Semgrep CE（OWASP DevGuide）：https://devguide.owasp.org/en/05-implementation/05-static-analysis/01-semgrep/
- Semgrep CLI 本地扫描与 diff-aware 说明：https://docs.semgrep.dev/for-developers/cli ；https://docs.semgrep.dev/for-developers/overview
- ESLint 自定义规则：https://eslint.org/docs/latest/extend/custom-rules
- Ruff（Rust 实现的 Python linter，规则集与 fix）：https://docs.astral.sh/ruff/
- 语义缓存：vCache（Verified Semantic Prompt Caching，动态阈值 + 验证）：https://arxiv.org/html/2502.03771v3
- GPTCache 开源实现：https://github.com/zilliztech/GPTCache

### 【落地建议】

1. **分三层缓存**：`规则结论（永久，按规则集 hash）` → `LLM 单元结论（按 §4 H_unit）` → `语义缓存（仅文案/归类）`。三层 key 独立，互不污染。
2. **规则编译器做成流水线**：LLM finding（结构化 JSON：`rule_candidate{lang, pattern, message, severity, samples[]}`）→ 人工/自动确认 → 生成 YAML → 回放测试 → 灰度（先"只报告不阻断"N 轮）→ 正式门禁。每步落库，可回收。
3. **规则集版本化**：`ruleset_hash = SHA256(sorted(rule_id||rule_version||rule_body_hash))`，**规则只增不减时**可以只跑新增规则（快照 issue 后 merge），但默认保守全量失效。
4. **Semgrep 作为可选二进制**：桌面软件里不要硬绑 Python 运行时。方案 A：调用用户环境已有的 `semgrep`（探测版本，进 hash）；方案 B：内置"轻量规则引擎"（自研 JSON 规则：AST 路径 + 正则），能力弱但零依赖；Semgrep 不可用时降级。
5. **优先规则化的治理项**：结构规整（文件/目录命名、层级、循环依赖）、红线（密钥/危险 API/权限/网络白名单）、模块化（公有 API 面、跨层 import）、质量（复杂度、重复度、TODO/FIXME、异常吞掉）。这些**语义明确、可 AST 判定**，是 token 节省的主战场。
6. **回放集持续增长**：每轮人工纠正的误报/漏报都入库（正负样本），让规则精度可回归；样本数 <30 时用 Wilson 下界而非点估计【推断】。

### 【风险】

- **规则过拟合**：只针对历史样本写规则，新代码分布漂移 → 漏报。对策：保留"规则盲区抽样 → LLM 复核"的固定比例（如 5%）。
- **规则爆炸**：几百条规则 × 大仓 → 扫描时间/token 都不是问题，但**误报噪音**会让人放弃。对策：规则分级（阻断/警告/提示）+ 白名单机制 + 每条规则必须有负样本测试。
- **Semgrep CE 能力边界**：跨文件数据流/跨函数污点需要 Pro（商业）；CE 的 taint 能力范围需按版本核实【待实测】。红线检查里"跨文件"的部分要么用自研图分析，要么留给 LLM（但只对高风险文件）。
- **Windows 支持**：Semgrep 官方主推 Linux/容器；Windows 原生可用但边缘问题多（路径、编码、性能）→ 不作为唯一路径【部分核实/待实测】。
- **许可证**：CE 引擎 LGPL 2.1（动态链接/独立调用一般 OK，但**打包分发要法务确认**）；官方规则 Semgrep Rules License 有商用限制 → **只自带自研规则**。
- **确定性缓存的正确性假设**：模型厂商可能静默更新模型（同名不同行为）→ key 里要放 `model_snapshot`，没有快照机制时加"模型版本探测/结果漂移巡检"（周期性抽 20 条重跑比对）。

---

## 6. 代码质量增量审计的既有产品 / 研究

### 【结论】

六个样本的共性套路（可直接抄）：

| 产品 | 增量范围怎么算 | baseline / 门禁 | 去重与稳定 ID | 依据 |
|------|----------------|-----------------|---------------|------|
| **SonarQube** | PR 分析：与目标分支比较，**跳过未变文件**（可独立分析的语言只传变更文件；Java/JS/TS/Kotlin/C# 等按语言做跳过/优化）；另有**分析缓存**（server 端存分支/目标分支缓存，PR 分析不持久化） | **New Code 定义**（上一版本/最近 N 天/参考分支/指定分析）；PR 只报"该 PR 引入的 issue"；Clean as You Code = 历史问题进 baseline 不阻断新代码 | issue key + 规则；跨 commit 移动跟踪由平台做（PR 分析天然只含新问题） | 文档【已核实】 |
| **Semgrep** | `semgrep ci` / diff-aware：只扫 PR 变更范围（baseline commit 对比） | baseline commit 的历史结果作为对照 | JSON/SARIF 输出；SARIF `partialFingerprints` 支撑跨 commit 同一问题追踪 | 文档【已核实】 |
| **CodeRabbit** | 以 PR diff 为主 + 邻近上下文（第三方对比称 "diff-focused"）；可按路径过滤"哪些文件被审"、可配"何时 review" | 以 PR 为单位；历史 review 作为上下文/学习 | 评论锚定到 diff 行；平台侧去重 | 文档页面存在【部分核实】；"diff-focused" 来自第三方对比【推断】 |
| **Qodo（Merge，原 PR-Agent，开源）** | PR diff + **相关 PR** 作为上下文；多 agent 分工 | 以 PR 为单位 | 平台侧 | 文档【已核实相关 PR 上下文】 |
| **Sourcery** | **CLI `--diff`**：`sourcery review --diff="git diff main"` 只审变更代码 | 以 diff 为范围（天然 baseline） | 行级评论 | 官方 changelog/blog【已核实】 |
| **Gradle/Bazel（构建侧参照）** | 输入指纹 + 声明式输入/输出 | 增量构建 = baseline | action hash | 见 §4【已核实】 |

**关键结论**：这些工具**没有一家**在做"每轮全量 LLM 审计"。行业事实标准是 **diff 范围 + baseline 快照 + 只在新代码上阻断**。我们的"增量审计"不是妥协，是主流做法；省 token 的合法性来自"只对变化做判断"这个前提。

### 【公式 / 伪代码】

```text
# 增量范围（我们的实现，融合 Sonar 的"跳过未变"+ 依赖闭包）
Changed      = VCS diff (base_commit..head_commit)          # 文件集
Substantive  = { f in Changed | is_substantive(f) }          # §7
Affected     = Substantive ∪ { importers(f) for f in Substantive }   # 反向依赖
AuditScope   = { unit | unit 包含 Affected 中任一文件 }
Baseline     = 上一轮 manifest（每个 unit 的 H_unit + findings）

# 门禁（Clean-as-you-code 式）
NewIssues    = findings(AuditScope) 中 fingerprint 不在 Baseline.fingerprints 的
Gate         = block if 任何 NewIssues.severity >= BLOCKER
             else warn if NewIssues 非空

# 稳定 ID（跨轮、跨行号漂移）
fingerprint = SHA256( rule_id || normalized_relpath
                    || normalized_snippet_hash          # 命中代码片段做归一化（去空白/注释）
                    || context_hash )                   # 前后 3 行归一化，用于行号漂移对齐
# 行号只作为 hint，不参与 fingerprint；重命名文件时用 content hash 关联
```

**去重策略**（三层）：
1. **同一规则同一片段**：`fingerprint` 完全相同 → 去重。
2. **同一根因不同表现**：规则 metadata 里带 `root_cause_id`（例如"循环依赖 A→B→A"），按 root_cause 合并为一条。
3. **跨轮已忽略**：`suppressions` 表（fingerprint + 忽略理由 + 过期轮次），命中不再报告（但仍在审计报告里计"已忽略数"）。

### 【来源 URL】

- SonarQube 增量分析（skip unchanged files + analysis cache）：https://docs.sonarsource.com/sonarqube-server/discovering/code-analysis/incremental-analysis.md
- SonarQube PR 分析仅报 PR 引入问题 / Developer Edition 起：https://docs.sonarsource.com/sonarqube-server/10.6/analyzing-source-code/pull-request-analysis/introduction.md
- SonarQube New Code 基线定义：https://docs.sonarsource.com/sonarqube-server/user-guide/about-new-code ；https://docs.sonarsource.com/sonarqube-server/2025.6/project-administration/adjusting-analysis/configuring-new-code-calculation
- Semgrep diff-aware / PR 范围扫描：https://docs.semgrep.dev/for-developers/overview
- SARIF `partialFingerprints`（跨提交/分支识别同一问题；GitHub 会在缺失时生成）：https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support
- CodeRabbit 文档（审哪些文件 / 何时审 / 架构）：https://docs.coderabbit.ai/pr-reviews/which-files ；https://docs.coderabbit.ai/pr-reviews/when-reviews-run ；https://docs.coderabbit.ai/overview/architecture
- CodeRabbit/Sourcery 属"diff-focused"的第三方对比：https://www.morphllm.com/github-ai-code-review
- Qodo 相关 PR 作为上下文：https://docs.qodo.ai/code-review/use-qodo-in-prs/use-related-prs-as-review-context
- Sourcery 只审变更代码（`--diff`）：https://www.sourcery.ai/blog/review-just-your-changed-code/ ；https://www.sourcery.ai/changelog/2022-10-12 ；https://github.com/sourcery-ai/action
- SonarQube Community/Developer 版 New Code 差异（中文二手）：https://www.volcengine.com/article/3545656

### 【落地建议】

1. **基线用"manifest + findings 快照"**，不要依赖平台（我们是桌面软件，无 SonarQube Server）。每轮存：`manifest.json`（§4）+ `findings.json`（含 fingerprint）。
2. **门禁只认"新问题"**：首轮（无 baseline）全量建基线但**不阻断**（否则新项目一进来就红）；从第二轮起只阻断新问题。这就是 Clean-as-you-code。
3. **稳定 ID 必须落 SARIF 兼容字段**：即使不真的输出 SARIF，也按 `partialFingerprints` 语义存 fingerprint，未来接 CI/平台零摩擦。
4. **"跳过未变"要按语言能力分级**：纯文本/独立文件直接跳过；有跨文件语义的语言（TS/JS/Java/Python）至少要跑"受影响单元 + 反向依赖 1 跳"。
5. **首轮成本单独预算**：首轮全量 = 贵，且用户能接受（一次性）。产品上要明确"首轮慢、后续快"。

### 【风险】

- **产品内部机制不公开**：CodeRabbit/Qodo 的 baseline/去重实现是闭源，我们只能抄"公开可见的外部行为"，不能声称复制其内部机制。本文标注了依据等级。
- **baseline 漂移**：长时间不审计后再跑，baseline 过旧 → 新问题暴增。对策：baseline 带"上次审计 commit"，超过 N 轮强制"重新建基线（不阻断）"。
- **fingerprint 冲突**：相同规则 + 相同代码片段在多个文件出现 → 需要 path 进 fingerprint（已含），但**移动文件**会导致"旧问题消失 + 新问题出现"→ 用 content hash 做重命名关联（可选优化）。
- **误报噪音**：增量审计只报新问题，但如果规则本身精度低，新问题里仍然噪音大 → 规则回放验证（§5）是前置条件。

---

## 7. "变更实质判定"：实质代码变更 vs 仅格式化/注释/空白

### 【结论】

用一个**四级判定链**（成本从低到高，前一级"非实质"直接短路）：

- **L0 文件级**：`git diff --quiet <base> <head> -- file` 或 blob hash 相同 → 未变化（0 成本）。
- **L1 文本级（git 内置）**：`git diff -w -b --ignore-blank-lines` 输出为空 → **仅空白变化**；`-I <正则>` 忽略"所有行都匹配正则"的变更 → **仅注释变化**（正则针对单行注释/块注释边界，需按语言写）。
  - 【已核实】本机 `git 2.54.0.windows.1` 的 `git diff -h` 明确列出：`-w/--ignore-all-space`、`-b/--ignore-space-change`、`--ignore-space-at-eol`、`--ignore-cr-at-eol`、`--ignore-blank-lines`、`-I/--[no-]ignore-matching-lines <regex>`。
  - **注意**：`-w` 只对"同一行的空白差异"有效；**格式化器重排（换行/缩进结构变化）会让行内容改变 → L1 判不出来**，必须上 L2。
- **L2 AST 归一化哈希**：解析为 AST → 只保留"结构 + 标识符 + 字面量"（丢弃注释、空白、逗号尾随、括号冗余、引号风格等）→ 序列化 → `SHA256` 比较。相同 → **语义等价**（非常强的证据）。
  - 归一化建议：`token stream`（去掉 trivia/comments）+ 节点类型栈 + 标识符表 + 字面量规范化（数字格式、字符串转义）；函数/类顺序**保留**（顺序可能影响副作用）；import 顺序**排序后**比较（若项目规则允许多种顺序）。
- **L3 结构 diff**：对"AST 不等但疑似纯移动/重命名/重排"做树匹配（difftastic/Gumtree 思路），若差异仅为节点移动/标识符改名（且无新增删除）→ 降级为"轻量审计"（只检查命名/结构，不跑全文质量审计）。
- **L4 格式化器识别**：直接问项目 formatter："这个文件在 base 上未格式化、在 head 上已格式化，且 `formatter(head) == head`" → 判定为"纯格式化提交"。可用 `prettier --check`、`rustfmt --check`、`gofmt -l`、`black --check`、`clang-format --dry-run -Werror`。
- **兜底**：任何一级无法判定（解析失败、非源码文件、二进制）→ 标记 `unknown` → 走"低成本单次 LLM 摘要审计"（只问"这段 diff 是否仅格式化/注释"，输出 1 个 token 级结论，可缓存）。

### 【公式 / 伪代码】

```text
decide(change) -> {NONE, COSMETIC, STRUCTURAL, SUBSTANTIVE, UNKNOWN}:
  if blob_old == blob_new: return NONE
  if git_diff_w_b_blank(change) == "": return COSMETIC        # 仅空白
  if git_diff_with_comment_regex(change) == "": return COSMETIC  # 仅注释（需语言感知正则）
  if ast_norm_hash(old) == ast_norm_hash(new): return COSMETIC   # 语义等价（强证据）
  if is_move_or_rename_only(old_ast, new_ast): return STRUCTURAL # 轻量审计
  if formatter_only(change): return COSMETIC                     # L4
  if ast_parse_failed(change): return UNKNOWN
  return SUBSTANTIVE

# ast_norm_hash 的实现要点
def ast_norm(ast):
    toks = []
    for n in walk(ast):                      # 深度优先，跳过 comment / extra / whitespace 节点
        if n.is_comment(): continue
        if n.type in STRUCTURAL_NOISE: continue        # 如 ";" "(" ")" 等由父节点隐含的标点
        toks.append(n.type)
        if n.is_named_leaf(): toks.append(normalize_literal(n.text))
    return sha256("\x1f".join(toks))
# 注意：不要去掉"字符串字面量内部的空白"——那是语义！只去 trivia。

# 格式化提交识别（批量/提交级）
def is_format_batch_commit(commit, formatter):
    files = changed_files(commit)
    if not files: return False
    only_ws = all(git_diff_w(f)== "" for f in files)
    if only_ws and formatter_clean_at(commit.parent) is False and formatter_clean_at(commit): 
        return True
    # 或：统计"仅空白/注释变更行 / 总变更行" > 0.98 且涉及文件数 >= 5
```

**误判风险与对策**（这是本节最重要的部分）：

| 风险 | 例子 | 后果 | 对策 |
|------|------|------|------|
| 字符串内空白被忽略 | `"a b"` → `"ab"`，但 `-w` 认为相同 | 漏报语义变化 | 只把 `-w/-b` 当**辅助**证据；最终以 AST 归一化为准；字符串字面量保留原样 |
| 注释承载契约 | JSDoc 参数变更、`// eslint-disable`、license header | 漏报"规范/契约变化" | 注释变更单独归类为 `DOC_ONLY`，跑"注释/文档审计"（廉价），不直接跳过 |
| AST 归一化吃掉语义 | 逗号运算符、可选链、类型注解、装饰器 | 误判等价 | 归一化白名单要按语言逐条定义并单测；不确定就归 `UNKNOWN` |
| 格式化工具版本不同 | prettier 大版本重排 | 全仓 diff | L4 识别 + `.git-blame-ignore-revs` 思路（把纯格式化提交登记，审计时跳过）【推断：git 支持 blame 忽略文件，审计可复用同一清单】 |
| 混合提交（格式化 + 功能） | 同 commit 里 90% 格式化 + 10% 逻辑 | 误判整提交为 COSMETIC | 按**文件**判定，不按提交；文件内再按 hunk 判定；逻辑 hunk 必须审 |
| 模板/生成文件解析失败 | Vue/Svelte/JSP/Protobuf 生成物 | UNKNOWN 洪水 | 白名单：生成物/锁文件直接跳过；模板语言先不支持 AST，走 L1 |
| 重命名 + 修改 | rename + 5 行改动 | 误判 STRUCTURAL | 用 git rename 检测 + 内容相似度；改动行数 > 阈值即 SUBSTANTIVE |
| CRLF/LF、编码、BOM 差异 | Windows 协作常见 | 全仓 COSMETIC 误判或全 SUBSTANTIVE | 归一化换行/BOM 后再比较；`.gitattributes` 统一 |

### 【来源 URL】

- git diff 忽略空白/空行/匹配行（`-w`/`-b`/`--ignore-blank-lines`/`-I`）：https://git-scm.com/docs/git-diff ；本机 `git diff -h` 实测输出（git 2.54.0.windows.1）已核实
- 忽略空白差异的实践与坑（第三方文章）：https://articles.mergify.com/git-diff-ignore-whitespace/
- 结构 diff 工具（AST 级比较，L3 可复用其思路）：https://github.com/Wilfred/difftastic
- Gumtree（AST 差异与移动/重命名检测研究工具）：https://github.com/GumTreeDiff/gumtree
- git blame 忽略纯格式化提交（`.git-blame-ignore-revs` 生态，可复用到审计跳过清单）：https://git-scm.com/docs/git-blame
- 格式化器检查命令（prettier/rustfmt/gofmt/black/clang-format 的 `--check` 语义）：https://prettier.io/docs/cli ；https://docs.astral.sh/ruff/formatter/

### 【落地建议】

1. **判定结果落库**：`file_change(round, path, decision, evidence)`；evidence 记录"L1/L2/L3/L4 哪一级命中"，便于审计追溯与误判复盘。
2. **默认保守**：L2（AST 哈希）相等才算"语义等价"；L1 仅空白/注释 → 归 `COSMETIC` 但**记录注释 diff**（供文档审计）。
3. **按文件 + 按 hunk 两级判定**：文件级先过滤（整文件仅格式化），hunk 级再过滤（混合提交里的格式化 hunk）。
4. **生成物白名单**：`dist/ build/ out/ *.min.js *.lock package-lock.json`、Snapshots、`.pb.go`、`_generated` → 直接 `SKIP`（不进审计，但进 manifest 以免下轮又算）。
5. **误判可观测**：每轮统计 `COSMETIC/UNKNOWN/SUBSTANTIVE` 数量；若 `UNKNOWN` 占比 > 5%，加解析器或降级策略；若用户反馈"漏审"，可回放该轮 diff。
6. **Windows 特有**：统一 `core.autocrlf=false` + `.gitattributes` 文本归一化，否则 CRLF 差异会制造大量假 diff。

### 【风险】

- 语义等价的"判定"本质不可判定（图灵完备语言），只能做**保守近似**；错判为 COSMETIC 会漏审 → 代价高。**必须提供"强制全审"开关**与"按规则类型绕过实质判定"（例如红线类规则不看是否实质，总是跑规则引擎 —— 规则便宜）。
- 归一化实现是最容易出 bug 的地方：必须给 10–20 个"已知等价/已知不等价"的样本做单测（fixture）。
- L3 结构 diff 复杂度高，不建议自研；先做 L0–L2 + L4，L3 用"轻量启发式"（改动行数少 + AST 大小不变）代替。

---

## 8. 推荐 5 个关键技术组合 + 节省比例估算

> 估算纪律：以下全部是**解析模型 + 量级区间**，不是 benchmark。参数（r、覆盖率、压缩比）必须用本项目历史轮次回放校准；回放方法在 8.2。

### 组合 C1：增量指纹门控 + 实质判定（基础盘）

- **组成**：§4 内容寻址指纹（file/unit 两级）+ §7 四级实质判定 + §6 baseline/fingerprint 去重。
- **作用**：把"每轮全量"变成"每轮只审变更单元"；`COSMETIC` 直接零成本跳过。
- **估算**：
  - 单轮**实质变更文件占比** `r`（典型项目 3–15%，【待实测】）。
  - 设全量审计成本 `T_full ≈ N_f * c`（N_f 文件数，c 每文件均摊 token）。
  - 增量后 `T_round ≈ (r*N_f + c0)*c`，c0 为固定上下文开销（几条 system 提示 + 报告模板）。
  - 当 `r = 5–10%` 且 c0 可忽略 → **节省 90–95%**；取保守 `r = 15%、c0 = 10%` → **节省 ~75–85%**。
  - 叠加 `COSMETIC`（占提交 5–20%，【待实测】）→ 再降一点，落在 **78–90%**。
- **置信度**：机制【已核实】；比例【推断/待实测】。

### 组合 C2：Repo Map 上下文层（结构化替代全文）

- **组成**：§1 tree-sitter 符号图 + 个性化 PageRank + 预算二分 + `grep-ast` 式关键行渲染；personalization 用"本轮变更文件 + 其反向依赖"。
- **作用**：给 LLM 的**跨文件结构上下文**从 O(仓库) 变成固定 B（1.5k / 4k / 8k 分档），且对"结构/模块化"审计已经足够（签名 + 关键行）。
- **估算**：全仓源码或全仓 outline 的上下文成本 `T_ctx_full` 与仓库规模成正比（1k 文件仓库轻松 100k+ tokens）；替换为 `B = 4k` → 上下文部分节省 `1 - 4k/T_ctx_full`，**大仓 90%+，小仓 30–50%**。
  - 注意：这只节省"上下文"分量，LLM 输出/推理 token 不变。
- **置信度**：算法参数【已核实】；压缩收益【推断】。

### 组合 C3：规则编译层（Semgrep/ESLint/Ruff 前置）

- **组成**：§5 LLM 发现 → 规则 → 回放验证 → 版本化规则集；规则命中直接产出 finding（0 token），LLM 只看规则未覆盖项 + 规则盲区抽样。
- **作用**：可确定治理项（红线/结构/命名/复杂度/依赖方向）从"每轮 LLM 判断"变为"零 token 判定"。
- **估算**：设历史问题中可规则化比例为 `k`（保守 0.5，激进 0.7，【待实测】），规则引擎与 LLM 判定成本比为 `0`；则同轮 LLM audit token 约降为 `(1-k)` → **省 50–70%**（在 C1 已把范围缩到变更集之后，这个比例仍然成立，因为"变更集内的可规则化问题"同样被规则吃掉）。
- **置信度**：机制【已核实】；`k`【待实测】。

### 组合 C4：决策缓存（确定性 + 保守语义）

- **组成**：§5 的 `llm_cache_key`（模型/参数/模板/上下文/规则集/schema 全进 key）+ `temperature>0 时多次一致才缓存` + **provider prompt 前缀缓存**（把稳定前缀放前面，利益最大化）+ 仅对"解释/建议"用语义缓存。
- **作用**：① 同一单元未变化 → 100% 命中；② 不同单元但前缀相同 → provider 端缓存命中（折扣级，非 100%）；③ 语义缓存处理"换皮问题"。
- **估算**：与 C1 部分重叠（C1 已让"未变单元"不进审计范围），**去重记账后**的净收益主要来自：跨项目/跨模块的"相同问题模式"、以及"同一单元在轮次间被重复深审"（例如 QA 多轮）→ 保守 **10–25%**，乐观 30–40%（【待实测】）。
- **置信度**：机制【已核实】；命中率【待实测】。

### 组合 C5：分层审计流水线 + 升级策略（把贵模型用在该用的地方）

- **组成**：`规则引擎 → AST/结构分析 → repo map + 小模型审计 → 大模型深审`，每层输出"置信度/命中证据"，只有 L1/L2 未覆盖或高危项才升级。
- **作用**：不是省"单次调用"的 token，而是**减少深审调用次数**；同时让每层 prompt 更短（专用模板）。
- **估算**：设深审触发率 `p`（0.2–0.4，【推断】），深审成本占全量审计的 70%（重上下文）→ 综合再降 **20–40%**。
- **置信度**：【推断】，需实测各层升级率。

### 8.1 组合总账（量级口径）

| 组合 | 主要作用维度 | 单独估算节省 | 与其他组合的重叠 | 采用后累计（量级） |
|------|--------------|--------------|------------------|--------------------|
| C1 增量+实质判定 | 范围（文件数） | 75–90% | 是后续所有组合的前提 | **75–90%** |
| C2 repo map | 上下文大小 | 上下文部分 30–95%（随仓库规模） | 与 C1 叠加（剩余部分） | **82–94%** |
| C3 规则编译 | 问题类型（占比 k=0.5–0.7） | 同轮 LLM 部分 50–70% | 在剩余 LLM 部分上再乘 (1-k) | **88–96%** |
| C4 决策缓存 | 重复调用 | 净 10–25% | 与 C1 重叠，去重后记 10–20% | **90–97%** |
| C5 分层升级 | 深审次数 | 20–40% | 与 C2/C3/C4 有交互 | **92–98%（乐观）** |

**诚实结论**：
- 达成 **≥80% 在多数中等规模项目、常规轮次上是可达的**（关键前提：r ≤ 15%、k ≥ 0.5、仓库有结构化上下文需求）。
- 但 **P90 最差轮**（全仓重构、依赖大升级、批量格式化）可能只有 50–75%。
- **必须**在真实项目跑 20+ 轮回放后，用实测参数替换上表；若实测 < 80%，优先补 C1（范围）与 C3（规则覆盖），而不是继续优化 C4。

### 8.2 估算与校准方法（可执行）

```text
1) 埋点：每轮每阶段记录 {round, stage, model, prompt_tokens, completion_tokens, cache_hit, unit_id}
2) 基线：另存一份"全量审计"的影子预算（用同一套模板对全仓跑，或历史首轮数据）
3) 离线回放：按轮次重放 manifest，计算
     S = 1 - Σ_round T_round / Σ_round T_full
   同时输出 P50/P90/最差轮，以及各阶段占比（rules/parse/ctx/llm/retry）
4) 敏感度：对参数 (r, k, 压缩比 α, 缓存命中率 h) 做 ±50% 扰动，看 S 是否仍 ≥80%
5) 校准：用真实 usage 校准 token 估算器（§2 回归），误差 >15% 时重训系数
6) 回归：每次改规则集/模板/模型，跑 5 轮固定样本，S 与"新问题检出率"同时看（不能只省 token 而漏报）
```

### 8.3 反例与边界（什么情况下达不到 80%）

- 单轮真实变更占比 > 30%（大重构/迁移）。
- 项目几乎无可规则化项（k < 0.3，例如纯架构演进评审）。
- 仓库很小（<200 文件）：全量本来就便宜，增量固定开销占比高（c0 主导）。
- 每轮都换模型/改 prompt/改规则：缓存全失效。
- 用户要求"每轮都必须给全量结论"：那是产品需求冲突，要显式告知 token 成本。

---

## 9. 不确定项清单（必须实测/补充核实）

1. **【待实测】真实 r（单轮实质变更文件占比）分布**：需要 3–5 个真实项目的 git 历史统计（含 COSMETIC 过滤前后）。
2. **【待实测】规则可覆盖率 k**：需要历史 LLM 发现样本分类统计。
3. **【待实测】web-tree-sitter 在目标 Electron/Windows 上的解析吞吐**（文件/秒）与内存曲线；README 只说"considerably slower"，无数字。
4. **【待实测】Semgrep CE 在 Windows 原生环境的可用性/性能/语言覆盖**；跨文件分析是否必须 Pro；最新版 CE 的 taint 能力边界。
5. **【待核实】gitingest 的 token 计数实现细节**（抓取 README 失败；生态文档称 tiktoken，未逐字确认）。
6. **【待核实】repomix `--compress` 的具体实现与版本行为**（是否基于 tree-sitter 压缩、是否有损）。
7. **【不确定】CodeRabbit/Qodo 内部 baseline/去重机制**：闭源，只能依据公开文档与第三方对比；不要在产品里声称"与它们相同的算法"。
8. **【待实测】语义缓存在代码审计场景的误命中率**：无公开 benchmark；阈值/验证策略必须自建评测。
9. **【待核实】模型 tokenizer 差异**：DeepSeek/Claude/Gemini 与 tiktoken 的偏差系数需回归校准；同名模型静默更新需漂移巡检。
10. **【待核实】Aider repo map 的 PageRank 收敛/稳定性**：源码未覆盖 alpha/tol，但 float 顺序可能影响 tie；需要验证"同输入跨平台同输出"是否成立。
11. **【不确定】provider prompt caching 的折扣/命中规则**（各家不同、随合同变化），只能作为"额外收益"，不能写进 ≥80% 的主预算。
12. **【法务待确认】Semgrep CE（LGPL 2.1）随桌面软件打包分发的合规路径**；官方规则（Semgrep Rules License v1.0）不可再分发。

---

## 10. 参考来源（全部为本次调研实际访问/引用的 URL）

### Aider / repo map
- https://aider.chat/docs/repomap.html
- https://aider.chat/2023/10/22/repomap.html
- https://raw.githubusercontent.com/Aider-AI/aider/main/aider/repomap.py
- https://networkx.org/documentation/stable/reference/algorithms/generated/networkx.algorithms.link_analysis.pagerank_alg.pagerank.html
- https://github.com/Aider-AI/grep-ast

### 仓库压缩 / token 计数
- https://raw.githubusercontent.com/yamadashy/repomix/main/src/core/metrics/TokenCounter.ts
- https://www.npmjs.com/package/repomix
- https://pkg.go.dev/github.com/holistic-engineering/code2prompt
- https://github.com/mduck/code2prompt
- https://github.com/cyclotruc/gitingest
- https://pypi.org/project/gitingest-tddschn/
- https://developers.openai.com/cookbook/examples/how_to_count_tokens_with_tiktoken
- https://github.com/openai/tiktoken

### tree-sitter / Electron
- https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md
- https://www.npmjs.com/package/web-tree-sitter
- https://github.com/tree-sitter/node-tree-sitter
- https://github.com/tree-sitter/tree-sitter-cli
- https://github.com/WebAssembly/wasi-sdk
- https://www.npmjs.com/package/@kreuzberg/tree-sitter-language-pack-wasm
- https://github.com/proffesor-for-testing/agentic-qe/blob/3b569fdf0169f78f5e0eb6cbb1527e410d876c27/docs/plans/web-tree-sitter-migration.md

### 构建系统缓存 / 增量
- https://bazel.build/remote/caching
- https://bazel.google.cn/versions/7.0.0/remote/caching?hl=en
- https://turborepo.dev/docs/crafting-your-repository/caching
- https://19.nx.dev/concepts/how-caching-works
- https://19.nx.dev/recipes/running-tasks/configure-inputs
- https://docs.gradle.org/current/userguide/build_cache_concepts.html

### 规则引擎 / LLM 缓存 / 语义缓存
- https://semgrep.dev/pricing/
- https://docs.semgrep.dev/licensing.md
- https://github.com/semgrep/semgrep
- https://semgrep.dev/blog/2024/important-updates-to-semgrep-oss/
- https://docs.semgrep.dev/writing-rules/rule-syntax
- https://docs.semgrep.dev/writing-rules/testing-rules
- https://devguide.owasp.org/en/05-implementation/05-static-analysis/01-semgrep/
- https://docs.semgrep.dev/for-developers/overview
- https://docs.semgrep.dev/for-developers/cli
- https://eslint.org/docs/latest/extend/custom-rules
- https://docs.astral.sh/ruff/
- https://arxiv.org/html/2502.03771v3
- https://github.com/zilliztech/GPTCache

### 增量审计产品 / 研究
- https://docs.sonarsource.com/sonarqube-server/discovering/code-analysis/incremental-analysis.md
- https://docs.sonarsource.com/sonarqube-server/10.6/analyzing-source-code/pull-request-analysis/introduction.md
- https://docs.sonarsource.com/sonarqube-server/user-guide/about-new-code
- https://docs.sonarsource.com/sonarqube-server/2025.6/project-administration/adjusting-analysis/configuring-new-code-calculation
- https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support
- https://docs.coderabbit.ai/pr-reviews/which-files
- https://docs.coderabbit.ai/pr-reviews/when-reviews-run
- https://docs.coderabbit.ai/overview/architecture
- https://www.morphllm.com/github-ai-code-review
- https://docs.qodo.ai/code-review/use-qodo-in-prs/use-related-prs-as-review-context
- https://www.sourcery.ai/blog/review-just-your-changed-code/
- https://www.sourcery.ai/changelog/2022-10-12
- https://github.com/sourcery-ai/action
- https://www.volcengine.com/article/3545656

### 变更实质判定
- https://git-scm.com/docs/git-diff
- https://git-scm.com/docs/git-blame
- https://articles.mergify.com/git-diff-ignore-whitespace/
- https://github.com/Wilfred/difftastic
- https://github.com/GumTreeDiff/gumtree
- https://prettier.io/docs/cli
- https://docs.astral.sh/ruff/formatter/

---

## 附录 A：可直接照搬的参数表（repo map）

| 参数 | 建议值（起点） | 来源/依据 |
|------|----------------|-----------|
| 图节点 | 文件（相对路径归一化） | Aider 源码 |
| 边方向 | `referencer → definer` | Aider 源码 |
| 边权 | `mul * sqrt(ref_count)`；chat/变更文件源节点 ×50；mentioned ident ×10；snake/kebab/camel 且 len≥8 ×10；`_` 前缀 ×0.1；>5 定义者 ×0.1；孤立定义自环 0.1 | Aider 源码 |
| 个人化向量 | 相关文件 p=100/N，其余 0；dangling 同 personalization | Aider 源码 |
| PageRank | alpha=0.85, max_iter=100, tol=1e-6, weight="weight" | networkx 默认（Aider 未覆盖） |
| 预算 | 结构与红线 1.5k；质量 4k；深审 8k；无相关文件时 ×8（上限 context-4096） | Aider：1k 默认、×8、padding 4096 |
| 二分 | 初始 `min(B//25, N)`；接受误差 15%；`token_count` 长文采样外推 | Aider 源码 |
| 渲染 | 只输出符号关键行，`⋮...` 省略；单行截断 100 字符 | Aider 源码 |
| tokenizer | o200k_base 估算 + usage 回归校准 | §2 |

## 附录 B：hash 输入清单 + 失效矩阵

见 §4 两张表（可直接作为实现规格）。

## 附录 C：审计单元划分建议

- `unit` = 一个"模块/包"（目录级），过大则审计粒度粗（命中率低），过小则跨模块问题漏报。
- 起始建议：`src/<module>/**` 为一个 unit；根级配置/共享代码单独一个 unit；测试代码单独 unit（可只跑规则）。
- 每个 unit 记录：`H_unit`、`findings`、`last_audited_round`、`deps[]`（依赖的 unit）、`rdeps[]`（反向依赖）。
- 跨 unit 的审计（循环依赖、架构分层）作为"项目级 audit"单独缓存，key = `H_project`，每轮只在依赖图变化时跑。

## 附录 D：落地顺序（建议的 6 个里程碑）

1. **M1 记账与回放框架**（没有它，所有节省比例都是猜）：埋点 + manifest + 全量基线预算。
2. **M2 内容指纹 + 实质判定**（C1）：先做到"不变的不审、格式化不审"。
3. **M3 tree-sitter 解析层**（§3）：outline + 符号图 + AST 归一化哈希（服务 C1 的 L2）。
4. **M4 repo map 上下文层**（C2）：预算二分 + 关键行渲染。
5. **M5 规则编译与回放**（C3）：先做 5–10 条高价值规则，验证精度后扩张。
6. **M6 缓存分层与语义缓存**（C4/C5）：最后做，因为前面没有它也能达标，它是锦上添花。
