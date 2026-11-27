# M7 Dogfood Report（端到端演练）

生成时间：2026-11-28 00:10:03

> 导入步骤用 core 的 in-place 护照初始化等效执行（artifacts 目录不在扫描器候选内）；其余全部 CLI。真实 GitHub 推送保留用户确认。

## session begin
```
{
  "session": {
    "schema": 1,
    "id": "20261128-0010-codex-9abe",
    "agent": "codex",
    "model": null,
    "intent": "M7 dogfood：订单总价与幂等",
    "scopes": [
      "src/**"
    ],
    "branch": "aihub/codex/20261128-0010",
    "status": "working",
    "startedAt": "2026-11-27T16:10:03.507Z",
    "lastHeartbeatAt": "2026-11-27T16:10:03.507Z",
    "checkpointCount": 0,
    "checkpoints": [],
    "validations": [],
    "leaseIds": [
      "lease_40f035e9cb8448cb9864"
    ],
    "mode": "shared",
    "worktree": null,
    "baseCommit": "e94e228ec2bea8636130a3bcdc6053fac7b148c7",
    "mergeTarget": null,
    "allowDestructive": false
  },
  "context": {
    "markdown": "# AIHUB 上下文包 · Dogfood App\n\n> level=1 · budget=2600 · rev=1 · task=\"M7 dogfood：订单总价与幂等\"\n> 这是 aihub 编译出的最小上下文。需要更多细节时再按需读文件，不要整仓扫描。\n## 身份与坐标\n\n- 项目：Dogfood App（slug=dogfood-app）\n- 路径：D:\\AI-pro\\artifacts\\m7-dogfood\\dogfood-app\n- 护照 rev：1 · 分支：main · HEAD：e94e228e\n- 仓库：尚未绑定 GitHub（M4）\n- 最近审计：L0-80715dd8d134 · 未决 P0×0 P1×0 P2×2\n\n## 验证命令（结束前必须跑）\n\n- install: `npm install`\n- test: `npm run test`\n- lint: `npm run lint`\n\n## 红线\n\n- 手改生成物：PROJECT.md / state.json / log/INDEX.md / audit/baseline.json\n- 改写既有日志（日志只追加，一会话一文件）\n- 提交 .env、密钥、凭据、构建产物、node_modules\n- 改动 .aihub/ 以外的项目文件前，先用 aihub session begin 拿租约\n\n## 交接看板\n\n# 交接看板 · Dogfood App\n\n> 可写文档（≤80 行）。合流时自动清理过期认领。\n\n## 当前认领\n| 作用域 | 智能体 | 会话 | 到期 |\n|---|---|---|---|\n| — | 无 | — | — |\n\n## 下一步（按优先级）\n- [ ] 待补充：下一轮要做什么\n\n## 阻塞\n- 无\n\n## 待确认（需人拍板）\n- 无\n\n## 最近交接\n- 2026-11-27 首次导入：已建立护照与 L0 基线，待第一个开发会话。\n\n## 当前未提交变更\n\n- src/order.ts\n- .aihub/\n\n## 任务相关目录\n\n- `src/`（相关度 2）\n\n## L0 未决发现\n\n- [P2] `structure/gitignore-missing` Git 仓库没有 .gitignore，容易误提交产物与密钥\n- [P2] `structure/tests-missing` 未检测到测试文件；后续改动缺少回归保障\n- [P3] `structure/agent-instructions-missing` 建议新增 AGENTS.md（M3 可由 aihub 自动注入受管块）\n- [P3] `structure/license-missing` 未检测到许可证文件，发布前需确认\n- [P3] `structure/lockfile-missing` 有 package.json 但没有锁文件，依赖版本不可复现（package.json）\n\n## 最近会话\n\n- #1 2026-11-27 16:09 · aihub · dev · 首次导入：建立护照与 L0 基线（done）\n\n## 模块地图（目录级）\n\n- `src/` · 源码\n\n## 项目约定（节选）\n\n> 可写文档：代码规范、目录约定、依赖策略。一句一条。\n\n\n- 待补充。\n\n\n- 待补充。\n\n\n- 待补充。\n\n\n- 新增逻辑必须有测试；提交前运行第 3 节的验证命令。\n\n\n- 提交密钥/凭据/构建产物；手改 `.aihub/` 生成物。\n\n---\n\n> 已省略：无。按需用 aihub context --level 2 获取更多。\n",
    "tokens": 1013,
    "budget": 2600,
```

## session checkpoint
```
{
  "sessionId": "20261128-0010-codex-9abe",
  "commit": "50d43f878cc74d72b60132c1670c206930e49bad",
  "nothing": false,
  "checkpointCount": 1
}
```

## session validate
```
{
  "sessionId": "20261128-0010-codex-9abe",
  "ok": true,
  "records": [
    {
      "at": "2026-11-27T16:10:05.041Z",
      "command": "npm run test",
      "ok": true,
      "exitCode": 0,
      "durationMs": 498,
      "outputTail": "> test\n> node --version\n\nv16.13.1"
    },
    {
      "at": "2026-11-27T16:10:05.041Z",
      "command": "npm run lint",
      "ok": true,
      "exitCode": 0,
      "durationMs": 518,
      "outputTail": "> lint\n> node -v\n\nv16.13.1"
    }
  ],
  "skipped": [
    "build",
    "typecheck"
  ]
}
```

## session finish
```
{
  "ok": true,
  "sessionId": "20261128-0010-codex-9abe",
  "status": "done",
  "commit": "ccaffaedda9b91b072ca44b387fd28ec60d707a2",
  "logFile": "D:\\AI-pro\\artifacts\\m7-dogfood\\dogfood-app\\.aihub\\log\\0002-20261128-0010-codex-dev.md",
  "passportRev": 2,
  "baseline": {
    "schema": 1,
    "runId": "L0-3ef54da66333",
    "generatedAt": "2026-11-27T16:10:06.550Z",
    "slug": "dogfood-app",
    "path": "D:\\AI-pro\\artifacts\\m7-dogfood\\dogfood-app",
    "tree": "50d43f878cc74d72b60132c1670c206930e49bad",
    "findings": [
      {
        "id": "F-791e5fb5b9",
        "ruleId": "structure/gitignore-missing",
        "severity": "P2",
        "title": "缺少 .gitignore",
        "file": null,
        "message": "Git 仓库没有 .gitignore，容易误提交产物与密钥",
        "evidence": null
      },
      {
        "id": "F-00b4904032",
        "ruleId": "structure/tests-missing",
        "severity": "P2",
        "title": "缺少测试",
        "file": null,
```

## audit plan
```
{
  "schema": 1,
  "generatedAt": "2026-11-27T16:10:08.164Z",
  "projectDir": "D:\\AI-pro\\artifacts\\m7-dogfood\\dogfood-app",
  "rootHash": "f5979e171ebd2ce5625ca0c948a39415b18a458c30ded01b5bfa71efc99ee975",
  "previousRootHash": null,
  "fileCount": 3,
  "changedFiles": [],
  "addedFiles": [
    "package.json",
    "README.md",
    "src/order.ts"
  ],
  "deletedFiles": [],
  "decisions": [
    {
      "module": "(root)",
      "reason": "new",
      "estimatedTokens": 40,
      "changedFiles": []
    },
    {
      "module": "src",
      "reason": "new",
      "estimatedTokens": 40,
      "changedFiles": []
    }
  ],
  "auditedModules": [
    "(root)",
```

## audit run L0
```
{
  "ok": true,
  "level": "L0",
  "runId": "run_f948d880dc44312de2",
  "findings": {
    "P0": 0,
    "P1": 0,
    "P2": 2,
    "P3": 3,
    "total": 5
  },
  "lifecycle": {
    "total": 5,
    "newCount": 0,
    "resumedCount": 0,
    "resolvedCount": 0,
    "reopenedCount": 0,
    "unchangedCount": 5,
    "findings": [
      {
        "id": "F-e0afa9eab4de60",
        "fingerprint": "89fffe7d66d10b8fca935417",
        "status": "open",
        "isNew": false,
        "isRegression": false,
        "occurrences": 3
      },
      {
        "id": "F-84cb3295068f6d",
        "fingerprint": "00b49040322cf9bbe0b6ebf7",
```

## audit findings
```
[
  {
    "id": "F-e0afa9eab4de60",
    "rule_id": "structure/gitignore-missing",
    "severity": "P2",
    "file": null,
    "line": null,
    "status": "open",
    "message": "Git 仓库没有 .gitignore，容易误提交产物与密钥",
    "occurrences": 3,
    "reopened_count": 0,
    "first_seen_at": "2026-11-27T16:09:56.053Z",
    "last_seen_at": "2026-11-27T16:10:08.685Z"
  },
  {
    "id": "F-84cb3295068f6d",
    "rule_id": "structure/tests-missing",
    "severity": "P2",
    "file": null,
    "line": null,
    "status": "open",
    "message": "未检测到测试文件；后续改动缺少回归保障",
    "occurrences": 3,
    "reopened_count": 0,
    "first_seen_at": "2026-11-27T16:09:56.053Z",
    "last_seen_at": "2026-11-27T16:10:08.685Z"
  },
  {
    "id": "F-33ced9624c4c80",
    "rule_id": "structure/agent-instructions-missing",
```

## audit rules compile
```
{
  "ok": true,
  "rule": {
    "schema": 1,
    "id": "R-fe88bab9d1",
    "name": "todo-comment",
    "ruleId": "todo-comment",
    "severity": "P2",
    "message": "TODO 注释",
    "fileGlob": "**/*.ts",
    "pattern": "\\\\bTODO\\\\b",
    "flags": "gm",
    "language": "any",
    "sourceFingerprint": null,
    "createdAt": "2026-11-27T16:10:09.753Z",
    "hits": 0,
    "enabled": true,
    "validated": false
  },
  "bodyPath": ".aihub/rules/R-fe88bab9d1.json"
}
```

## audit run rules
```
{
  "ok": true,
  "level": "rules",
  "rules": 1,
  "checkedFiles": 0,
  "findings": [],
  "lifecycle": {
    "total": 0,
    "newCount": 0,
    "resumedCount": 0,
    "resolvedCount": 5,
    "reopenedCount": 0,
    "unchangedCount": 0,
    "findings": []
  }
}
```

## repo plan
```
{
  "projectDir": "D:\\AI-pro\\artifacts\\m7-dogfood\\dogfood-app",
  "displayName": "Dogfood App",
  "slug": "dogfood-app",
  "owner": "fly233li",
  "repoName": "AI-project-dogfood-app",
  "remoteUrl": "https://github.com/fly233li/AI-project-dogfood-app.git",
  "private": true,
  "description": "AI 项目：Dogfood App（由 AI-Pro Hub 管理，含机器可读护照）",
  "topics": [
    "ai-project",
    "aihub",
    "ai-managed"
  ],
  "action": "create",
  "existingRemote": null,
  "notes": []
}
```

## passport verify
```
{
  "slug": "dogfood-app",
  "path": "D:\\AI-pro\\artifacts\\m7-dogfood\\dogfood-app",
  "ok": true,
  "rev": 2,
  "checks": [
    {
      "id": "state",
      "title": "state.json",
      "status": "ok",
      "detail": "rev=2 · log.seq=2 · audit=L0-3ef54da66333"
    },
    {
      "id": "passport",
      "title": "PROJECT.md",
      "status": "ok",
      "detail": "meta schema=1 · rev=2 · generator=aihub/0.7.0-m2"
    },
    {
      "id": "meta-identity",
      "title": "元数据一致性",
      "status": "ok",
      "detail": "meta.slug=dogfood-app · 期望=dogfood-app"
    },
    {
      "id": "body-sha",
      "title": "正文哈希",
      "status": "ok",
      "detail": "sha256 匹配（5fe65e0583cf…）"
    },
```

## 产物
- 项目：`artifacts/m7-dogfood/dogfood-app`
- 中枢：`artifacts/m7-dogfood/hub`
- 真实 GitHub 建仓/推送未执行（保留用户确认）。
