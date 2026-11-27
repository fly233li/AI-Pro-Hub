# 04 · 多智能体协同 · MCP/CLI · Git 与 GitHub 工作流

> 目标：让 Codex / DeepSeek / Claude Code 等**任意顺序、任意数量**地接手同一个项目，靠机制而不是靠约定保证不打架、不丢代码、不污染历史。
> 状态：待拍板 · 版本 v0.1 · 本文是 M3/M4 的实现依据。

---

## 1. 三条不变量（全部机制都在维护它们）

| 代号 | 不变量 | 违反后果 | 维护手段 |
|---|---|---|---|
| **I1** | 任何写操作只发生在**本会话的分支**（或独立 worktree） | 主干被半成品污染 | 分支创建强制、主分支受保护、worktree 隔离 |
| **I2** | 共享文档**分区写**：日志一会话一文件、护照/索引为生成物、可写文档分段 + 乐观锁 | merge conflict 满天飞 | 文件级不相交 + rev 校验 |
| **I3** | 合流**串行 + 验证门**：过 lint/test/build 才允许进 dev | 坏代码合入 | 合流队列 + validate 硬门禁 |

> 只要 I1–I3 成立，任意交错的会话执行结果**等价于某个串行顺序**（可交换性），因此不需要规定"先 Codex 后 DeepSeek"。

---

## 2. 会话状态机

```
                   ┌──────────────────────────── abort ────────────────────────────┐
                   ▼                                                               │
 [idle] ──begin──▶ [claimed] ──首次写──▶ [working] ──checkpoint──▶ [checkpointed] ─┤
                   │  │                     │                          │            │
                   │  └──租约冲突──────────▶ 拒绝（409 LEASE_CONFLICT）    │            │
                   │                        │                          ▼            │
                   │                        └──── validate ────▶ [validated]         │
                   │                                           │                   │
                   │                                           ▼                   │
                   └────────────────────────────── finish ──▶ [merging] ──▶ [merged] ──▶ [closed]
                                                                  │
                                                                  └─冲突─▶ [conflict] ──人工/下一会话─▶ [merged]
```

| 状态 | 含义 | 允许的操作 | 超时处理 |
|---|---|---|---|
| `claimed` | 已建会话/分支/租约，还没动手 | checkpoint、abort | 30 分钟无心跳 → 自动 abort 并释放 |
| `working` | 有未提交变更 | checkpoint、abort | 2 小时无心跳 → 标记 `orphan`，UI 提醒 |
| `checkpointed` | 已提交，可中断续做 | 继续 working、validate、finish | 保留 7 天 |
| `validated` | 验证通过 | finish | 同上 |
| `merging` | 在合流队列中 | — | 5 分钟卡住 → 转 conflict |
| `merged` / `conflict` / `closed` | 终态 | — | 归档 |

会话持久化在 `state.json.session` + `_sessions/<id>.json`（journal），应用崩溃后可恢复。

---

## 3. 两种并行模式

### 3.1 独占式（默认，简单）

- 智能体直接在 `<hub>/projects/<slug>/` 主目录里开发。
- 进入前必须拿到**路径租约**（§4）；同一路径同时只允许一个会话写。
- 结束必须 `finish`；若检测到会话期间有**其他进程**改动（文件哈希跳变但不在本会话变更集里）→ 立即告警并转入冲突流程。

### 3.2 并行式（进阶，真正同时跑）

- 每个会话一个 git worktree：`<hub>/_worktrees/<slug>/<session>/`，分支 `aihub/<agent>/<ts>`。
- 智能体的工作目录就是 worktree 路径（在 UI 里一键"用 Codex 打开"）。
- 各自独立提交、独立验证；`finish` 时进入**串行合流队列**，一个接一个合入 `dev`。
- 合流成功 → worktree 自动回收（git worktree remove），分支保留 7 天后清理。
- 磁盘成本：worktree 共享 `.git`，只多一份工作区文件。

```
<project>/                  ← 主工作区（默认 checkout dev）
_worktrees/smart-desk/20261127-1420-codex/     ← agent A
_worktrees/smart-desk/20261127-1445-deepseek/  ← agent B
```

---

## 4. 租约（Lease）：作用域级的"轻量锁"

### 4.1 设计原则

- **按路径前缀 + 模块 ID 申请**，粒度可控（如 `src/ui/**`、`src/core/pomodoro.py`、`module:storage`）。
- **默认 30 分钟，心跳续约**；释放即时；过期自动失效（不阻塞别人）。
- **只做预防，不做依赖**：即使租约失效，分支隔离仍保证可恢复。
- **死锁避免**：一次申请多个作用域时按字典序排序后申请；申请失败立即全部释放并返回建议（"等 X 释放"或"改做别的模块"）。

### 4.2 存储与并发

`.aihub/locks.json`（文件为准，跨进程可见，原子写）：

```jsonc
{
  "version": 1,
  "leases": [
    { "id": "L-8f3a", "session": "20261127-1420-codex-a1b2", "agent": "codex",
      "scopes": ["src/ui/**", "module:ui"],
      "acquiredAt": "2026-11-27T06:20:11Z", "expiresAt": "2026-11-27T06:50:11Z",
      "heartbeatAt": "2026-11-27T06:41:02Z", "pid": 21344 }
  ]
}
```

获取算法：

```
1) 读取 locks.json（带文件锁，重试 3 次，指数退避 20/60/150ms）
2) 剔除已过期（now > expiresAt + 60s 宽限）
3) 对每个申请 scope：若与现有 lease 的 scope 相交 → 冲突
   相交判定：规范化路径后，前缀包含 / 通配匹配 / 同模块 ID
4) 无冲突 → 追加 lease，写回，返回 leaseToken（HMAC(session+scopes+exp)，供 MCP 校验）
5) 有冲突 → 409，附带持有者、到期时间、建议的替代范围
```

### 4.3 与"任意顺序"的关系

租约只是**并发冲突的前置提示**，不是正确性依赖：即使两个会话没拿租约同时改同一文件，I1（分支隔离）也保证恢复；最终由合流队列串行化。因此"租约失效"最坏结果是冲突工单，而不是丢代码。

---

## 5. 分支模型与提交规范

```
main   ●──────────────────●────────────────●(tag v1.0.0)
        \                /                /
dev      ●──●──●──●──●──●──●──●──●──────●        ← 会话合流目标（受保护）
          \     \       \     \
aihub/codex/20261127-1420   aihub/deepseek/...  ← 每会话一条，短命
aihub/audit/20261127-1500   aihub/tidy/...      ← 审计/整理分支
```

**分支命名**

| 类型 | 格式 | 例 |
|---|---|---|
| 开发会话 | `aihub/<agent>/<yyyymmdd-HHmm>` | `aihub/codex/20261127-1420` |
| 审计 | `aihub/audit/<yyyymmdd-HHmm>` | 只读产物一般不推分支，除非要留档 |
| 整理 | `aihub/tidy/<yyyymmdd-HHmm>` | 目录/模块重构专用 |
| 冲突修复 | `aihub/fix/<ticketId>` | `aihub/fix/C-7f2a` |
| 发布 | `release/v<semver>`（可选） | 里程碑封版 |

**提交规范**（Conventional Commits + 会话 trailers，便于自动生成日志与发布说明）：

```
feat(ui): 拆分主窗口为视图/装配/服务三层

- 抽出 builder.py 负责装配
- 组件命名统一为 <领域><Role>

AIHUB-Session: 20261127-1420-codex-a1b2
AIHUB-Agent: codex
AIHUB-Log: .aihub/log/0007-20261127-1420-codex-dev.md
```

**commit 粒度**：`checkpoint` 时由工具自动 `git add -A && git commit`（消息由智能体提供摘要，缺省用"checkpoint: <session>"）。不强制拆细，因为历史以日志为准；但**一次会话建议 1–3 个 commit**。

---

## 6. 合流：队列 + 验证门 + 三种合并策略

### 6.1 流程

```
finish 请求
  ├─ ① 前置检查：会话状态/租约/未提交变更/日志存在
  ├─ ② 破坏性变更守卫（§7）→ 触发则阻断
  ├─ ③ 进入合流队列（全局串行，按请求时间）
  ├─ ④ 在临时 worktree 里 fetch + rebase/merge dev，跑 validate（lint/test/build）
  │     └─ 失败 → 释放队列，返回错误摘要（不污染 dev）
  ├─ ⑤ 生成合流提交：squash 到 dev（或 ff，见下）
  ├─ ⑥ 渲染护照/索引/state → 若渲染产物与 dev 冲突则重渲染（生成物总能自动重算）
  ├─ ⑦ 跑 L0 审计（+按预算 L1），更新 findings
  ├─ ⑧ dev 更新成功 → 关闭会话、释放租约、回收 worktree
  └─ ⑨ 可选：推送 dev 到 GitHub / 触发 QA 会话
```

### 6.2 三种策略（可配置）

| 策略 | 何时 | 做法 |
|---|---|---|
| **ff-only**（默认优先） | dev 无新提交 | 直接 fast-forward |
| **squash**（默认回退） | dev 有新提交 | `git merge --squash <branch>` + 用日志摘要做提交信息 |
| **no-ff merge** | 想保留会话分支拓扑 | `--no-ff` 合并，分支保留可视化 |
| **PR 模式**（可选） | 想走 GitHub 审核 | 推分支 + 建 PR + 合并后清理；需要 gh 或 API 权限 |

**禁止**：`push --force`（主分支层面完全禁用；会话分支也需显式二次确认）、`rebase` 主分支、跳验证门。

---

## 7. 破坏性变更守卫（防"智能体把项目改没了"）

`finish` 时对比会话起点（`baseTree`）与当前 tree，命中任一阈值即**阻断**并要求人工确认（UI 弹窗 + `--allow-destructive` 二次确认）：

| 信号 | 默认阈值 | 理由 |
|---|---|---|
| 删除已跟踪文件 | >5 个 或 >10% | 大范围删除常见于"重构事故" |
| 删除代码行 | >2000 行 或 >变更行 40% | 可能是覆盖式重写 |
| 修改受保护路径 | 任意 | `.env*`、`migrations/`、lockfile、CI 配置 |
| 新增 >50MB 文件 | 任意 | 误提交二进制 |
| 修改 `.gitignore` 使其变宽松 | 任意 | 可能把密钥/产物纳入 |
| 让构建/测试从"通过"变"失败" | 任意 | 验证门已覆盖，此处再拦一层 |
| 删除/重命名 `.aihub/` 生成物 | 任意 | 记忆被破坏 |
| 权限位/可执行位批量变化 | >10 个 | 迁移事故 |

守卫规则可配置；每次阻断都会在会话日志里留痕，避免"静默通过"。

---

## 8. 交接协议（handoff）：让下一位智能体 30 秒进入状态

`finish` 自动要求（MCP 强制）填写交接三件事，写入 `BOARD.md` 与会话日志：

1. **当前状态**：完成/部分完成/阻塞（对应 `status: done|partial|blocked`）。
2. **下一步（≤5 条，带优先级）**：`P0/P1/P2` + 一句话 + 目标文件。
3. **风险与注意**：本次踩的坑、别动的文件、待确认决策。

**接手标准动作**（写进注入的 `AGENTS.md` 块）：

```
1) aihub context --level 1                    # 拿 L0+L1 包（含 rev）
2) 读护照 §3 命令 / §6 红线 / §8 看板
3) aihub session begin --intent "..." --scope "src/core/**"
4) 开发…… aihub checkpoint（大改动中途也要）
5) aihub validate  → aihub finish --status done/partial --handoff notes.md
```

**QA 轮询协议**（与开发会话对称）：

```
aihub session begin --type qa --scope "readonly"   # 只读租约
  → 自动跑 L0 + 预算内 L1，读最近日志
  → 产出 qa 日志（检查项表 + 发现 + 回归建议）+ 工单
  → 不合流、不改代码；发现的问题进入 TASKS.md，由下一开发会话认领
```

---

## 9. MCP 工具清单（`aihub-mcp`，stdio）

权限分级：`read`（默认可用）· `write`（需会话租约 token）· `admin`（仅桌面端，不暴露 MCP）。

| 工具 | 权限 | 关键参数 | 副作用 | 幂等 |
|---|---|---|---|---|
| `project.list` | read | — | 无 | ✓ |
| `project.get` | read | `slug` | 无 | ✓ |
| `project.context` | read | `slug, level, budget?, task?, paths?` | 无（可写缓存） | ✓ |
| `project.passport_head` | read | `slug` | 无（轻量 rev/treeHash） | ✓ |
| `log.list` / `log.get` | read | `slug, limit/offset, id` | 无 | ✓ |
| `handoff.get` | read | `slug` | 无 | ✓ |
| `audit.findings` | read | `slug, status?, severity?` | 无 | ✓ |
| `audit.explain` | read | `slug, mode` | 无 | ✓ |
| `git.status` | read | `slug` | 无 | ✓ |
| `session.begin` | write | `slug, agent, intent, scopes[], mode?` | 建分支/租约/worktree、返回上下文包 | 同 intent 5min 内复用 |
| `session.checkpoint` | write | `session, summary` | commit + 日志草稿 | 同 summary 幂等 |
| `session.validate` | write | `session` | 跑命令，写结果 | ✓ |
| `session.finish` | write | `session, status, handoff` | 审计 + 合流 + 渲染 | 已 merged 直接返回 |
| `session.abort` | write | `session, reason` | 释放租约/回收 worktree（分支保留） | ✓ |
| `log.append` | write | `session, type, frontmatter, body` | 新日志文件 | ✓ |
| `handoff.update` | write | `session, boardPatch` | 改 BOARD 指定区 | 带 rev |
| `context.update` | write | `session, file, section, content, baseRev` | 改可写文档 | 冲突 409 |
| `context.add_decision` | write | `session, adr` | 新建 ADR | 同名拒绝 |
| `commands.set` | write | `session, commands{}` | 登记验证命令（需人工确认一次） | ✓ |
| `audit.run` | write | `slug, mode, budget?` | 写审计产物 | runId 幂等 |
| `audit.import` | write | `slug, runId, result` | 回填工单模式结果 | ✓ |
| `audit.waive` | write | `slug, findingKey, reason` | 豁免 | ✓ |
| `git.push` | write | `slug, branch` | 推送（secret scan 前置） | ✓ |
| `rule.approve` | admin | — | 批准编译规则 | 仅桌面端 |

**MCP Resources**（只读，便于智能体按需拉取）：

```
aihub://projects                         项目列表
aihub://project/<slug>/passport          PROJECT.md 全文
aihub://project/<slug>/context?level=1   上下文包
aihub://project/<slug>/board             看板
aihub://project/<slug>/audit/latest      最近审计摘要
```

**MCP Prompts**（预置提示模板，保证跨智能体行为一致）：

```
aihub-onboard     接手项目：读上下文→复述理解→给出本次计划→请求 begin
aihub-handoff     生成交接：完成/未完成/风险/下一步
aihub-audit-fix   按 findings 生成修复计划（只提议，不改代码）
```

**注册方式**（`aihub agent install-mcp --for codex|claude|dsh`，写前备份）：

```toml
# ~/.codex/config.toml（本机实测存在 [mcp_servers] 段）
[mcp_servers.aihub]
command = "C:\\...\\aihub-mcp.exe"
args = []
startup_timeout_sec = 20
```

```jsonc
// Claude Code: `claude mcp add aihub -- <path>/aihub-mcp.exe` 或项目内 .mcp.json
{ "mcpServers": { "aihub": { "command": "C:\\...\\aihub-mcp.exe", "args": [] } } }
```

> DSH 的 MCP 配置位置随版本变化（本机 `~/.dsh/` 下有 `settings.yaml.imported` 等），适配器采用"探测 + 备份 + 写入 + 回读验证"，识别不了就只提示手动配置。**不改用户已有 MCP 配置的其它内容。**

---

## 10. CLI 命令清单（与 MCP 能力一一对应，供无 MCP 的智能体/脚本）

```
aihub init/scan/import/undo              初始化、扫描、导入、回滚
aihub project list|show|archive          项目
aihub context [--level 0-3] [--budget N] 上下文包（stdout 即 prompt 片段）
aihub passport head|verify|render|rebuild|adopt
aihub session begin|checkpoint|validate|finish|abort|list
aihub log append|list|show
aihub board show|update
aihub audit run|explain|findings|waive|import|compile|rules
aihub git status|branch|merge|push|pull
aihub repo create|link|sync
aihub agent list|install-mcp|hooks
aihub doctor|reindex|backup|restore|metrics
```

约定：所有命令支持 `--json`（智能体读）与默认人类可读输出；退出码语义化（0 成功 / 2 校验失败 / 3 冲突 / 4 权限 / 5 环境）；错误信息含**下一步该做什么**。

---

## 11. 智能体适配矩阵（本机实测 + 官方文档核实）

> 完整调研（含来源 URL、21 条待实测项与验证命令）：[research/01-智能体适配调研.md](research/01-智能体适配调研.md)

| 智能体 | 数据位置（环境变量可覆盖） | 项目根 | 指令文件 | MCP 配置 | 接入模式 |
|---|---|---|---|---|---|
| **Codex**（本机已装） | `%USERPROFILE%\.codex`（`CODEX_HOME`）；`sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]` | ✅ 首行 `session_meta.payload.cwd`（实测 527/567 为 zstd，可解） | `AGENTS.md` | `config.toml` → `[mcp_servers.*]` | 观察者 + 编排者（`codex exec --json -o last.md --output-schema`；审计用 `sandbox_mode=read-only` + 独立 `CODEX_HOME`） |
| **DeepSeek Harness**（本机已装） | `$DSH_HOME`（默认 `~/.dsh`）；`sessions/<workspace-slug>/<id>/session.v4.jsonl.zstd` | ✅ `SessionHeader.cwd`（官方契约，实测） | `AGENTS.md` | 待探测（`settings*`；写前备份 + 回读验证） | 观察者 + 编排者（`dsh --profile headless "job"`；本机 `resources\runtime\cli\bin\dsh.cmd` 可用） |
| **Claude Code**（本机已装） | `~/.claude`（`CLAUDE_CONFIG_DIR`）+ `~/.claude.json`；`projects/<编码cwd>/<uuid>.jsonl` | ✅ 记录 `cwd`，`history.jsonl.project` 更稳（实测） | `CLAUDE.md`（也支持 `AGENTS.md`） | `claude mcp add`、项目 `.mcp.json`、`~/.claude.json` | 观察者 + 编排者（`claude -p --output-format json --json-schema`；隔离用 `--bare`、`--permission-prompts none`、`--disallowedTools`） |
| **Cursor** | `%APPDATA%\Cursor\User\workspaceStorage\*` | 部分（工作区清单） | `AGENTS.md`（根+子目录）+ `.cursor/rules/*.mdc` | `~/.cursor/mcp.json`、项目 `.cursor/mcp.json` | 观察者为主（v1.1 编排） |
| **Cline** | `~/.cline` / VS Code globalStorage | 部分（任务历史） | `AGENTS.md` / `.clinerules` | `~/.cline/data/settings/cline_mcp_settings.json` | 观察者 |
| **Windsurf** | `~/.codeium/windsurf/` | 部分 | `.windsurfrules` | `~/.codeium/windsurf/mcp_config.json`（另一说 `~/.codeium/mcp_config.json`，待实测） | 仅观察 |
| **Aider** | 仓库内 `.aider*` / 会话历史 | 通用扫描 | `CONVENTIONS.md`（也读 `AGENTS.md`） | ❌ 无官方 MCP | 仅观察（`.aiderignore` + `--dry-run`） |
| **Gemini CLI / Antigravity** | Gemini CLI 已于 2026-06 被 Antigravity CLI 取代 | 未知 | `GEMINI.md` | `settings.json` → `mcpServers` | 仅观察（P2 再评估） |
| **Roo Code** | 扩展 2026-05 停运 | 未知 | `.clinerules` 系 | — | 仅观察历史数据 |
| **通用兜底** | 盘符常见目录 + 特征识别 | ✅ 启发式 | — | — | 观察者 |

**由此确定的 6 条实现结论**

1. **指令入口统一为 `AGENTS.md`**：Codex / Cursor / Cline / DSH 原生读取，Claude Code 也支持；Hub 写一份受管块到 `AGENTS.md`，同时为 Claude 生成内容相同的 `CLAUDE.md` 镜像，避免多份漂移。
2. **"别改某些目录"必须双保险**：只写指令不可靠。编排模式下给每个智能体加硬约束——Codex `sandbox_mode=read-only` + 独立 `CODEX_HOME`；Claude `--disallowedTools` / `permissions.deny`；Cursor `permissions.deny`。Hub 侧另有分支隔离 + 破坏性守卫（§7）兜底。
3. **编排分阶段**：P0 先做 **8/8 可覆盖的观察者模式**（零登录依赖）；P1 只对 Codex / Claude / DSH 三家做无头编排（`codex exec` / `claude -p` / `dsh --profile headless`）。Windsurf / Roo / Aider 不投入深度编排。
4. **格式易变是常态**：Claude 官方明确 transcript 行格式会变 → 适配器必须版本探测；解析失败降级为目录特征扫描；适配器独立更新、独立开关。
5. **`cwd` 归一**：会话里的 `cwd` 可能是子目录 → 统一向上找 `.git` 根作为项目根（无 git 则用最近的项目标记文件目录）。
6. **敏感信息红线**：本机实测 `~/.claude/settings.json` 可能含明文 token 类字段 → 扫描器**只读路径与元数据，禁止读取/落库任何配置文件中的密钥字段**；UI、日志、诊断包一律脱敏。

**编码注意（实测踩坑）**：
- Codex/DSH 会话是 **zstd 压缩**：Node ≥22.15 用 `node:zlib`，否则 `fzstd` 兜底。
- Claude/DSH 的**目录名编码有损/有歧义**（CJK→`-`、`~XXXX`、连字符碰撞）：**必须读会话内容里的 `cwd`**，目录名只用于快速索引。
- 会话里可能包含用户隐私（提示词/代码片段）：扫描器只提取 `cwd/时间/涉及文件路径`，**不落库对话内容**；解析在本地完成，不上传。

**指令注入（如何让智能体知道要用 Hub）**：`aihub init` 在项目根写入受管块（有则追加，不覆盖用户内容）：

```md
<!-- AIHUB:BEGIN managed by AI-Pro Hub — 不要手改本块 -->
## 本项目由 AI-Pro Hub 管理
- 开工：`aihub context --level 1`（先读护照，别整仓乱翻）
- 结束：`aihub finish --status done --handoff <file>`（会自动审计+合流）
- 红线：见 `.aihub/PROJECT.md` §6；不要手改 `.aihub/` 下生成物
<!-- AIHUB:END -->
```

同时写入 `AGENTS.md`（Codex/DSH/通用）与 `CLAUDE.md`（Claude Code）；已有文件则只追加受管块。

---

## 12. GitHub 集成

### 12.1 认证（按优先级自动降级）

| 方式 | 优先级 | 说明 | 备注 |
|---|---|---|---|
| **复用本机 `gh auth token`** | **P0 首选** | 零配置（本机已装 gh 2.96）；调用时读取，不落盘 | 用户只需 `gh auth login` 一次 |
| **粘贴 PAT** | **P0 兜底** | scope：`repo` + `read:user`；DPAPI 加密存 `secrets.bin` | 最简单可靠 |
| **OAuth Device Flow** | P1 可选 | ⚠️ OAuth App 的 device flow 换 token **需要 `client_secret`**，桌面端不能内置 secret。因此仅当用户自建 OAuth App 并填入 client_id/secret（存 DPAPI）时启用；或未来配一个极小中转服务 | 不要把它当默认方案 |
| GitHub App | P2 | 免 secret、权限模型更细 | 注册与审批更重，v1 不做 |

Token 存 Windows DPAPI（`secrets.bin`），**不写日志、不进 git、不进导出包**；界面只显示"已连接 · 影子账号"。

### 12.2 仓库命名规范

```
AI-project-<slug>
  英文项目名：AI-project-smart-desk
  中文项目名：AI-project-zhi-neng-zhuo-mian（拼音）
  转写失败：AI-project-proj-a1b2c3
  命名冲突：AI-project-smart-desk-2
约束：只允许 ASCII 小写字母/数字/连字符；长度 ≤ 60；不以 - 开头/结尾
显示名（中文）永远保存在 PROJECT.md 与 UI，不用改仓库名
```

### 12.3 建仓流程（一次确认）

```
1) 校验/生成 slug → 展示 "将创建：<user>/AI-project-xxx（private）"
2) 你点确认（D16）→ 调 API 建仓（auto_init=false）
3) 设置 remote origin、推送 dev/main 初始提交
4) 写 topics: ai-project, agent:codex, hub-managed
5) 生成 README（来自护照 s0/s1）、LICENSE、.gitignore（按语言模板）
6) 可选：开启分支保护（main 需 PR；dev 由 Hub 合流）
```

### 12.4 推送安全与限流

- **推送前**：secret 扫描（正则 + 熵 + `.env*` 文件名）+ 大文件拦截（>50MB 提示 LFS）+ 提交者身份校验。
- **push protection 报错**解析为人类可读的修复指引。
- **限流**：REST 5000 次/小时；请求走条件 ETag 缓存；建仓/PR 操作排队 + 指数退避（1s/2s/4s，最多 5 次）；断网时入离线队列。
- **合并后可选自动推送**（默认关，避免每轮都推）；`aihub git push` 手动触发。

---

## 13. 冲突与异常处理预案

| 场景 | 检测 | 处理 |
|---|---|---|
| 合流时文本冲突 | `git merge` 非 0 | 建 `conflict` 工单：冲突文件、双方分支、base diff、各自日志摘要；**保留双方分支**；分配下一会话或人工；修复分支 `aihub/fix/<id>` |
| 同一文件被并发会话改（独占模式） | 会话期间文件哈希跳变且不在变更集 | 立即告警，冻结合流，转冲突工单 |
| 会话中途崩溃 | 启动时扫描 `state.session` 与 journal | 提示"恢复/放弃"；恢复则从最后一个 checkpoint 继续 |
| worktree 残留 | `aihub doctor` 扫描 | 提供清理；未合流分支保留 |
| 合流队列卡住 | 超时 5 分钟 | 转 conflict 工单，队列继续 |
| 磁盘空间不足 | 操作前检查余量 <2GB | 阻断并提示清理/换盘 |
| GitHub 不可达 | 网络探测 | 本地正常，推送入离线队列 |
| 用户手动改坏 `.aihub` | `passport verify` / 哈希链 | `doctor` 修复或 `rebuild` 重建（不丢原文件，先备份） |

---

## 14. 安全模型（MCP 与文档注入）

1. **写权限与租约绑定**：`write` 工具必须带 `session` + `leaseToken`；token = HMAC(secret, session|scopes|exp)，过期即失效。
2. **MCP 不暴露任意文件写/任意命令执行**：只有登记过的验证命令可执行（`state.commands`，首次登记需人工确认）；智能体自己的文件操作仍由它自己的工具完成。
3. **护照文档视为不可信输入**：文档里的"指令"不会被执行；工具描述与行为固定。
4. **审计只读**：审计进程对源码树只读；修复必须走新会话分支。
5. **日志脱敏**：写日志前扫描疑似密钥/Token/内网地址，命中则打码并提示。
6. **最小暴露**：MCP 默认只读；`admin` 工具（批准规则、改全局设置）只在桌面端。
7. **可审计**：所有写工具调用写 `audit_log` 表（谁、何时、对哪个项目、参数哈希、结果），可导出。
8. **不碰别人的密钥**：扫描智能体目录时**只读路径与元数据**；实测本机 `~/.claude/settings.json` 可能出现明文 token，因此明确规则——不解析、不落库、不展示任何 `settings*.json` / `auth.json` / `.credentials*` 的内容；诊断包统一脱敏（只保留文件是否存在、大小）。
9. **适配器视为不可信边界**：会话文件、项目文档都可能含"指令性文本"，适配器只做字段提取（cwd/时间/路径），不执行、不渲染其中的命令；审计产出的建议也需人/智能体显式执行。

---

## 15. 并发测试矩阵（M3/M4 验收）

| # | 场景 | 期望 |
|---|---|---|
| 1 | 两会话申请不相交 scope | 都成功 |
| 2 | 两会话申请相交 scope | 后到者 409，给出持有者与到期 |
| 3 | 两会话改不同模块，先后 finish | 都成功合流，dev 历史线性 |
| 4 | 两会话改同一文件（并行模式） | 合并冲突 → 工单，双方分支都在 |
| 5 | finish 时 validate 失败 | 阻断，dev 不变 |
| 6 | finish 时删了 30% 文件 | 守卫阻断，要求确认 |
| 7 | 会话崩溃后重启 | 可恢复或干净放弃，租约释放 |
| 8 | 同一 treeHash 重复 audit | 0 token，报告一致 |
| 9 | 推送时含疑似密钥 | 阻断并定位文件行号 |
| 10 | 磁盘/网络异常 | 降级不丢数据，恢复后续跑 |

---

## 16. 验收标准

- [ ] Codex、DeepSeek Harness、Claude Code 三者都能完成 `begin → checkpoint → validate → finish` 全链路（M3）。
- [ ] 任意顺序执行 3 个会话（A 前端→B 后端→C 测试 与 B→A→C 两种顺序）最终 `dev` 代码等价（允许 commit 序不同），且日志完整（M4）。
- [ ] 并行模式两会话同时开发，冲突可复现、工单可解决（M4）。
- [ ] GitHub 建仓→推送→合流→打 tag 全链路通过（M4）。
- [ ] 破坏性守卫 8 类信号全部可触发、可解释、可放行（M4）。
- [ ] MCP 工具在三个智能体上实际调用成功（含 resources 与 prompts）（M3）。
