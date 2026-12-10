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

### 代码结构

| 模块 | 职责 |
|---|---|
| `src/cli.ts` | `bridge` 命令入口：setup / install-hooks / start / status / logs |
| `src/daemon.ts` | 主进程：收飞书消息与卡片回调、路由到会话、排队与投递、推送输出 |
| `src/feishu/` | 飞书长连接客户端（带重试）、卡片模板、消息命令解析 |
| `src/runner.ts` | 用 `claude --resume -p` 无头续跑会话，解析流式输出 |
| `src/progress.ts` | 飞书驱动的轮次里，把工具调用实时刷新到进度卡片 |
| `src/permission-mcp.ts` | 无头续跑时的权限审批 MCP，把请求转给 daemon 变成审批卡片 |
| `src/hooks/endpoint.ts`、`assets/hook.js` | 127.0.0.1 上的本地 HTTP 服务，接收 Claude Code hooks 上报 |
| `src/watcher.ts`、`src/transcript.ts` | 监听并解析 `~/.claude/projects` 下的转录文件 |
| `src/state.ts` | 会话忙闲判断与投递决策 |
| `src/desktop.ts` | 桌面 App 协调：读置顶和标题，续跑前停掉空闲的桌面进程 |
| `src/db.ts` | SQLite 注册表：会话、消息队列、话题、杂项状态 |
| `src/title.ts` | 给飞书上新开的会话生成短标题 |

`docs/history/` 下是 V1 初版的设计文档和实施计划，已过时，仅作存档。

## 安装与初始化

整个过程大约 20 分钟，按下面的顺序做。飞书开放平台的配置有先后依赖（比如长连接要求本地客户端先连上），顺序打乱会卡住。

### 0. 前置条件

| 项 | 要求 | 检查方式 |
|---|---|---|
| 系统 | macOS（依赖 launchd、fsevents 和桌面 App 的本地文件） | — |
| Node.js | 20 及以上 | `node -v` |
| 编译工具 | `better-sqlite3` 没有预编译包时需要本地编译 | `xcode-select -p`，报错就先执行 `xcode-select --install` |
| Claude Code CLI | 已安装并登录，`claude` 在 PATH 里 | `claude -p "hi"` 能正常回复 |
| 飞书 | 有权限在本企业创建自建应用，或能找管理员审批 | — |

> 每个人都需要**自己建一个飞书应用**，不能和别人共用。同一个应用的长连接事件只会投递给其中一个连接，多人共用会互相抢消息。

### 1. 安装代码

```bash
git clone <仓库地址> code_agent_bridger
cd code_agent_bridger
npm install
npm run build
npm link        # 得到全局命令 bridge
```

检查：执行 `bridge`，能看到用法提示 `用法: bridge <setup|install-hooks|start|status|logs>`。

### 2. 创建飞书应用

在 [飞书开放平台](https://open.feishu.cn/app) 操作：

1. **创建企业自建应用**，名称随意（比如「Claude 桥」）。
2. **添加应用能力 → 机器人**。
3. **权限管理**，开通下面这些权限：

   | 权限 | 用途 |
   |---|---|
   | `im:message`（获取与发送单聊、群组消息） | 发消息、回复话题、更新卡片 |
   | `im:message.p2p_msg:readonly`（读取用户发给机器人的单聊消息） | 接收你发给机器人的消息 |
   | `im:resource`（获取与上传图片或文件资源） | 下载你发来的图片 |
   | `im:message.reactions:write_only`（发送、删除消息表情回复） | 给收到的消息加表情，表示已收到 |

4. **版本管理与发布 → 创建版本**：可用范围至少包含你自己，然后提交发布。企业设置了审核的话，要等管理员通过。
5. 在 **凭证与基础信息** 里记下 **App ID** 和 **App Secret**。

> 这一步先**不要**配置事件订阅。长连接模式要求本地客户端已经连上，第 5 步再配。

### 3. 获取你在这个应用下的 open_id

open_id 是**按应用区分**的：同一个人在不同应用下的 open_id 不一样，不能用别的应用里查到的值。

最简单的办法是用开放平台的 API 调试台：

1. 打开 [API 调试台](https://open.feishu.cn/api-explorer)，左上角选中你刚建的应用。
2. 找到 **通讯录 → 用户 → 通过手机号或邮箱获取用户 ID**（`contact/v3/users/batch_get_id`）。调试台提示缺权限的话，按提示给应用开通 `contact:user.id:readonly`（通过手机号或电子邮箱获取用户 ID），然后重新发布版本。
3. 查询参数 `user_id_type` 设为 `open_id`，请求体里填你的企业邮箱，发送。
4. 返回结果里 `ou_` 开头的字符串就是你的 open_id。

> open_id 填错不会有任何报错：daemon 会静默丢弃不是 owner 发来的消息，表现为"机器人不理人"。

### 4. 写入配置

```bash
bridge setup
```

按提示输入 App ID、App Secret、open_id。配置保存在 `~/.bridge/config.json`（权限 600）。

检查：飞书里收到机器人发的「✅ bridge 配置成功」卡片。没收到的话，一般是第 2 步的版本还没发布或没审核通过，或者 open_id 不对。

### 5. 启动 daemon，配置事件订阅

先在一个终端里前台启动，保持它运行：

```bash
bridge start
```

日志出现 `bridged 已启动` 后，回到飞书开放平台的 **事件与回调**：

1. **事件配置**：订阅方式选 **使用长连接接收事件**，保存（这时平台会检查本地连接，所以 daemon 必须在运行）。然后添加事件 `im.message.receive_v1`（接收消息）。
2. **回调配置**：订阅方式同样选 **长连接**，添加回调 `card.action.trigger`（卡片回传交互）。
3. **再发布一个新版本**。事件和回调的改动要发布后才生效。

检查：在飞书里找到这个机器人，单聊发「菜单」，能收到菜单卡片，点按钮有反应。

### 6. 安装 Claude Code hooks

```bash
bridge install-hooks
```

这一步会把一个上报脚本复制到 `~/.bridge/hook.js`，并在 `~/.claude/settings.json` 的 `SessionStart`、`Stop`、`Notification`、`SessionEnd` 下各追加一条 hook。已有的配置不受影响，重复执行也不会重复添加。建议执行前先备份一下 `settings.json`。

hooks 只对**之后新开的** Claude Code 会话生效（终端和桌面 App 都一样）。已经开着的会话靠转录文件监听兜底，只是收不到"等待授权"这类提醒。

### 7. 设置开机自启（推荐）

前台运行时关掉终端 daemon 就停了。用 launchd 托管后，登录自动启动，崩溃 10 秒内自动拉起。先在第 5 步的终端按 Ctrl+C 停掉前台 daemon，然后在仓库目录执行：

```bash
NODE_BIN=$(type -a node | awk '/ is \//{print $NF; exit}')
CLAUDE_BIN=$(type -a claude | awk '/ is \//{print $NF; exit}')
sed -e "s|REPLACE_WITH_NODE_PATH|$NODE_BIN|" \
    -e "s|REPLACE_WITH_ABS_PATH|$(pwd)|g" \
    -e "s|REPLACE_WITH_CLAUDE_BIN_DIR|$(dirname "$CLAUDE_BIN")|" \
    assets/com.younian.bridge.plist > ~/Library/LaunchAgents/com.younian.bridge.plist
```

> 这里不用 `which`：如果 `claude` 或 `node` 被定义成了 shell 函数或别名，`which` 输出的是函数体而不是路径。生成后可以 `grep string ~/Library/LaunchAgents/com.younian.bridge.plist` 确认路径都对。用 nvm 管理 Node 的话，plist 里写死的是当前版本的路径，以后切换或删除这个 Node 版本，要重新执行这一步。

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.younian.bridge.plist
```

检查：`bridge status` 输出 JSON 状态，而不是"daemon 未运行"。

日常维护：

| 操作 | 命令 |
|---|---|
| 改代码后重启 | `npm run build`，然后 `launchctl kickstart -k gui/$(id -u)/com.younian.bridge` |
| 停用自启 | `launchctl bootout gui/$(id -u)/com.younian.bridge` |
| 看日志 | `bridge logs`（最近 50 行，完整日志在 `~/.bridge/bridge.log`）；进程起不来时看 `/tmp/bridge.err.log` |

### 可选配置

编辑 `~/.bridge/config.json` 后重启 daemon 生效：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `permissionMode` | `auto` | 飞书驱动的轮次用什么权限模式，原样传给 `claude --permission-mode`。可选 `auto`、`manual`、`acceptEdits`、`dontAsk`、`bypassPermissions` |
| `maxConcurrent` | `4` | 同时运行的会话数上限 |
| `queueWhenActive` | `false` | 设为 `true` 时，电脑上正活跃的会话收到的飞书消息先排队，不直接投递 |
| `port` | `8747` | 本地 HTTP 端口（只监听 127.0.0.1），被占用时改这里 |
| `claudeBin` | `claude` | `claude` 不在 PATH 里时，填它的绝对路径 |

### 常见问题

| 现象 | 排查方向 |
|---|---|
| 机器人完全不回复 | open_id 是否属于这个应用（第 3 步）；`bridge status` 看 daemon 是否在运行；事件订阅改完有没有重新发布版本 |
| 保存长连接订阅时报错 | daemon 没在运行，先执行 `bridge start` |
| 菜单卡片能出来，点按钮没反应 | 回调 `card.action.trigger` 没配置，或配置后没重新发布版本 |
| 发图片后 Claude 看不到 | 缺少 `im:resource` 权限 |
| launchd 下 daemon 起不来，或续跑报找不到 claude | 看 `/tmp/bridge.err.log`；多半是 plist 里的 node 或 claude 路径失效（比如 nvm 切换了版本），按第 7 步重新生成 plist |
| `npm install` 编译 better-sqlite3 失败 | 安装 Xcode 命令行工具：`xcode-select --install` |

### 卸载

```bash
launchctl bootout gui/$(id -u)/com.younian.bridge
```

```bash
rm ~/Library/LaunchAgents/com.younian.bridge.plist
```

```bash
npm unlink -g code-agent-bridger
```

然后手动从 `~/.claude/settings.json` 里删掉命令为 `node ~/.bridge/hook.js` 的那几条 hook，最后删除数据目录 `~/.bridge`（里面有配置、数据库、日志和下载的图片）。

## 使用方式

默认安静：电脑上开会话不会往飞书推任何东西。离开电脑时在机器人单聊里：

1. 发 **「菜单」**（或 `/m`），点 **🕘 最近会话** / **📌 置顶会话**（和桌面 App 侧边栏置顶一致）。
2. 点某个会话的 **▶️ 切换**：它成为「当前会话」，卡片上显示它最近一轮对话。
3. 之后直接发消息就是发给当前会话（headless resume）；输出顶部的灰色 `[项目] 标题` 标明来自哪个会话。
4. 回电脑前点 **↩️ 交还电脑**（或发「交还」）：不再把消息发给它，并提示在桌面按 Ctrl+R 刷新界面。

- **🧵 开话题（多会话并行）**：会话列表里点某个会话的「🧵 开话题」，单聊里会出现一张这个会话的卡片作为话题开头。在这个话题里回复就是发给它，不用切换；它的输出、进度、审批卡片和电脑上的进展都回到这个话题里。可以给多个会话各开一个话题同时驱动（同时运行数受 `maxConcurrent` 限制，默认 4）。话题里发「交还」（或「关闭话题」）解除绑定。已开过话题的会话按钮显示「🧵 话题置底」：话题入口被聊天顶上去找不到时点它，会在最底部重新开一个话题，之后的输出发到新话题，旧话题里回复也仍然有效。
- **🆕 新会话**：选项目目录后，单聊最底部会开一个新会话话题，在话题里发的第一条消息就是开场，之后和其他话题一样并行驱动，不影响当前会话。
- **图片**：直接发图片或图文混排，图片会下载到 `~/.bridge/images/`，路径附在消息后面交给 Claude 查看。需要飞书应用开通 `im:resource`（获取与上传图片或文件资源）权限。
- **👁 看进度**：只看不聊。被关注的会话（和当前会话）在电脑上有进展时推送到飞书；其余会话一律不推。
- 权限请求和 AskUserQuestion 会变成审批/选择卡片，点完原地变成终态。不想点卡片上的按钮时可以直接发文字：选择卡片会把这段文字当作你的回答，审批卡片会当作"拒绝并补充说明"。
- 桌面会话续跑前会自动停掉它空闲的常驻进程（保证桌面之后接上完整记忆）；桌面上正在跑时消息排队，跑完自动投递。

### 消息命令

| 命令 | 作用 |
|---|---|
| `菜单` `/m` `/menu` | 打开菜单卡片 |
| `交还` `/back` | 交还当前会话给电脑；在话题里发则关闭该话题 |
| `/status` | 查看当前会话状态、队列、最近活动时间 |
| `/stop` | 终止飞书驱动的当前轮次 |
| `/now` | 强制立即投递排队消息（不会打断桌面上正在跑的轮次） |

## 已知边界

- **正开着的交互会话无法注入消息**（无官方 API）：此时飞书消息会排队，等会话闲置后自动投递。
- **桌面界面不会自动显示飞书的轮次**：记忆已同步（续跑前停掉了桌面空闲进程），界面缓存在桌面按 Ctrl+R 刷新即可看到。
- **hooks 在会话进程启动时加载**：`bridge install-hooks` 之后**新开**的会话（终端和桌面 App 都）正常触发 hooks；安装前已开着的会话不会触发，由转录文件监听兜底（发现会话、推送活动、从转录 cwd 字段还原项目目录），缺失的只是"等待授权提醒"这类 hook 专属事件。（2026-07 实测：macOS 桌面 App 的 hooks 正常触发，早前"不触发"的结论是安装时序造成的误判；Windows 桌面 App 仍有已知 bug #22138。）
- 手动验收清单见 `docs/manual-acceptance.md`。
