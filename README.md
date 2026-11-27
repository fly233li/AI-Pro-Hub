# AI-Pro Hub · AI 项目中枢（设计 + M1–M7 实现）

> **把散落在 Codex / DeepSeek Harness / Claude Code 等智能体手里的项目收拢到一个目录，每个项目一份机器可读的 Markdown 护照；每轮开发后自动续写；用增量审计和 Git 护栏保证——任何智能体在任何时刻接手，都不会看不懂、不会改坏、不会重复烧 token。**

当前阶段：**M7 已完成并验收**（打包便携版 + 首次启动向导 + 设置/诊断 + dogfood；NSIS 因工具链下载问题待补），下一步 v1.0 真机 dogfood 与发布收尾。
设计稿 v0.1 已按推荐值拍板（2026-11-27）。

---

## 30 秒看懂

| 问题 | 解法 |
|---|---|
| 项目散在各个智能体目录里 | **扫描器**解析会话记录反查真实项目根（本机已实测 Codex/DSH/Claude 三类），干跑迁移后收拢 |
| 换智能体就"失忆"、乱改架构 | **项目护照** `.aihub/PROJECT.md`：10 个固定章节，≤5k tokens 说清全貌、命令、红线、看板 |
| 每轮开发/QA 后没记录 | **追加式日志**：一会话一文件，永不冲突；智能体忘了写就自动用 diff 生成草稿 |
| 多轮审计烧 token | **增量审计**：三层指纹（无变化→0 调用）+ 变更闭包 + 内容寻址缓存 + finding 生命周期 + **审计即编译**（LLM 发现→确定性规则，永久免费复检），实测目标省 80–90% |
| 多个智能体不分先后开发 | **分支/worktree 隔离 + 路径租约 + 串行合流 + 验证门**，三条不变量保证任意顺序安全 |
| 推 GitHub 麻烦、命名乱 | **一键建仓** `AI-project-<slug>`（中文转拼音）、分支/合并/推送/PR 全托管，推送前密钥扫描 |
| 结构越来越乱 | **结构体检 + 整理方案（只提议）+ 审批后在专用分支执行**，可回滚 |

---

## 现在可以运行（M7 已完成）

| 命令 | 作用 | 本机验证 |
|---|---|---|
| `pnpm desktop` | 启动桌面端（React UI：总览 / 项目 / 审计 / 工单 / 智能体 / 扫描 / 设置） | 11 张 Electron 实拍截图 |
| `pnpm shot` | 无头截图（可 `--page/--action/--js` 指定页面与操作） | M6/M7 截图流程 |
| `pnpm package` | 打包便携版（`release/AI-Pro-Hub-<version>-win-x64(.zip)`） | 打包版 exe 启动验证 |
| `aihub scan` | 扫本机智能体项目（只读、有缓存、隐私边界） | 2.7s，567/67/22 会话文件 → 52 候选 |
| `aihub import` | 干跑导入计划；`--yes` 执行三种模式 + 撤销 | 端到端测试通过 |
| `aihub context --level 1` | 编译上下文包（预算内最小信息集） | L0 1k tokens，确定性 hash |
| `aihub session begin ... --worktree` | 并行会话：独立 worktree + 分支 + 租约 | 双智能体并行开发 + 合流测试 |
| `aihub session finish` | 验证门 + 破坏性守卫 + 日志/护照 + 合流到 dev | 冲突生成工单；dev verify 全绿 |
| `aihub repo init / plan / create --yes` | 准备版本库 / 建仓计划（中文转拼音）/ 建私有仓+推送 | 真实账号只读 + 本地 bare remote 推送 |
| `aihub repo push --yes / sync` | 推送前密钥扫描 + push / fetch + ahead-behind | 密钥/大文件阻断测试 |
| `aihub git status/branches/worktrees/tag/merge` | 分支、worktree、合并、打 tag | 64/64 测试中的对应用例 |
| `aihub audit plan/explain` | 增量审计计划：三层指纹/变更闭包/缓存跳过/token 估算 | 30 轮模拟 0 漏报、省 ≥80% |
| `aihub audit run [--level L0\|L1\|rules]` | L0 全量 / L1 审计包（8k 预算）/ 规则增量复检 | L0 生命周期 + L1 打包用例 |
| `aihub audit rules compile/export` | 发现→规则（TODO/console/密钥…），导出 ESLint/Semgrep/Ruff | 规则命中/导出/停用测试 |
| `aihub audit findings/modules` | 未决发现、生命周期、模块审计状态 | CLI 全链路测试 |
| `aihub ticket list/show` | 合流冲突等工单 | 冲突用例生成工单 |
| `aihub agent install-mcp --for codex\|claude` | 注册 MCP（备份+回读验证；dsh 给手动片段） | 真实配置 dry-run 通过 |
| `aihub-mcp`（`apps/mcp/dist/index.js`） | 19 个 MCP 工具 + 资源 + 提示词 | SDK stdio 全链路测试 |
| `aihub doctor` | 环境自检（13 项） | 13 ok · schema v3 |
| `pnpm test` | 自动化测试 | **64/64 通过** |

> ⚠️ 本机系统 Node 为 16（过旧），项目要求 **Node ≥ 23.4**（依赖内置 `node:sqlite`）。运行命令与踩坑记录见 [09](docs/09-M2实现笔记.md) / [10](docs/10-M3实现笔记.md) / [11](docs/11-M4实现笔记.md) / [12](docs/12-M5实现笔记.md) / [13](docs/13-M6实现笔记.md) / [14](docs/14-M7实现笔记.md)；Electron 首次安装需要镜像（`.npmrc` 已配置）。

**M7 现在能做什么**

- **便携版打包**：`pnpm package` 生成 `release/AI-Pro-Hub-0.7.0-win-x64` 与 zip，双击 `AI-Pro Hub.exe` 即可运行（NSIS 安装包因本机下载工具链不稳定未生成，已如实标注）；
- **首次启动向导**：初始化中枢 → 扫描本机项目 → 注册 MCP（先预览后写入）→ 完成；
- **设置与诊断**：自动更新/开机自启默认关闭、日志级别、重新显示向导、一键导出诊断包（不含会话内容）；
- **Dogfood 全流程**：初始化/护照 → 会话 → 验证 → 日志/护照 → 增量审计 → 规则 → 建仓计划 → verify 全绿（[M7 dogfood 报告](docs/assets/M7-dogfood-report.md)）；
- 前六个阶段能力保持：扫描/导入/护照、会话/租约/MCP、并行 worktree/合流/守卫/GitHub、增量审计/规则、React 桌面端。

### 桌面端实拍

![首次启动向导](docs/assets/desktop-m7-wizard.png)
![设置与诊断](docs/assets/desktop-m7-settings.png)
![打包版运行](docs/assets/desktop-m7-packaged.png)

更多截图：[总览](docs/assets/desktop-m6-overview.png)、[项目详情](docs/assets/desktop-m6-project-detail.png)、[增量审计](docs/assets/desktop-m6-audit.png)、[智能体与 MCP](docs/assets/desktop-m6-agents.png)。

---

## 文档怎么读（建议顺序）

| # | 文档 | 内容 | 读多久 | 你需要关注 |
|---|---|---|---|---|
| 0 | [00 待拍板决策清单](docs/00-待拍板决策清单.md) | 18 项决策 + 推荐值 + 三个待回答问题 | 3 min | **先看这个，拍板** |
| 1 | [01 总体设计与开发大纲](docs/01-总体设计与开发大纲.md) | 定位/架构/概念/流程/数据模型/技术栈/安全/风险 | 15 min | 架构是否认可 |
| 2 | [02 项目护照规范](docs/02-项目护照规范.md) | PROJECT.md / state.json / log / BOARD 的完整契约 + 示例 | 12 min | 信息够不够 AI 用 |
| 3 | [03 增量审计与 Token 优化算法](docs/03-增量审计与Token优化算法.md) | 指纹/闭包/缓存/生命周期/预算/规则编译/算例 | 15 min | **省 token 是否可信** |
| 4 | [04 多智能体协同与 Git 工作流](docs/04-多智能体协同与Git工作流.md) | 会话状态机/租约/分支/合流/MCP 25 工具/适配矩阵 | 12 min | 多智能体是否真的不打架 |
| 5 | [05 UI 设计规范](docs/05-UI设计规范.md) | 设计 tokens/布局/7 个页面/组件/快捷键/验收 | 10 min | **视觉是否满意** |
| 6 | [06 开发大纲与里程碑](docs/06-开发大纲与里程碑.md) | WBS/估算/排期/测试/发布/风险 | 8 min | 排期是否接受 |
| 7 | [07 端到端走查示例](docs/07-端到端走查示例.md) | 三个智能体接力开发 5 轮的真实流程与账单 | 8 min | **是否解决你的真实场景** |
| 8 | [08 M1 实现笔记](docs/08-M1实现笔记.md) | M1 交付物、运行方式、踩坑、验收证据 | 6 min | 是否继续 M2 |
| 9 | [09 M2 实现笔记](docs/09-M2实现笔记.md) | 扫描/护照/导入实现细节、事故复盘、验收证据 | 10 min | M2 是否达到预期 |
| 10 | [10 M3 实现笔记](docs/10-M3实现笔记.md) | 会话/租约/上下文编译器/MCP 实现细节与验收 | 10 min | M3 是否达到预期 |
| 11 | [11 M4 实现笔记](docs/11-M4实现笔记.md) | worktree 并行/合流/守卫/GitHub 实现细节与验收 | 10 min | M4 是否达到预期 |
| 12 | [12 M5 实现笔记](docs/12-M5实现笔记.md) | 增量审计/指纹/生命周期/规则编译/L1 包实现与验收 | 10 min | M5 是否达到预期 |
| 13 | [13 M6 实现笔记](docs/13-M6实现笔记.md) | React 桌面端/页面/IPC/截图实现与验收 | 10 min | M6 是否达到预期 |
| 14 | [14 M7 实现笔记](docs/14-M7实现笔记.md) | 打包/向导/设置/dogfood 实现与验收 | 10 min | M7 是否达到预期 |
| 15 | [15 用户手册](docs/15-用户手册.md) | 安装启动、界面、工作流、CLI 速查、FAQ | 12 min | **上手使用** |
| — | [静态 UI 原型](mockup/index.html) | 5 个页面，双击即看（`?s=overview\|projects\|detail\|audit\|scan`）；静态视觉稿，交互待产品化 | 2 min | 扁平简约是否达标 |
| — | [调研资料](docs/research/) | [本机实测证据](docs/research/00-本机实测证据.md) · [智能体适配调研](docs/research/01-智能体适配调研.md) · [省 token 算法调研](docs/research/02-省token审计算法调研.md) | 选读 | 技术可行性 |

---

## 目录

```
AI-pro/
├─ README.md                 你在这里
├─ package.json / pnpm-workspace.yaml / tsconfig*.json
├─ packages/
│  ├─ shared/                类型、zod schema（扫描/导入/护照/会话契约）、常量、格式化
│  └─ core/                  配置、SQLite、自检、扫描、护照、审计（L0/增量/规则/生命周期）、导入、会话/租约、上下文编译、Git/合流/守卫、GitHub
├─ apps/
│  ├─ cli/                   aihub：doctor / init / scan / import / passport / context / session / log / agent / git / repo / github / ticket / audit
│  ├─ mcp/                   aihub-mcp：19 工具 + 资源 + 提示词（stdio）
│  ├─ desktop/               Electron 主进程 + 沙箱 preload + React UI（Vite，7 个页面）
│  │  ├─ src/                主进程与 preload（IPC 白名单）
│  │  └─ ui/                 React 渲染层（总览/项目/审计/工单/智能体/扫描/设置）
├─ docs/
│  ├─ 00–15 设计/实现/用户文档
│  ├─ assets/                UI 原型截图、桌面端实拍（M1–M7）、M7 dogfood 报告
│  └─ research/              本机实测证据、智能体/算法调研、探针脚本
├─ mockup/index.html         静态视觉原型（无依赖）
├─ release/                  打包产物（gitignore；pnpm package 生成）
└─ scripts/                  构建清理等
```

> M1–M7 已完成：`apps/` 与 `packages/` 是真实可运行代码（扫描、护照、导入、撤销、会话、MCP、并行 worktree、合流、GitHub、增量审计/规则、React 桌面端 UI、便携版打包），不再是占位目录。

---

## 已经验证过的关键事实（不是纸上谈兵）

在本机（Windows 11）实测：

| 智能体 | 实测证据 | 结论 |
|---|---|---|
| Codex | `~/.codex/sessions/**/rollout-*.jsonl.zst`，567 个会话文件（2.9GB），流式解压前缀含 `cwd` | M2 已接入（增量缓存） |
| DeepSeek Harness | `~/.dsh/sessions/--编码--/session-*/session.v4.jsonl.zstd`，首行 JSON 含 `cwd` | 67 个文件、11 个工作区，已接入 |
| Claude Code | `~/.claude/projects/<编码路径>/<uuid>.jsonl`，记录含 `cwd` | 22 个文件，已接入 |
| 扫描实绩 | 656 条会话证据 → 13 个会话项目 + 39 个目录发现项目；缓存复扫 2.7s | M2 已验证 |
| 本机工具链 | git 2.54 ✓ · gh 2.96 ✓ · Edge ✓ · Node 16（过旧，用随附 Node 24）· **无 Rust** | 确认选 Electron 而非 Tauri |

探针脚本：[docs/research/probe-sessions.mjs](docs/research/probe-sessions.mjs)（只提取路径与字段名，不碰对话内容）。

---

## 进度与拍板记录

| 阶段 | 状态 |
|---|---|
| M0 设计评审 | ✅ 已拍板（2026-11-27，按推荐执行） |
| M1 骨架与数据层 | ✅ 已完成并验收（见 [08 文档](docs/08-M1实现笔记.md)） |
| M2 扫描 / 导入 / 护照 | ✅ 已完成并验收（见 [09 文档](docs/09-M2实现笔记.md)） |
| M3 会话 / CLI / MCP | ✅ 已完成并验收（见 [10 文档](docs/10-M3实现笔记.md)） |
| M4 Git / 合流 / GitHub | ✅ 已完成并验收（见 [11 文档](docs/11-M4实现笔记.md)；真实建仓/推送待你 `repo create --yes`） |
| M5 增量审计引擎 | ✅ 已完成并验收（见 [12 文档](docs/12-M5实现笔记.md)） |
| M6 桌面端 UI | ✅ 已完成并验收（见 [13 文档](docs/13-M6实现笔记.md)） |
| M7 打包 / 向导 / dogfood | ✅ 已完成并验收（便携版；NSIS 待补，见 [14 文档](docs/14-M7实现笔记.md)） |
| v1.0 真机 dogfood / 发布收尾 | ⏳ 下一步 |

拍板结论：D1–D18 全部按推荐值执行；中枢根目录 `D:\AI-Pro-Hub`。
M2 验收未改动任何真实项目：演示导入使用临时项目并已撤销；当前中枢 `projects=0`。

---

## 常见疑问

**Q：会不会把我现有项目弄坏？**
A：默认"原地登记"（不动文件）；移入需逐次确认且强制备份 + 可撤销。所有开发都在分支/worktree 里；主干受保护；合流前必须过 lint/test/build；删除进回收站；受保护路径禁止自动改。

**Q：省 token 是不是吹的？**
A：口径写死在 03 文档：基线 = 被跳过模块的全量上下文 + 未复检 findings 的判定成本；实际 = 上下文包 + LLM 审计 IO。目标 ≥80%，并在 M5 用 30 轮模拟实测；UI 只显示实测值。

**Q：没有 API Key 能用吗？**
A：能。L0 确定性审计完全本地免费；L1 可以交给你的智能体执行（生成工单包），结果回填，软件不阻塞。

**Q：多个智能体同时改一个项目怎么办？**
A：两种模式：默认"独占式"（路径租约，一个接一个）；进阶"并行式"（每会话独立 git worktree，串行合流）。冲突不自动强解，生成工单并保留双方分支。

**Q：中文项目名能进 GitHub 吗？**
A：GitHub 只允许 ASCII。规则：`AI-project-<拼音/英文 slug>`，中文显示名保留在护照与 UI；冲突自动 `-2`，无法转写用 `-proj-<hash>`。

**Q：数据会外传吗？**
A：不会。扫描/审计/日志全在本地；只有你主动推送时才访问 GitHub。密钥用 Windows DPAPI 加密，日志脱敏，诊断包去敏。

**Q：为什么不做网页版？**
A：需要直接操作本地文件系统、git、多个智能体目录，桌面形态最合适；v1.1 可加只读 Web 视图。

---

## 状态

- [x] 需求梳理与产品定位
- [x] 总体架构 / 护照规范 / 省 token 算法 / 协同与 Git / UI 规范 / 开发大纲
- [x] 本机智能体会话格式实测
- [x] 静态 UI 原型
- [x] **M0 拍板**（按推荐执行）
- [x] **M1 骨架与数据层**（monorepo / SQLite schema / aihub doctor / Electron 壳 / 18 测试）
- [x] **M2 扫描/导入/护照**（三适配器 + 目录发现 / 护照渲染与 verify / L0 基线 / 三种导入模式 + 撤销 / UI / 30 测试）
- [x] **M3 会话/CLI/MCP**（会话状态机 + 租约 + git trailers / 上下文编译器 / 受管指令块 / `aihub-mcp` 16 工具 / 39 测试）
- [x] **M4 Git/合流/GitHub**（worktree 并行 + 串行合流 + 破坏性守卫 + 冲突工单 + 拼音建仓 + 推送扫描 / 19 MCP 工具 / 49 测试）
- [x] **M5 增量审计**（schema v3 + 三层指纹/闭包 + finding 生命周期 + 规则编译/导出 + L1 包 + audit CLI / 60 测试）
- [x] **M6 桌面端 UI**（React + Vite / 7 页面 + 项目 7 Tab / 19 UI IPC / 审计可视化 / 截图验收 / 62 测试）
- [x] **M7 打包与 dogfood**（便携版 zip + 首次向导 + 设置/诊断 + 打包版截图 + dogfood 全流程 / 64 测试）
- [ ] v1.0 真机 dogfood 与发布收尾 ← 下一步
