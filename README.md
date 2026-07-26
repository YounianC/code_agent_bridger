# code-agent-bridger

把 Claude Code 会话桥接到飞书：进度与决策实时推送到飞书会话线程，人离开电脑后可在飞书里继续驱动 agent 干活。

## 架构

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

设计文档：`docs/superpowers/specs/2026-07-26-feishu-claude-bridge-design.md`

## 安装

```bash
npm i && npm run build && npm link   # 得到全局 bridge 命令
```

## 飞书应用创建（一次性）

1. [飞书开放平台](https://open.feishu.cn) → 创建**企业自建应用**。
2. 添加**机器人**能力。
3. 权限管理：开通 `im:message`（获取与发送单聊、群组消息）相关权限。
4. 事件与回调：订阅方式选择**使用长连接接收事件**，订阅 `im.message.receive_v1`（接收消息）；回调方式同样选择长连接，用于接收 `card.action.trigger`（卡片按钮回调）。
5. 发布一个应用版本并确保对你可用。
6. 拿到 App ID / App Secret；你的 open_id 可在飞书管理后台或通过通讯录接口查询。

## 三步走

```bash
bridge setup           # 输入 App ID / Secret / 你的 open_id，收到测试消息即成功
bridge install-hooks   # 把上报 hooks 幂等写入 ~/.claude/settings.json
bridge start           # 前台运行 daemon（可配 launchd 自启，见下）
```

其他命令：`bridge status`（daemon 状态）、`bridge logs`（最近 50 行日志）。

## 使用方式

- 在终端或 Claude Code 桌面 App 里照常开会话，飞书机器人单聊里会出现该会话的根消息卡片。
- 会话的进度、决策、结果都在这条根消息的**回复线程**里；在哪条线程回复，消息就发给哪个会话。
- 人离开电脑后，在线程里发消息即可驱动会话继续（headless resume）；权限请求会变成审批卡片。

### 线程内命令

| 命令 | 作用 |
|---|---|
| `/quiet` `/normal` `/verbose` | 切换该会话的推送档位（默认 normal） |
| `/status` | 查看状态、队列、最近活动时间 |
| `/stop` | 终止飞书驱动的当前轮次 |
| `/now` | 强制立即投递排队消息（明知本地开着，风险自担） |

### 状态徽标

🟢 本地活跃 · 🌙 闲置可续跑 · ⚙️ 飞书驱动中 · ⚪ 已归档（7 天无活动）

## launchd 自启（可选）

编辑 `assets/com.younian.bridge.plist`：`REPLACE_WITH_NODE_PATH` 换成 `which node` 的结果，`REPLACE_WITH_ABS_PATH` 换成本仓库绝对路径，然后：

```bash
cp assets/com.younian.bridge.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.younian.bridge.plist
```

## 已知边界

- **正开着的交互会话无法注入消息**（无官方 API）：此时飞书消息会排队，等会话闲置后自动投递。
- **回电脑先切一下会话**：飞书驱动的轮次写入同一转录文件，桌面 App 切换会话时会重新加载看到完整历史；不切换直接说话可能基于旧历史分叉（人工约定，见 spec §2）。
- **hooks 在会话进程启动时加载**：`bridge install-hooks` 之后**新开**的会话（终端和桌面 App 都）正常触发 hooks；安装前已开着的会话不会触发，由转录文件监听兜底（发现会话、推送活动、从转录 cwd 字段还原项目目录），缺失的只是"等待授权提醒"这类 hook 专属事件。（2026-07 实测：macOS 桌面 App 的 hooks 正常触发，早前"不触发"的结论是安装时序造成的误判；Windows 桌面 App 仍有已知 bug #22138。）
- 其余待验证项见 spec §10 与 `docs/manual-acceptance.md`。
