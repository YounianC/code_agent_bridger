# code-agent-bridger

把 Claude Code 会话桥接到飞书：在机器人单聊里点菜单选会话、直接发消息驱动它干活，进度与决策实时推回飞书。

## 架构

```
┌─ 飞书云 ─────────────┐        ┌─ 本地 Mac ──────────────────────────────┐
│  机器人单聊           │  长连接 │  bridged (daemon, Node/TS 单进程)        │
│  · 菜单/会话列表卡片  │◄──────►│  ├─ 飞书连接器（收消息/卡片回调，发卡片） │
│  · 决策卡片           │        │  ├─ 会话注册表（当前会话指针, SQLite）    │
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

默认安静：电脑上开会话不会往飞书推任何东西。离开电脑时在机器人单聊里：

1. 发 **「菜单」**（或 `/m`），点 **🕘 最近会话** / **📌 置顶会话**（和桌面 App 侧边栏置顶一致）。
2. 点某个会话的 **▶️ 切换**：它成为「当前会话」，卡片上显示它最近一轮对话。
3. 之后直接发消息就是发给当前会话（headless resume）；输出顶部的灰色 `[项目] 标题` 标明来自哪个会话。
4. 回电脑前点 **↩️ 交还电脑**（或发「交还」）：不再把消息发给它，并提示在桌面执行 `/refresh-session <标题>` 刷新界面。

- **🆕 新会话**：选项目目录，下一条消息就是新会话的开场。
- **👁 看进度**：只看不聊。被关注的会话（和当前会话）在电脑上有进展时推送到飞书；其余会话一律不推。
- 权限请求和 AskUserQuestion 会变成审批/选择卡片，点完原地变成终态。
- 桌面会话续跑前会自动停掉它空闲的常驻进程（保证桌面之后接上完整记忆）；桌面上正在跑时消息排队，跑完自动投递。

### 消息命令

| 命令 | 作用 |
|---|---|
| `菜单` `/m` `/menu` | 打开菜单卡片 |
| `交还` `/back` | 交还当前会话给电脑 |
| `/status` | 查看当前会话状态、队列、最近活动时间 |
| `/stop` | 终止飞书驱动的当前轮次 |
| `/now` | 强制立即投递排队消息（不会打断桌面上正在跑的轮次） |

## launchd 自启（可选）

编辑 `assets/com.younian.bridge.plist`：`REPLACE_WITH_NODE_PATH` 换成 `which node` 的结果，`REPLACE_WITH_ABS_PATH` 换成本仓库绝对路径，`REPLACE_WITH_CLAUDE_BIN_DIR` 换成 `dirname $(which claude)`（launchd 的 PATH 里没有它，续跑会找不到 claude），然后：

```bash
cp assets/com.younian.bridge.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.younian.bridge.plist
```

之后登录即启动、崩溃或被杀 10 秒内自动拉起，不随终端或桌面 App 退出。改代码后 `npm run build`，再 `launchctl kickstart -k gui/$(id -u)/com.younian.bridge` 重启；停用用 `launchctl bootout gui/$(id -u)/com.younian.bridge`。

## 已知边界

- **正开着的交互会话无法注入消息**（无官方 API）：此时飞书消息会排队，等会话闲置后自动投递。
- **桌面界面不会自动显示飞书的轮次**：记忆已同步（续跑前停掉了桌面空闲进程），但界面缓存要靠 `/refresh-session`（归档再恢复）刷新，或重启 App。
- **hooks 在会话进程启动时加载**：`bridge install-hooks` 之后**新开**的会话（终端和桌面 App 都）正常触发 hooks；安装前已开着的会话不会触发，由转录文件监听兜底（发现会话、推送活动、从转录 cwd 字段还原项目目录），缺失的只是"等待授权提醒"这类 hook 专属事件。（2026-07 实测：macOS 桌面 App 的 hooks 正常触发，早前"不触发"的结论是安装时序造成的误判；Windows 桌面 App 仍有已知 bug #22138。）
- 其余待验证项见 spec §10 与 `docs/manual-acceptance.md`。
