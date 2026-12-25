# code-agent-bridger

把 Claude Code 会话桥接到飞书和手机网页：在机器人单聊里点菜单选会话、直接发消息驱动它干活，进度与决策实时推回飞书；也可以在手机浏览器里打开一个完整的客户端，看会话列表、聊天、审批。

## 架构

```
┌─ 飞书云 ─────────────┐        ┌─ 本地 Mac ──────────────────────────────┐
│  机器人单聊           │  长连接 │  bridged (daemon, Node/TS 单进程)        │
│  · 菜单/会话列表卡片  │◄──────►│  ├─ 飞书连接器（收消息/卡片回调，发卡片） │
│  · 决策卡片           │        │  ├─ 会话注册表（当前会话指针, SQLite）    │
└──────────────────────┘        │  ├─ 路由/状态机（忙碌检测、消息队列）      │
                                │  ├─ 手机网页（127.0.0.1:8748，走隧道）    │
                                │  └─ Runner（claude --resume -p 无头续跑） │
                                │       ▲ 本地 HTTP (127.0.0.1)            │
                                │  hooks（settings.json 薄脚本，curl 上报） │
                                │  转录监听（fsevents ~/.claude/projects）  │
                                │  Claude 会话（终端 / 桌面 App，照常使用）  │
                                └─────────────────────────────────────────┘
```

手机网页是 daemon 里的另一个本地服务，只监听 `127.0.0.1:8748`，通过你自己建的隧道对外，见[手机网页](#手机网页)。

### 代码结构

| 模块 | 职责 |
|---|---|
| `src/cli.ts` | `bridge` 命令入口：setup / install-hooks / start / status / logs / web-link |
| `src/daemon.ts` | 主进程：收飞书消息与卡片回调、路由到会话、排队与投递、推送输出 |
| `src/feishu/` | 飞书长连接客户端（带重试）、卡片模板、消息命令解析 |
| `src/runner.ts` | 用 `claude --resume -p` 无头续跑会话，解析流式输出 |
| `src/progress.ts` | 飞书驱动的轮次里，把工具调用实时刷新到进度卡片 |
| `src/permission-mcp.ts` | 无头续跑时的权限审批 MCP，把请求转给 daemon 变成审批卡片 |
| `src/hooks/endpoint.ts`、`assets/hook.js` | 127.0.0.1 上的本地 HTTP 服务，接收 Claude Code hooks 上报 |
| `src/watcher.ts`、`src/transcript.ts` | 监听并解析 `~/.claude/projects` 下的转录文件 |
| `src/state.ts` | 会话忙闲判断与投递决策 |
| `src/desktop.ts` | 桌面 App 协调：读置顶（以会话的星标为准）、归档和标题，续跑前停掉空闲的桌面进程 |
| `src/db.ts` | SQLite 注册表：会话、消息队列、话题、杂项状态 |
| `src/title.ts` | 给飞书上新开的会话生成短标题 |
| `src/catalog.ts` | 会话目录：扫描转录，给出标题、项目、最后对话时间和预览；飞书列表和手机网页共用 |
| `src/history.ts` | 把转录解析成聊天条目，按游标翻页，供手机网页显示 |
| `src/web/` | 手机网页服务：一次性令牌登录与设备登录态（`auth.ts`）、静态文件 + 接口 + 事件流（`server.ts`）、daemon 对网页暴露的能力的接口定义（`backend.ts`） |
| `web/` | 手机网页前端：原生 JS 模块，不打包 |
| `assets/` | hook 上报脚本，以及 daemon 和隧道的 launchd 模板 |

`docs/history/` 下是 V1 初版的设计文档和实施计划，已过时，仅作存档。

## 安装与初始化

整个过程大约 20 分钟，按下面的顺序做。飞书开放平台的配置有先后依赖（比如长连接要求本地客户端先连上），顺序打乱会卡住。

> **让 AI 帮你装**：把下面这段贴给你的 Claude Code（或其他编码 AI）即可。飞书后台的操作和 App Secret 仍然需要你自己动手。
>
> ```text
> 请按 https://github.com/YounianC/code_agent_bridger 的 README「安装与初始化」帮我安装这个工具，严格按步骤顺序执行。
> 1. 先检查前置条件；克隆到 ~/Code/code_agent_bridger（已存在先问我），执行 npm install、npm run build、npm link。
> 2. 飞书后台你操作不了：到第 2 步时，把 2.1 到 2.6 的全部操作（含权限 JSON、事件、回调、发布、配对）一次性整理成一份清单给我，不要拆成多轮，也不要让我中途额外发版。
> 3. App Secret 是密钥：bridge setup 由我自己在终端里运行，你不要读取或打印它，也不要读 ~/.bridge/config.json。
> 4. 运行 bridge install-hooks 前先备份 ~/.claude/settings.json。
> 5. 配置 launchd 时用 README 里生成 plist 的命令，生成后给我看路径，确认后再 bootstrap。
> 6. 最后验证：bridge status 里 paired 为 true，我在飞书发「菜单」能收到卡片；有问题按「常见问题」排查。
> 7. 手机网页是可选的，上面都通了再问我要不要配；要配就按「手机网页 → 开通」里的提示词另起一轮。
> ```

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

检查：执行 `bridge`，能看到用法提示 `用法: bridge <setup|install-hooks|start|status|logs|web-link>`。

### 2. 飞书后台：一次配完，只发一次版

飞书开放平台的操作集中在这一步，中间要切到终端跑两条命令。按顺序做完，**整个过程只需要发布一次版本**。

**2.1 建应用**（[飞书开放平台](https://open.feishu.cn/app)）

1. 创建**企业自建应用**，名称随意（比如「Claude 桥」）。
2. **添加应用能力 → 机器人**。
3. 在 **凭证与基础信息** 里复制 **App ID** 和 **App Secret**。

**2.2 权限：批量导入**

**权限管理 → 批量导入/导出权限 → 导入**，粘贴下面的 JSON，确认：

```json
{
  "scopes": {
    "tenant": [
      "im:message",
      "im:message.p2p_msg:readonly",
      "im:resource",
      "im:message.reactions:write_only"
    ],
    "user": []
  }
}
```

这 4 个权限分别用于：发消息和更新卡片、接收你发给机器人的单聊消息、下载你发来的图片、给收到的消息加表情回执。找不到批量导入入口的话，按名称逐个搜索开通，效果一样。

**2.3 切到终端：写配置、启动 daemon**

```bash
bridge setup
```

填 App ID 和 App Secret。问到 open_id 时**直接回车**，终端会显示一个 6 位**配对码**，记下来，2.6 要用。

```bash
bridge start
```

保持这个终端开着，日志出现 `bridged 已启动` 后回到飞书后台。下一步保存长连接设置时，平台会检查 daemon 是否已经连上，所以必须先启动。

**2.4 事件与回调**（同一个页面的两个标签页）

1. **事件配置**：订阅方式选**使用长连接接收事件** → 保存 → 添加事件 `im.message.receive_v1`（接收消息）。
2. **回调配置**：订阅方式选**使用长连接接收回调** → 保存 → 添加回调 `card.action.trigger`（卡片回传交互）。

**2.5 发布（唯一一次）**

**版本管理与发布 → 创建版本**，可用范围**只选你自己**，提交发布。企业设置了审核的话，要等管理员通过，状态变成「已发布」。

**2.6 配对**

在飞书里搜索这个机器人，单聊把 2.3 的 6 位配对码发给它。收到「✅ 配对成功」卡片后，这个机器人就只听你的。再发「菜单」，能收到菜单卡片，点按钮有反应，就说明全部配置好了。

> 配对码只能用一次。配对前机器人不回复任何消息；配对后只认你一个人。需要换人时，重新运行 `bridge setup` 生成新的配对码，然后重启 daemon。

### 3. 安装 Claude Code hooks

```bash
bridge install-hooks
```

这一步会把一个上报脚本复制到 `~/.bridge/hook.js`，并在 `~/.claude/settings.json` 的 `SessionStart`、`Stop`、`Notification`、`SessionEnd` 下各追加一条 hook。已有的配置不受影响，重复执行也不会重复添加。建议执行前先备份一下 `settings.json`。

hooks 只对**之后新开的** Claude Code 会话生效（终端和桌面 App 都一样）。已经开着的会话靠转录文件监听兜底，只是收不到"等待授权"这类提醒。

### 4. 设置开机自启（推荐）

前台运行时关掉终端 daemon 就停了。用 launchd 托管后，登录自动启动，崩溃 10 秒内自动拉起。先在 2.3 的终端按 Ctrl+C 停掉前台 daemon，然后在仓库目录执行：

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

### 5. 开通手机网页（可选）

飞书这边通了就可以用了。想在手机浏览器里用完整的客户端（会话列表、按项目筛选、聊天、审批），按[手机网页 → 开通](#开通)再配一条隧道，先用临时地址试的话 5 分钟就够。

### 可选配置

编辑 `~/.bridge/config.json` 后重启 daemon 生效：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `permissionMode` | `auto` | 飞书和网页驱动的轮次用什么权限模式，原样传给 `claude --permission-mode`。可选 `auto`、`manual`、`acceptEdits`、`dontAsk`、`bypassPermissions` |
| `chrome` | `true` | 给 claude 加 `--chrome`，飞书和网页驱动的轮次可以用 Claude in Chrome 操作浏览器（需在 Chrome / Edge 装好扩展并登录）。设为 `false` 不加载浏览器工具 |
| `maxConcurrent` | `4` | 同时运行的会话数上限 |
| `queueWhenActive` | `false` | 设为 `true` 时，电脑上正活跃的会话收到的飞书或网页消息先排队，不直接投递 |
| `port` | `8747` | 本地 HTTP 端口（只监听 127.0.0.1），被占用时改这里 |
| `webPort` | `8748` | 手机网页服务的端口（只监听 127.0.0.1），隧道指向它 |
| `publicUrl` | 空 | 手机网页的公网地址（隧道地址，如 `https://bridge.example.com`）。要写完整网址、只到域名为止。不填或写错时飞书发「网页」会说明原因，不发链接；写错时启动日志里也有警告 |
| `claudeBin` | `claude` | `claude` 不在 PATH 里时，填它的绝对路径 |

### 常见问题

| 现象 | 排查方向 |
|---|---|
| 机器人完全不回复 | 还没配对：`bridge status` 里 `paired` 为 `false` 时，按 2.6 发配对码；daemon 没在运行；版本还没发布或没审核通过 |
| 配对码发了没反应 | daemon 启动后才生效：确认 `bridge start` 在运行；发的必须是那 6 位数字本身，不带其他文字 |
| 保存长连接订阅时提示未检测到连接 | daemon 没在运行，先执行 `bridge start`；如果 daemon 在运行仍然报错，先跳过 2.4 去发布一次版本，再回来配置事件与回调并再发布一次 |
| 菜单卡片能出来，点按钮没反应 | 回调 `card.action.trigger` 没配置，或配置后没重新发布版本 |
| 发图片后 Claude 看不到 | 缺少 `im:resource` 权限 |
| launchd 下 daemon 起不来，或续跑报找不到 claude | 看 `/tmp/bridge.err.log`；多半是 plist 里的 node 或 claude 路径失效（比如 nvm 切换了版本），按第 4 步重新生成 plist |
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

配过手机网页固定域名的，再把隧道停掉并删除：

```bash
launchctl bootout gui/$(id -u)/com.younian.bridge-tunnel
```

```bash
rm ~/Library/LaunchAgents/com.younian.bridge-tunnel.plist ~/.cloudflared/bridge.yml
```

```bash
cloudflared tunnel delete bridge
```

指向隧道的那条 DNS 记录要到 Cloudflare 后台的 DNS 页面手动删。

然后手动从 `~/.claude/settings.json` 里删掉命令为 `node ~/.bridge/hook.js` 的那几条 hook，最后删除数据目录 `~/.bridge`（里面有配置、数据库、日志和下载的图片）。

## 使用方式

默认安静：电脑上开会话不会往飞书推任何东西。离开电脑时在机器人单聊里：

1. 发 **「菜单」**（或 `/m`），点 **🕘 最近会话** / **📌 置顶会话**（和桌面 App 侧边栏置顶一致）。在桌面 App 里归档了的会话不列在最近会话里。
2. 点某个会话的 **▶️ 切换**：它成为「当前会话」，卡片上显示它最近一轮对话。
3. 之后直接发消息就是发给当前会话（headless resume）；输出顶部的灰色 `[项目] 标题` 标明来自哪个会话。
4. 回电脑前点 **↩️ 交还电脑**（或发「交还」）：不再把消息发给它，并提示在桌面按 Ctrl+R 刷新界面。

- **🧵 开话题（多会话并行）**：会话列表里点某个会话的「🧵 开话题」，单聊里会出现一张这个会话的卡片作为话题开头。在这个话题里回复就是发给它，不用切换；它的输出、进度、审批卡片和电脑上的进展都回到这个话题里。可以给多个会话各开一个话题同时驱动（同时运行数受 `maxConcurrent` 限制，默认 4）。话题里发「交还」（或「关闭话题」）解除绑定。已开过话题的会话按钮显示「🧵 话题置底」：话题入口被聊天顶上去找不到时点它，会在最底部重新开一个话题，之后的输出发到新话题，旧话题里回复也仍然有效。
- **🆕 新会话**：选项目目录后，单聊最底部会开一个新会话话题，在话题里发的第一条消息就是开场，之后和其他话题一样并行驱动，不影响当前会话。
- **Claude 发图片给你**：Claude 的回复里出现本机图片的绝对路径（png/jpg/gif/webp/bmp，单张不超过 10MB，每条最多 9 张）时，bridge 自动上传并作为图片消息发到同一个单聊或话题里；你自己发来的图片不会回传。同样依赖 `im:resource` 权限。
- **图片**：直接发图片或图文混排，图片会下载到 `~/.bridge/images/`，路径附在消息后面交给 Claude 查看。需要飞书应用开通 `im:resource`（获取与上传图片或文件资源）权限。
- **👁 看进度**：只看不聊。被关注的会话（和当前会话）在电脑上有进展时推送到飞书；其余会话一律不推。
- 权限请求和 AskUserQuestion 会变成审批/选择卡片，点完原地变成终态。不想点卡片上的按钮时可以直接发文字：选择卡片会把这段文字当作你的回答，审批卡片会当作"拒绝并补充说明"。
- 桌面会话续跑前会自动停掉它空闲的常驻进程（保证桌面之后接上完整记忆）；桌面上正在跑时消息排队，跑完自动投递。

### 消息命令

| 命令 | 作用 |
|---|---|
| `菜单` `/m` `/menu` | 打开菜单卡片；在会话话题里发则回在话题里，只操作这个话题的会话（停止 / 立即投递 / 刷新状态 / 关闭话题） |
| `交还` `/back` | 交还当前会话给电脑；在话题里发则关闭该话题 |
| `/status` | 查看当前会话状态、队列、最近活动时间 |
| `停止` `/stop` | 终止飞书驱动的当前轮次；在话题里发只停这个话题的会话。停止后排队消息会自动执行 |
| `/now` | 强制立即投递排队消息（不会打断桌面上正在跑的轮次） |
| `网页` `/web` `手机网页` | 发一张手机网页的一次性登录卡片（需要先配置 `publicUrl`） |

## 手机网页

飞书适合收通知，切换会话、看长回复、同时盯几个会话就不太顺手。手机网页是一个完整的客户端：会话列表、按项目筛选、聊天、审批、停止、新会话都在一个页面里。飞书的全部功能照旧，两边可以混着用。

### 开通

网页服务只监听本机的 `127.0.0.1:8748`。要在手机上用，需要一条隧道，把一个公网 HTTPS 地址转到这个端口。下面以 Cloudflare Tunnel 为例，有两种做法：

| | 方式一：临时地址 | 方式二：固定域名 |
|---|---|---|
| 适合 | 先试一下 | 长期使用 |
| 需要 | 装好 `cloudflared` | 一个 Cloudflare 账号，一个解析交给 Cloudflare 的域名 |
| 地址 | 每次重启隧道都会变 | 不变 |
| 地址变了之后 | 改 `publicUrl`、重启 daemon、手机重新登录 | — |
| 耗时 | 5 分钟 | 30 分钟左右，大半是等域名和证书生效 |

建议先用方式一确认页面能用，再换成方式二。

> **让 AI 帮你配**：把下面这段贴给你的 Claude Code（或其他编码 AI）即可。Cloudflare 后台的操作和浏览器授权仍然需要你自己动手。
>
> ```text
> 请按 https://github.com/YounianC/code_agent_bridger 的 README「手机网页 → 开通」帮我配置手机网页，用方式二（固定域名），严格按步骤顺序执行。
> 1. 先确认 bridge status 里 paired 为 true、cloudflared 已安装；没装就告诉我安装命令，由我来装。
> 2. 域名接入 Cloudflare、改 NS、浏览器里授权这些你操作不了：整理成一份清单给我，等我说生效了再继续。
> 3. 隧道只能转发 127.0.0.1:8748，任何地方都不能出现 8747。
> 4. 不要读取或打印 ~/.bridge/config.json 里的密钥，也不要打印 ~/.cloudflared 下凭证文件的内容；改 publicUrl 时只动这一个字段，文件权限保持 600。
> 5. 生成 launchd 的 plist 后给我看路径，确认后再 bootstrap；重启 daemon 前先确认 bridge status 里 running 为 0。
> 6. 最后按「验证」一节逐条检查，证书没签发就等一会儿再试，不要改用 http；并提醒我在 Cloudflare 打开「始终使用 HTTPS」。
> ```

#### 0. 准备

- **飞书这边已经配好**：`bridge status` 里 `paired` 为 `true`。登录链接是通过飞书发给你的。
- **依赖是新的**：从旧版本升级的，先在仓库目录执行 `npm install && npm run build` 再重启 daemon。手机网页用到新增的依赖（`marked`、`dompurify`），没装的话页面一片空白。
- **装好 cloudflared**：

  ```bash
  brew install cloudflared
  ```

> **隧道只能指向 8748。** `8747` 是给本机 hooks 和权限审批用的端口，没有任何鉴权，暴露出去等于把电脑交给别人。

#### 方式一：临时地址

1. **开隧道**。开一个终端运行下面的命令，保持不关。输出里有一行 `https://xxxx.trycloudflare.com`，就是公网地址。

   ```bash
   cloudflared tunnel --url http://127.0.0.1:8748
   ```

2. **填公网地址并重启 daemon**，见下面的[填公网地址](#填公网地址)。
3. **登录手机**，见下面的[登录手机](#登录手机)。

这个地址每次重启隧道（关终端、重启电脑）都会变。变了之后经旧地址和新地址的请求都返回 403（`forbidden host`），要把 `publicUrl` 改成新地址、重启 daemon，手机上再登录一次。

#### 方式二：固定域名

**1. 准备一个解析在 Cloudflare 的域名**

Cloudflare 的免费套餐要求把整个域名的 DNS 解析交给它（只在别处加一条 CNAME 的接法要 Business 及以上套餐）。域名本身不用转走，在哪里注册的都行：

1. 在 [dash.cloudflare.com](https://dash.cloudflare.com) 添加站点，填你的域名，套餐选 Free。
2. 记下它给的两个 NS 地址，到域名注册商那里把这个域名的 DNS 服务器改成这两个。
3. 等 Cloudflare 里站点状态变成 Active，一般几分钟到一两个小时。

不想动现有域名的解析，就另外注册一个便宜的域名专门给它用。新注册的域名要先过实名认证才会解析。

**2. 登录并创建隧道**

```bash
cloudflared tunnel login
```

浏览器会弹出授权页，选刚才的域名，点 Authorize。然后创建隧道，名字叫 `bridge`：

```bash
cloudflared tunnel create bridge
```

输出里有一串隧道 ID（形如 `a1b2c3d4-…`），同时生成凭证文件 `~/.cloudflared/<隧道 ID>.json`。这个文件相当于隧道的密码，不要发给别人。

**3. 把子域名指向隧道**

最后一个参数只写子域名的前缀，它会自动接到你授权的域名上。比如域名是 `example.com`，下面这条得到 `claude.example.com`：

```bash
cloudflared tunnel route dns bridge claude
```

输出里的 `Added CNAME claude.example.com` 就是完整域名。

**4. 写隧道配置**

新建 `~/.cloudflared/bridge.yml`，把隧道 ID 和域名换成你自己的：

```yaml
tunnel: <隧道 ID>
credentials-file: /Users/<你的用户名>/.cloudflared/<隧道 ID>.json
ingress:
  - hostname: claude.example.com
    service: http://127.0.0.1:8748   # 只能是 8748
  - service: http_status:404
```

检查配置，输出 `OK` 才对：

```bash
cloudflared tunnel --config ~/.cloudflared/bridge.yml ingress validate
```

**5. 设置开机自启**

在仓库目录执行，生成 launchd 配置并启动。之后登录系统时隧道自动启动，断了自动重连：

```bash
sed -e "s|REPLACE_WITH_CLOUDFLARED_PATH|$(command -v cloudflared)|" \
    -e "s|REPLACE_WITH_HOME|$HOME|g" \
    assets/com.younian.bridge-tunnel.plist > ~/Library/LaunchAgents/com.younian.bridge-tunnel.plist
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.younian.bridge-tunnel.plist
```

检查：几秒后日志里应该有 4 行 `Registered tunnel connection`。

```bash
grep "Registered tunnel connection" ~/.bridge/tunnel.log | tail -4
```

**6. 填公网地址并重启 daemon**，见下面的[填公网地址](#填公网地址)，地址写 `https://claude.example.com`。

**7. 在 Cloudflare 打开「始终使用 HTTPS」**

后台 → SSL/TLS → 边缘证书（Edge Certificates）→ Always Use HTTPS。不打开的话用 `http://` 也能访问到页面。

**8. 验证**，见下面的[验证](#验证)。通过后[登录手机](#登录手机)。

隧道的日常维护：

| 操作 | 命令 |
|---|---|
| 看隧道日志 | `tail -f ~/.bridge/tunnel.log` |
| 改了 `bridge.yml` 后重启隧道 | `launchctl kickstart -k gui/$(id -u)/com.younian.bridge-tunnel` |
| 临时关闭公网访问 | `launchctl bootout gui/$(id -u)/com.younian.bridge-tunnel` |
| 恢复公网访问 | `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.younian.bridge-tunnel.plist` |

#### 填公网地址

在 `~/.bridge/config.json` 里加一项 `publicUrl`，写完整网址、只到域名为止，其他字段不要动：

```json
"publicUrl": "https://claude.example.com"
```

然后重启 daemon。重启会打断正在跑的轮次，先看 `bridge status` 里的 `running` 是不是 0：

```bash
launchctl kickstart -k gui/$(id -u)/com.younian.bridge
```

没用 launchd 托管的，在运行 `bridge start` 的终端里按 Ctrl+C 再启动一次。

检查：下面这条应该输出 `手机网页服务已启动：127.0.0.1:8748，公网地址 https://claude.example.com`。结尾是「publicUrl 配置有误，只能在本机访问」说明地址写错了，在飞书发「网页」能看到具体错在哪；是「启动失败」说明端口被占用。

```bash
grep "手机网页" ~/.bridge/bridge.log | tail -1
```

网页服务只认 `publicUrl` 里的那个域名，所以每次换地址都要改这里并重启。

#### 验证

把域名换成你的，三条的结果应该和注释一致：

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://claude.example.com/             # 200：页面能打开
curl -s -o /dev/null -w "%{http_code}\n" https://claude.example.com/api/sessions # 401：没登录拿不到数据
curl -s -o /dev/null -w "%{http_code}\n" https://claude.example.com/status       # 404：8747 的接口没有暴露
```

第三条如果返回 200，说明隧道指到了 8747，**立刻停掉隧道**，把配置改成 8748。

#### 登录手机

1. 在飞书给机器人发 **「网页」**（或 `/web`、`手机网页`）。机器人回一张登录卡片，后面跟着一条只有网址的消息。
2. 点卡片上的「登录此设备」打开网页，再点页面上的「登录此设备」。链接 5 分钟内有效、只能用一次。
3. 登录后这台设备免登录，从最后一次使用起 30 天内有效。

想用系统浏览器或加到主屏幕：飞书内置浏览器和系统浏览器的登录态不通。长按那条只有网址的消息复制，到 Safari / Chrome 里打开登录，再用浏览器的「添加到主屏幕」。

只在这台 Mac 上看页面（不经过隧道）：daemon 运行时执行 `bridge web-link`，它会打印一个本机登录链接。这个链接同样 5 分钟内有效、只能用一次，而且只在本机地址上有效，把地址换成公网的会提示链接已失效。

#### 开通时的常见问题

| 现象 | 原因和处理 |
|---|---|
| 页面返回 403，内容是 `forbidden host` | 访问用的域名和 `publicUrl` 不一致：临时地址变了，或者改了 `publicUrl` 还没重启 daemon |
| `https://` 打不开，`curl` 报 SSL 握手失败 | 新接入 Cloudflare 的域名证书还没签发，一般等十几分钟到半小时。这期间不要改用 `http://` |
| 飞书发「网页」不给链接 | 回复里写了原因：`publicUrl` 没填或写错，或者网页服务没起来（如 8748 端口被占用） |
| 页面一片空白 | 升级后没装新依赖：`npm install && npm run build`，再重启 daemon |
| 点「登录此设备」提示链接已失效 | 超过 5 分钟或已经用过：重新发「网页」。网络不通或服务器出错时按钮还在，可以再点一次 |
| 换了域名后手机要重新登录 | 正常：登录态是按域名记的 |
| 隧道日志里没有 `Registered tunnel connection` | `bridge.yml` 里的隧道 ID 或凭证文件路径不对；或者这台电脑连不上 Cloudflare |
| 提示登录尝试过多 | 10 分钟内失败 10 次会锁 10 分钟，等锁定过去再发「网页」 |

### 用法

- **会话列表**分四组：需要你处理 → 运行中 → 置顶 → 最近。每行前面是项目头像（项目名的首字母，同一个项目颜色固定），行尾是状态：正在跑的标出是谁在驱动（手机 / 飞书 / 电脑），等你处理的标「待处理」，电脑上开着的标「电脑已打开」，其余显示最近活动时间。右上角可以搜索标题或项目。
- **切换项目**：点左上角的大标题，在弹层里选项目；「需要你处理」和「运行中」不受筛选影响，不会被藏起来。
- **发图片**：输入框左边的图片按钮选照片或截图（一次最多 9 张，电脑上也可以直接粘贴），新会话的开场消息同样能带图。图片发之前在手机上压到长边 2000 像素以内，传到电脑的 `~/.bridge/images/`，路径写在消息末尾，Claude 用 Read 去看，和飞书发图是同一个办法；聊天里显示成图片，不显示路径。
- **在新目录里开会话**：点「新会话」，在项目列表下面点「选择其他文件夹」，从主目录一层层点进去，到了要的目录点「用这个文件夹」，回到新会话接着写开场消息，不用在手机上打路径。已经筛选了某个项目时默认用它，点「更换」可以换。只能看主目录以内的文件夹，隐藏目录不列；主目录以外的目录在「切换项目」弹层里用「手动输入路径」添加（那里也有同样的文件夹选择）。
- **归档**：在桌面 App 里归档了的会话不出现在「最近」里，飞书的「最近会话」也一样。它正在跑或等你处理时照样显示在上面两组；想重新在列表里看到，在桌面端取消归档，最多等 30 秒。
- **在网页上归档**：bridge 创建的会话在桌面 App 里看不到，没法在那边归档，所以网页上也能归档：聊天页右上角「⋯」→「归档会话」。归档只是不再列在「最近」里（飞书的「最近会话」同样不列），正在跑或等你处理时照样显示；再给它发消息会自己回来。列表最下面的「已归档」里可以查看和恢复。这份归档记在 bridge 自己的库里，不改桌面 App 的数据。
- **置顶**以桌面 App 侧边栏的置顶为准（读的是会话上的星标，取消置顶的不会再出现），飞书的「置顶会话」也是同一份。在桌面改了置顶，网页最多晚 30 秒跟上。
- **审批和选择**可以直接在列表顶部的「需要你处理」卡片上点「允许 / 拒绝」或选项，也可以进聊天页点。还可以在输入框里直接打字：对选择题是自定义回答，对权限审批是「拒绝并补充说明」。
- **聊天页**显示会话的历史，电脑上、飞书上聊的内容也在里面（工具调用折叠成一条，往上滚加载更早的）。消息之间隔了 5 分钟以上或跨了天，中间会标一行时间。有其他会话正在跑或等你处理时，顶部会出现一排快捷切换：第一个是当前会话，后面的点一下就切过去。最近打开过的 8 个会话切回去不用重新加载，还停在上次看到的位置，只补上之后新增的内容（刷新页面后重新加载）。飞书或网页驱动的轮次可以点「停止」，电脑上跑的要在电脑上停。
- **发出的消息**在请求返回前标着「发送中」；服务端让它排队时标「排队中」。发送失败的标红，点一下重试，离开会话再回来还在；那一轮没跑起来的消息也会留在页面上，直到后面发的消息进了会话记录。这些本地气泡刷新页面后就没了。
- **重启提示**：daemon 重启打断了某一轮时，在网页上打开那个会话会看到一行提示。
- **页面更新**：页面文件（`web/` 下的）改了之后不用重启 daemon，也不用手动刷新：开着的页面最多半分钟内会发现新版本，趁你没在操作时自己刷新，还停在原来的页面上；正在打字、开着弹层或有消息没发出去时先不动，等切换页面时再刷新。脚本和样式的地址里带着版本号（`/v/<版本>/app.js`），所以可以长期缓存，平时打开不用重新下载。
- **新会话**：点右下角的「新会话」，选项目目录（已经按项目筛选时直接用那个项目），输入开场消息。还没有会话的目录，先在「切换项目」里输入绝对路径添加。

### 和飞书怎么配合

- 在网页上发的消息，回复只显示在网页上，不往飞书刷屏。回复里写出绝对路径的本机图片（png/jpg/gif/webp/bmp，单张不超过 10MB，每条最多 9 张，和发到飞书的规则一样）会显示在这条回复下面，点一下看大图；这些图片不会再发到飞书。网页只能取到这个会话的转录里出现过的图片，别的本机文件取不到。
- 网页发起的一轮跑完时如果页面不在前台（切到了别的 App 或锁屏），飞书会收到一条带直达链接的提醒，跑完和出错都是（出错的写「未完成」和错误开头）；页面在前台时都不发。
- 需要审批时：页面在前台且这一轮是网页发起的，先只在网页上提示，20 秒没处理再发飞书卡片；其他情况飞书卡片立即发。在哪边处理都行，另一边会同步成已处理。
- 一轮合并了飞书和网页两边发的消息时，按飞书发起处理（回复会推到飞书）。

### 安全

- 网页服务只监听本机，对外完全靠你的隧道。建议在隧道一侧再加一层访问控制（如 Cloudflare Access）。
- 用 Cloudflare 固定域名的，在后台打开「始终使用 HTTPS」。登录 Cookie 只在 https 下发送，但不打开的话 `http://` 也能访问到页面，登录时提交的一次性令牌会明文经过网络。
- 网页服务只接受发给 `publicUrl` 那个域名（和本机地址）的请求，其他域名一律 403。
- 登录链接是一次性的，不会出现在服务器日志里（令牌在 `#` 后面，并且要点按钮才生效，聊天软件的链接预览不会把它用掉）。
- 每次有设备登录，飞书会收到一条「新设备已登录」。不是你本人操作时，在网页「设置」里点「注销全部设备」。提示「注销失败」时设备仍是登录状态，要重试到回到登录页为止。注销后那些设备上开着的页面也会断开。
- 10 分钟内登录失败 10 次会锁定 10 分钟。锁定是全局的：任何能访问公网地址的人试错，也会让你在锁定期间登录不了；已经登录的设备不受影响。
- 第一版不支持在网页上发图片，发图片请用飞书。

## 已知边界

- **正开着的交互会话无法注入消息**（无官方 API）：此时飞书消息会排队，等会话闲置后自动投递。
- **桌面界面不会自动显示飞书的轮次**：记忆已同步（续跑前停掉了桌面空闲进程），界面缓存在桌面按 Ctrl+R 刷新即可看到。
- **hooks 在会话进程启动时加载**：`bridge install-hooks` 之后**新开**的会话（终端和桌面 App 都）正常触发 hooks；安装前已开着的会话不会触发，由转录文件监听兜底（发现会话、推送活动、从转录 cwd 字段还原项目目录），缺失的只是"等待授权提醒"这类 hook 专属事件。（2026-07 实测：macOS 桌面 App 的 hooks 正常触发，早前"不触发"的结论是安装时序造成的误判；Windows 桌面 App 仍有已知 bug #22138。）
- 手动验收清单见 `docs/manual-acceptance.md`。
