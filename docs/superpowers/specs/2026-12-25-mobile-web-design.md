# 手机端网页客户端 设计文档

日期：2026-12-25
状态：待审阅

## 1. 背景与目标

现在离开电脑只能靠飞书单聊驱动会话。飞书的交互偏单一：选会话要发「菜单」、翻卡片、点「切换」；同时只有一个「当前会话」，多会话并行要先「开话题」；看不到完整历史。

目标是做一个手机网页，在手机上远程操作这台 Mac 上的 Claude 会话：

- 打开就是会话列表，点一下进入某个会话，不需要「切换当前会话」这一步。
- 聊天界面里看历史、发消息、看实时输出、处理审批与选择、停止轮次、开新会话。
- 能按项目筛选会话。
- 飞书原有功能全部保留，并承担提醒职责。

视觉与交互稿（已确认）：<https://claude.ai/artifact/CrvHMZvaB2K86V9XPwcDV3>，共四屏：会话列表、聊天页、切换项目、登录此设备。

## 2. 已确定的决策

| 问题 | 决定 |
|---|---|
| 手机如何连到 Mac | 公网隧道（Cloudflare Tunnel 等），由用户自己运行，bridge 不管理隧道进程 |
| 页面定位 | 完整客户端；飞书保留全部功能并负责提醒 |
| 登录方式 | 飞书里发「网页」，机器人回一次性登录链接；设备登录后保留 30 天 |
| 项目切换 | 列表顶部的项目切换器筛选会话；新会话默认开在当前筛选的项目里 |
| 前端技术 | 原生 JS 单页，不引入打包工具 |

## 3. 第一版不做

- 网页上传图片（飞书发图仍可用）。
- 网页自身的后台推送（页面不在前台时靠飞书提醒）。
- 多用户、多台 Mac。
- 深色模式、离线缓存（不加 Service Worker）。
- 由 bridge 启动或管理隧道进程。

## 4. 总体架构

```
手机浏览器 ──HTTPS──► 公网隧道 ──► 127.0.0.1:8748  网页服务（新增，需登录）
                                        │
                                        ▼
                                   BridgeDaemon ◄── 127.0.0.1:8747  hook / 权限接口（现有，不变）
                                        │
                                        ├─ 飞书长连接（现有）
                                        └─ claude --resume -p（现有）
```

要点：

- **两个端口必须分开**。现有 8747 端口上的 `/hook`、`/permission/request` 没有鉴权（`/permission/request` 能直接批准权限请求），只能给本机用，绝不能经隧道暴露。网页服务用独立端口 8748，隧道只指向它。
- 网页服务同样只监听 `127.0.0.1`，隧道进程在本机连它。
- 网页发的消息走和飞书同一条路径（入队、桌面协调、续跑），行为一致。
- **聊天内容以转录文件为唯一来源**。网页不接收 runner 的流式事件，而是在转录变化时增量读取。这样电脑上、飞书上、网页上驱动的轮次渲染完全一致，也不存在两路数据去重的问题。

### 4.1 需要先验证的假设

`claude -p --resume` 在运行过程中逐条把消息追加到转录文件（现有 watcher 在续跑期间能收到变化事件，说明成立，但没有专门测过延迟）。实现的第一步先实测：续跑时每条助手消息和工具调用出现在转录里的延迟应在 1 秒量级。如果不成立，退回方案是在 daemon 的 runner 回调里额外把内容通过事件流推给网页，接口不变，只是 `activity` 事件携带内容。

## 5. 模块划分

| 模块 | 职责 | 依赖 |
|---|---|---|
| `src/catalog.ts`（新，自 daemon 抽出） | 会话目录：扫描转录、标题、项目名、最后对话时间、最近项目目录 | `transcript.ts`、`desktop.ts`、`db.ts` |
| `src/history.ts`（新） | 把转录解析成聊天条目，支持向前翻页和增量读取 | `transcript.ts`、`progress.ts` 的 `describeTool` |
| `src/web/auth.ts`（新） | 一次性登录令牌、设备登录态、限流 | `db.ts` |
| `src/web/server.ts`（新） | HTTP 服务：静态文件、接口路由、鉴权与来源校验、事件流 | `auth.ts`、`WebBackend` 接口 |
| `src/web/backend.ts`（新） | `WebBackend` 接口定义与各接口的数据类型 | 无 |
| `src/daemon.ts`（改） | 实现 `WebBackend`；消息带来源；按来源决定飞书推不推；发事件 | 以上 |
| `web/`（新） | 前端静态文件：`index.html`、`app.js`、`style.css`、`manifest.webmanifest`、图标 | `marked`、`dompurify` |

`daemon.ts` 已有 1170 行。把会话目录相关的方法（`scanTranscripts`、`titleOf`、`labelParts`、`lastTalkAt`、`deskIndex`、`recentDirs`、`extractTitle`）抽到 `catalog.ts`，飞书的会话列表卡片和网页的会话列表共用它。这是这次改动涉及的部分，不做其他无关重构。

`WebBackend` 是网页服务看到的全部能力，daemon 实现它，测试里可以用假实现替换：

```ts
interface WebBackend {
  listSessions(project?: string): SessionGroups;
  listProjects(): ProjectItem[];
  history(sessionId: string, q: { before?: number; after?: number }): HistoryPage;
  sendMessage(sessionId: string, text: string): Promise<SendResult>;
  newSession(projectDir: string, text: string): Promise<{ sessionId: string }>;
  stop(sessionId: string): string;
  answerPermission(requestId: string, a: PermissionAnswer): boolean;
  subscribe(listener: (ev: WebEvent) => void): () => void;
  setPageVisible(visible: boolean): void;
}
```

## 6. 配置

`~/.bridge/config.json` 新增两个字段，重启生效：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `webPort` | `8748` | 网页服务端口，只监听 127.0.0.1 |
| `publicUrl` | `""` | 隧道的公网地址，如 `https://bridge.example.com`。为空时网页服务仍在本机启动（方便本机调试），但飞书的「网页」命令会提示先配置它 |

README 增加「手机网页」一节：如何用 Cloudflare Tunnel 把公网地址指到 `127.0.0.1:8748`，强调只映射 8748、不要映射 8747，以及临时隧道地址每次重启会变、建议用固定域名。

## 7. 登录与安全

页面能在 Mac 上驱动 Claude 执行命令，又暴露在公网上，鉴权是这个功能的前提。

### 7.1 登录流程

1. 在飞书给机器人发「网页」或 `/web`。只有已配对的 owner 发才有效。
2. daemon 生成一次性登录令牌（32 字节随机数），机器人回一张卡片，按钮链接为 `{publicUrl}/#/login?t=<令牌>`。
3. 手机打开链接，看到「登录这台设备」确认页，点「登录此设备」后页面把令牌 POST 给 `/api/login`。
4. 校验通过后服务端下发设备 Cookie，页面跳到会话列表。

两个细节：

- **令牌放在 URL 的 `#` 之后**。这部分不会发给服务器，飞书的链接预览、隧道和代理的访问日志都拿不到它。
- **必须点一下按钮才消耗令牌**。即使有程序预先访问了链接，也不会把一次性令牌用掉。

本机调试用：新增 `bridge web-link` 命令，向本机 8747 端口请求一个登录链接并打印（8747 只有本机能访问，本来就是受信任的）。

### 7.2 规则

| 项 | 规则 |
|---|---|
| 登录令牌 | 5 分钟有效，只能用一次，只存在内存里，同时最多 5 个未使用的 |
| 设备 Cookie | 32 字节随机数；`HttpOnly`、`SameSite=Strict`；`publicUrl` 是 https 时加 `Secure`；数据库只存 SHA-256 哈希 |
| 有效期 | 最后一次使用起 30 天，每次请求顺延 |
| 接口鉴权 | `/api/*` 除 `/api/login` 外都要求有效的设备 Cookie，否则 401。静态文件不含任何数据，不鉴权 |
| 来源校验 | 所有写接口要求 `Content-Type: application/json`，且 `Origin` 与 `publicUrl` 同源（或是本机地址） |
| Host 校验 | `Host` 必须是 `publicUrl` 的主机名或本机地址，否则 403（防 DNS 重绑定） |
| 登录限流 | 10 分钟内失败 10 次后，登录接口锁定 10 分钟 |
| 响应头 | `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`（样式允许内联）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` |
| Markdown | 用 `marked` 渲染后经 `DOMPurify` 消毒再插入页面；链接新窗口打开并带 `rel="noopener"` |
| 新设备提醒 | 有设备登录成功时，飞书单聊收到一条「新设备已登录」及设备信息 |
| 注销 | 设置里可以「注销此设备」和「注销全部设备」 |

### 7.3 数据

SQLite 新增表 `web_devices(token_hash PRIMARY KEY, user_agent, created_at, last_seen_at)`。登录令牌不落库，daemon 重启即全部失效。

## 8. 接口

除特别说明外都需要登录，请求和响应都是 JSON。

| 方法与路径 | 作用 |
|---|---|
| `POST /api/login` `{token}` | 用一次性令牌换设备 Cookie |
| `POST /api/logout` / `POST /api/logout-all` | 注销此设备 / 全部设备 |
| `GET /api/devices` | 已登录设备列表（设备信息、最后使用时间、是否本机） |
| `GET /api/sessions?project=<目录>` | 分组的会话列表 |
| `GET /api/projects` | 项目列表（目录、名称、会话数、运行中数、待处理数） |
| `GET /api/sessions/:id/history?before=<游标>` | 向前翻一页历史 |
| `GET /api/sessions/:id/history?after=<游标>` | 游标之后的新增内容 |
| `POST /api/sessions/:id/messages` `{text}` | 发消息 |
| `POST /api/sessions/:id/stop` | 停止当前轮次 |
| `POST /api/sessions` `{projectDir, text}` | 开新会话，返回 `sessionId` |
| `POST /api/permissions/:requestId` | 回答审批或选择题 |
| `POST /api/visibility` `{visible}` | 页面进入或离开前台 |
| `GET /api/events` | 事件流（SSE） |

### 8.1 会话列表

返回四组，同一个会话只出现在优先级最高的一组里：

1. **需要你处理**：有挂起的审批或选择题。不受项目筛选影响。
2. **运行中**：飞书或网页驱动的轮次正在跑，或电脑上正在运行。不受项目筛选影响。
3. **置顶**：桌面 App 侧边栏置顶的会话。受项目筛选影响。
4. **最近**：按最后对话时间倒序，最多 80 个，没有真实对话的空白会话不列。受项目筛选影响。

每个会话的字段：`id`、`title`、`project`（项目名）、`projectDir`、`status`、`driver`、`preview`（最后一条助手消息的首行）、`lastAt`、`queued`（排队条数）、`pending`（挂起的请求，见 8.4）。

`status` 取值：`pending`（等你处理）、`running`（运行中）、`open`（电脑上已打开但空闲）、`idle`。
`driver` 仅在 `running` 时有：`web`（显示「手机」）、`feishu`（显示「飞书」）、`desktop`（显示「电脑」）。

预览文字要读转录尾部，按转录修改时间缓存，和现有 `lastTalkAt` 的缓存方式一致。搜索在前端对已加载的列表按标题和项目名过滤，不加服务端搜索。

### 8.2 历史

`history.ts` 把转录解析成条目：

| 条目 | 来源 | 展示 |
|---|---|---|
| `user` | 真实的用户消息（跳过注入的合成消息、工具结果） | 右侧气泡 |
| `assistant` | 助手的文字内容 | 左侧正文，Markdown 渲染 |
| `tools` | 连续的工具调用合并成一条，带步骤列表 | 折叠成一行「已完成 N 步」，点开看步骤 |

步骤文字复用 `progress.ts` 的 `describeTool`。

游标是转录文件的字节偏移，都对齐到整行：

- 首次进入不带参数，返回文件尾部约 256KB 内的条目，以及 `startCursor`（这一页的起点）和 `endCursor`（已读到的位置）。
- `before=<startCursor>` 再往前读一块；`startCursor` 为 0 表示到头了。
- `after=<endCursor>` 返回之后新增的条目和新的 `endCursor`，只读到最后一个完整行。

响应里还带 `queued`：已发出但还在排队、没写进转录的消息文字，页面显示为「排队中」的气泡。为此 `Registry` 增加 `queuedTexts(sessionId)`。

### 8.3 发消息与新会话

`POST messages` 复用现有 `deliverText`，返回投递结果：

| `status` | 含义 | 页面提示 |
|---|---|---|
| `started` | 已开始这一轮 | 无 |
| `answered` | 这条文字被当作挂起的审批或选择题的回答 | 无（卡片变成已处理） |
| `queued` | 已排队，`reason` 为 `desktop-busy`、`busy` 或 `concurrency` | 气泡标「排队中」，并在聊天顶部显示原因 |

`POST sessions` 复用 `startNewSession`，但不改动飞书的「当前会话」指针，也不往飞书发「已新开会话」。目录必须是绝对路径、存在且是目录，否则 400。标题先用首条消息的第一行，再由现有 `titleFn` 生成短标题后更新。

### 8.4 审批与选择

挂起的请求随会话数据返回：`{requestId, kind, toolName, preview}`，选择题另有 `question` 和 `options`。

- 通用审批：`{decision: "allow" | "deny", message?}`。
- 选择题：`{choice: "<选项文字>"}`；自定义回答直接在输入框发文字（走 8.3 的 `answered`）。

回答沿用现有 `resolvePermission`，幂等：已被处理过的请求返回 409，页面刷新为已处理状态。请求在哪一边被处理，另一边同步：网页处理后飞书卡片刷成终态，飞书处理后网页收到 `permission` 事件。

### 8.5 事件流

`GET /api/events` 是一条全局的 SSE 连接，事件只做通知，不携带对话内容：

| 事件 | 触发 | 页面动作 |
|---|---|---|
| `activity {sessionId}` | 该会话的转录有新内容（合并 300 毫秒） | 正在看这个会话就拉 `history?after=`；列表页更新这一行 |
| `session {sessionId}` | 状态、排队数、标题变化 | 重新取这个会话的状态 |
| `permission {sessionId, requestId, state}` | 请求出现或被处理 | 显示或收起卡片 |
| `notice {sessionId, text}` | 系统提示（排队原因、daemon 重启导致中断等） | 聊天里显示一行灰色提示 |

每 25 秒发一次注释行保活，避免隧道因空闲断开连接。不做断点续传：重连后页面重新拉列表和当前会话的增量。

为此 `handleTranscriptChange` 对所有会话都发 `activity`（现在只处理飞书关注的会话），飞书侧的推送条件不变。

## 9. 飞书与网页的配合

### 9.1 消息来源

`queue` 表加 `origin` 列（`feishu` 或 `web`，老数据默认 `feishu`）。一轮开始时，合并的排队消息全部来自网页，这一轮才算「网页发起」；只要有一条来自飞书，就按飞书发起处理。

### 9.2 推送规则

| 情况 | 飞书 | 网页 |
|---|---|---|
| 飞书发起的轮次 | 和现在完全一样（正文、进度卡片、审批卡片） | 实时可见 |
| 电脑上的进展 | 和现在一样（只推被关注的会话） | 实时可见 |
| 网页发起的轮次，正文与进度 | 不推 | 实时可见 |
| 网页发起的轮次结束，页面在前台 | 不推 | 可见 |
| 网页发起的轮次结束，页面不在前台 | 推一条提醒：会话名、结果首行、直达链接 | — |
| 网页发起的轮次出错 | 同上，按是否在前台决定 | 显示错误 |
| 审批或选择，页面在前台且是网页发起 | 20 秒内没处理才发卡片 | 立即显示卡片 |
| 审批或选择，其他情况 | 立即发卡片（和现在一样） | 立即显示卡片 |

直达链接是 `{publicUrl}/#/s/<sessionId>`；`publicUrl` 为空时提醒里不带链接。

### 9.3 页面是否在前台

手机浏览器切到后台后连接状态不可靠，所以用显式上报：页面在 `visibilitychange` 时调 `POST /api/visibility`，并且切到后台时主动关闭事件流、回到前台时重连。网页服务把「在前台」定义为：最近一次上报为可见，且至少有一条事件流连接；这个结果变化时通过 `setPageVisible` 告诉 daemon，daemon 自己不关心连接细节。多台设备同时登录时，任意一台在前台就算在前台。

### 9.4 新增命令

`parseIncoming` 增加 `网页`、`/web`：回一张带登录链接的卡片（见 7.1）。`publicUrl` 没配置时回一段配置说明。

## 10. 前端

原生 JS 模块，不打包。路由用 URL 的 `#`：`#/` 会话列表、`#/s/<id>` 聊天页、`#/login?t=` 登录页。`marked` 和 `dompurify` 作为依赖安装，网页服务从 `node_modules` 里把它们的浏览器版文件映射到 `/vendor/` 下。

### 10.1 会话列表

- 顶部大标题是项目切换器，显示当前筛选的项目（默认「全部项目」），下面一行显示 Mac 在线状态和运行中的会话数。筛选的项目记在 `localStorage`。
- 右上角是搜索和设置。
- 「需要你处理」的卡片上直接有「允许 / 拒绝」或选项按钮，不用进会话。
- 右下角「新会话」：当前筛选了某个项目就直接进入输入第一句话；在「全部项目」下先弹出项目选择。

### 10.2 聊天页

- 顶部：返回、标题、项目与状态；只有飞书或网页驱动的轮次在跑时才显示「停止」。
- 标题下方一排快捷切换条：列出「需要你处理」和「运行中」的其他会话，一点就跳。
- 进入时加载最近一页历史，滚到顶部自动加载更早的。
- 停在底部时新内容自动跟随；往上翻了之后不强制滚动，出现「有新消息」按钮。
- 发送后立即显示自己的气泡；排队时标「排队中」；发送失败标红并可重试。
- 输入框始终可用：会话在跑时发的消息会排队，有挂起请求时发的文字就是回答。
- 会话在电脑上运行时，顶部显示一行提示：消息会排队，电脑上跑完后自动投递。

### 10.3 其他

- 切换项目：底部弹层，列出项目及其会话数、运行中数、待处理数，可搜索；底部「输入路径，添加其他项目」。
- 设置：已登录设备列表、注销此设备、注销全部设备。
- 支持添加到主屏幕（`manifest.webmanifest`、图标、主题色），全屏打开。
- 视觉按已确认的设计稿：浅灰底、白色卡片、蓝色主色，琥珀色只用于「需要你处理」。

## 11. 异常处理

| 情况 | 处理 |
|---|---|
| 接口返回 401 | 跳到登录页，提示在飞书发「网页」获取登录链接 |
| 登录令牌过期或已用过 | 登录页显示「链接已失效」，提示重新获取 |
| 事件流断开或 daemon 不可达 | 顶部显示「连接中断，正在重连」，按 1、2、5、10 秒退避重连；恢复后重新拉数据 |
| 会话不存在（转录被删） | 接口 404，页面回到列表并提示 |
| 回答的请求已被处理 | 接口 409，卡片刷新为已处理 |
| daemon 重启，上一轮中断 | 现有 `recover` 的提示同时作为 `notice` 发给网页 |
| 网页服务端口被占用 | 启动时记日志并跳过网页服务，飞书功能不受影响 |
| 新会话目录不合法 | 接口 400，弹层里提示目录不存在 |

## 12. 测试

沿用现有做法：vitest，假的飞书端口、假的 claude、假的桌面操作。

- `history.test.ts`：用转录样本测条目解析、工具调用合并、合成消息过滤、向前翻页和增量读取、半行不读。
- `web-auth.test.ts`：令牌单次有效与过期、Cookie 只存哈希、有效期顺延、注销全部、登录限流。
- `web-server.test.ts`：未登录 401、来源与 Host 校验、各接口到假 `WebBackend` 的映射、事件流收到事件、静态文件与响应头。
- `catalog.test.ts`：分组与去重、项目筛选只影响置顶与最近、项目统计。
- `daemon.test.ts` 补充：网页发起的轮次不往飞书发正文；页面不在前台时轮次结束推提醒；审批卡片延迟 20 秒；混合来源按飞书处理；网页开新会话不改飞书当前会话。
- `db.test.ts` 补充：`queue.origin` 的迁移与读取、`web_devices` 的读写。
- 前端没有自动化测试：实现后用浏览器在手机视口下把登录、列表、切换项目、聊天、审批、停止、新会话实际走一遍，并把这些步骤补进 `docs/manual-acceptance.md`。

## 13. 实现顺序

1. 验证 4.1 的假设。
2. 抽出 `catalog.ts`（行为不变，现有测试保持通过）。
3. `history.ts`。
4. `queue.origin`、消息来源、事件、`WebBackend` 在 daemon 里的实现。
5. `web/auth.ts`、`web/server.ts` 与全部接口。
6. 前端四个页面。
7. 飞书侧：「网页」命令、提醒规则、新设备提醒。
8. README 与手动验收清单。
