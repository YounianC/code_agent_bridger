> **已过时（历史存档）**：本文是 V1 初版方案，其中的自动线程模式、推送档位等设计已移除，现行行为以仓库根目录 README 为准。

# 飞书 × Claude Code 桥接（code_agent_bridger）设计文档

日期：2026-07-26
状态：待用户审阅

## 1. 背景与目标

用 Claude Code 写代码时，agent 时常需要用户决策（权限审批、方案选择、下一步指示）。用户离开电脑后会话就停滞。本项目构建一个本地桥接服务，把 Claude Code 会话接入飞书：

- 会话的上下文、进度、决策请求推送到飞书；
- 在飞书里回答决策、发送任意消息继续驱动 agent；
- 支持多会话，互不干扰。

## 2. 已确认的需求决策

| 决策点 | 结论 |
|---|---|
| 目标 agent | V1 仅 Claude Code。Cursor 因 GUI/CLI 会话不互通暂不做，Runner 接口保持可扩展 |
| 交互深度 | 完整双向对话；新会话从 IDE/终端发起，不支持从飞书新建 |
| 多会话组织 | 机器人单聊 + 每会话一条话题线程（根消息卡片 + thread 回复） |
| 使用范围 | 个人工具，单用户；本地 daemon + 飞书长连接，无公网依赖 |
| 入站机制 | headless resume（`claude --resume <id> -p`），不做 PTY 注入 |
| 桌面 App | 支持。实测确认：桌面 App 与 CLI 共享 `~/.claude/projects/**/*.jsonl` 会话存储；切换会话时 GUI 从转录重新加载。用户人工约定：离开期间用过飞书，回电脑先切换一下会话再继续 |
| 推送粒度 | 可配置三档 quiet / normal / verbose，默认 normal，按会话独立设置 |
| 决策行为 | 飞书驱动运行中：权限请求经 `--permission-prompt-tool` 变成飞书卡片；本地活跃时：飞书只收提醒，不能远程代答（无注入通道，平台边界） |

## 3. 整体架构

```
┌─ 飞书云 ─────────────┐        ┌─ 本地 Mac ──────────────────────────────┐
│  机器人单聊           │  长连接 │  bridged (daemon, Node/TS 单进程)        │
│  · 会话线程 × N      │◄──────►│  ├─ 飞书连接器（收消息/卡片回调，发卡片） │
│  · 决策卡片           │        │  ├─ 会话注册表（session ↔ thread, SQLite）│
└──────────────────────┘        │  ├─ 路由/状态机（忙碌检测、消息队列）      │
                                │  └─ Runner（claude --resume -p 无头续跑） │
                                │       ▲ 本地 HTTP (127.0.0.1)            │
                                │  hooks（settings.json 薄脚本，curl 上报） │
                                │  转录监听（fsevents ~/.claude/projects）  │
                                │  Claude 会话（终端 / 桌面 App，照常使用）  │
                                └─────────────────────────────────────────┘
```

技术栈：TypeScript / Node 单进程；飞书官方 Node SDK（长连接 WSClient）；SQLite（注册表 + 队列）；可选 launchd 开机自启。

## 4. 组件设计

### 4.1 飞书连接器

- 长连接（WebSocket）接收：单聊消息事件、卡片按钮回调（`card.action.trigger`）。无公网回调地址。
- 发送：文本消息、卡片消息、卡片原地更新（根消息状态卡片）。
- 抽象为接口（`FeishuPort`），测试用 fake 实现。
- 只处理 owner（配置中锁定的 open_id）发来的事件，其余忽略。

### 4.2 会话注册表（SQLite）

每个会话一行：`session_id`、项目目录、转录文件路径、飞书线程根消息 ID、状态（local-active / idle / bridge-running / archived）、推送档位、最近活动时间、已知进程 PID（可空）、最后已读转录偏移量。

### 4.3 路由/状态机

会话状态迁移：

```
SessionStart/发现新转录 ──► local-active ◄──┐ 检测到本地新活动
        进程消失或超时闲置 ──► idle ─────────┘
        飞书消息触发续跑   ──► bridge-running ──轮次结束/ /stop──► idle
        7 天无活动         ──► archived（卡片置灰，不再收消息）
```

双事件源：

1. **转录文件监听（兜底，永远有效）**：fsevents 监听 `~/.claude/projects/**/*.jsonl`。新文件 = 新会话（桌面 App hooks 不触发也能发现并建线程）；追加行 = 活动来源（解析 JSON 行获得用户/助手轮次，作为进度推送数据源）；按记录的偏移量增量读取。
2. **hooks（增强，尽力而为）**：`SessionStart`（建线程）、`Stop`（轮次结束推摘要）、`Notification`（等待授权/输入 → 提醒卡片）、`SessionEnd`（状态更新）。hook 脚本一行 curl POST 到 daemon 本地端口，daemon 不在则静默失败，不影响 claude 使用。hook 进程的父 PID 即 claude 进程 PID，记录后用 `kill -0` 探测进程存活。

忙碌判定与临门检查：仅 `idle` 状态投递；spawn 前再检查一次（转录 mtime 最近 5 秒无写入，且记录的 PID 已死或不存在），通过才启动 resume；启动后立即把根卡片状态改为 ⚙️（飞书驱动运行中）。

队列语义：

- 每会话一条 FIFO 队列；忙碌期间累积的多条消息在投递时按时间顺序合并为一个 prompt。
- 每会话最多 1 个 headless 进程；全局并发上限默认 2（可配）。
- `local-active` 时收到消息：排队 + 线程提示；转 idle 后自动投递；回复 `/now` 可强制立即投递（用户明知本地开着，风险自担）。

### 4.4 Runner

```
claude --resume <session-id> -p "<合并后的消息>" \
  --output-format stream-json \
  --permission-prompt-tool mcp__bridge__approve
```

- 流式解析 stream-json，按档位推送到线程。
- 权限请求经 `--permission-prompt-tool` 路由到桥内置 MCP 工具 → 飞书决策卡片 → 按钮回调返回允许/拒绝（可附拒绝理由）。卡片等待超时 30 分钟，超时默认拒绝。
- 轮次硬超时默认 30 分钟，超时 kill 并在线程报错；等待权限卡片审批的时间不计入轮次超时（暂停计时器），避免等审批期间误杀。
- 退出后状态回 idle，更新根卡片。

### 4.5 CLI（`bridge`）

- `bridge setup`：引导配置 app_id/app_secret/owner open_id，发测试消息验证。
- `bridge install-hooks`：向 `~/.claude/settings.json` 写入/更新 hooks（幂等，保留既有配置）。
- `bridge status` / `bridge logs`：运行状态与日志。

## 5. 飞书交互设计

### 5.1 会话线程生命周期

- 新会话 → 单聊里发根消息卡片：项目名（目录名）、首条 prompt 摘要为标题、状态徽标（🟢 本地活跃 / 🌙 闲置可续跑 / ⚙️ 飞书驱动中 / ⚪ 已归档）、当前档位。状态变化原地更新卡片，不刷屏。
- 会话所有内容发在该根消息的回复线程内；在哪条线程回复即路由到哪个会话。

### 5.2 推送内容 × 档位

| 事件 | quiet | normal | verbose |
|---|---|---|---|
| 需要决策（权限/提问） | ✅ | ✅ | ✅ |
| 每轮结束的 agent 文字回复 | 仅最后一轮 | ✅ | ✅ |
| 轮次中阶段进度（编辑文件、跑测试等） | ✗ | ✗ | ✅ |
| 错误/异常终止 | ✅ | ✅ | ✅ |

长回复截断至 2000 字并标注"已截断"；代码块转飞书代码块格式。

### 5.3 决策卡片

内容：请求详情（如 `Bash: rm -rf node_modules`）、上下文摘要；按钮「✅ 允许」「⛔ 拒绝」「✏️ 拒绝并说明」（点击后在线程回复文字作为拒绝理由传回）。幂等处理重复点击。

### 5.4 线程内命令

`/quiet` `/normal` `/verbose`（切档位）、`/status`（状态+最近摘要+队列）、`/stop`（终止飞书驱动的当前轮次）、`/now`（强制立即投递排队消息）。

### 5.5 本地活跃期的决策提醒

`Notification` hook 触发时推提醒："会话正在等待你的输入/授权，请回到电脑处理"。仅提醒，不可代答。

## 6. 配置与安全

- 飞书侧：企业自建应用 + 机器人能力 + 单聊消息收发权限；事件与卡片回调均走长连接。
- `~/.bridge/config.json`（权限 600）：app_id、app_secret、owner open_id、全局并发数、默认档位。
- 只认 owner：非 owner 消息一律忽略。
- 执行边界：headless 轮次沿用项目本来的 permission 配置；越权请求走卡片审批，默认/超时拒绝。飞书端授权能力不宽于本地终端。
- daemon HTTP 仅绑定 127.0.0.1。

## 7. 错误处理

- 长连接断线：SDK 自动重连，重连后对账状态。
- 飞书发送失败：指数退避重试 3 次，最终失败落日志，不阻塞会话。
- resume 进程非零退出/超时：线程报错误摘要 + stderr 尾部，状态回 idle。
- 转录坏行：跳过并记日志。
- daemon 重启恢复：重扫转录目录对账（补建漏掉的线程）、恢复 SQLite 队列、`bridge-running` 中断的会话标回 idle 并在线程留言；按 PID 记录清理孤儿进程。

## 8. 测试策略

- 单测：状态机迁移、队列合并、JSONL 增量解析、档位过滤。
- 集成：`FeishuPort` 用 fake；Runner 对接假 `claude` 脚本（输出预置 stream-json）。
- 手动端到端验收清单：开会话 → 见线程 → 离开 → 飞书续跑 → 权限卡片审批 → 回电脑切会话验证历史完整。

## 9. V1 明确不做

- Cursor 适配（GUI/CLI 会话不互通；Runner 接口预留）
- PTY 注入（resume 模式已覆盖核心场景）
- 多用户/团队（注册表留 owner 字段即可）
- 从飞书新建会话
- 富文本 diff 渲染

## 10. 已知风险与实现期待验证项

| # | 待验证 | 影响 | 兜底 |
|---|---|---|---|
| 1 | macOS 桌面 App 是否触发 settings.json hooks | 只影响提醒类事件的丰富度 | 转录监听兜底，核心功能不受影响 |
| 2 | `claude --resume -p` 默认是否续写同一 session id（不 fork） | 若 fork 则需改用新 id 重绑线程 | `--fork-session` 参数的存在暗示默认不 fork；实现第一天验证 |
| 3 | `/stop` kill 进程后转录一致性（未完成轮次的落盘时机） | 可能残留半截轮次 | 实测确定 kill 时机与清理策略 |
| 4 | headless 模式下 agent 主动提问（AskUserQuestion 类）的行为 | 决策卡片覆盖度 | 权限审批已覆盖主路径；提问类以文本轮次形式兜底 |
| 5 | stream-json 输出的具体 schema 稳定性 | 解析器适配成本 | 版本锁定 + 解析容错 |

## 11. 交付物

`bridged` daemon + `bridge` CLI（setup / install-hooks / status / logs），TypeScript 单包，SQLite 状态存储，launchd 自启可选。
