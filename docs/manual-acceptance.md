# 手动验收清单（真机）

前置：bridge setup 完成、install-hooks 完成、bridge start 运行中、飞书收到过测试消息。

- [ ] 1. 终端 `claude` 开新会话，说一句话 → 飞书单聊出现根消息卡片（🟢，标题=首条 prompt）
- [ ] 2. 本地聊两轮 → normal 档下线程里收到每轮 assistant 回复摘要
- [ ] 3. 退出 claude（Ctrl+C / /exit）→ 根卡片变 🌙
- [ ] 4. 在线程里发"把 README 的错别字修一下" → 卡片变 ⚙️，线程陆续收到进度与最终结果，完成后回 🌙
- [ ] 5. 终端 `claude --resume` 打开该会话 → 飞书驱动的轮次完整在历史里
- [ ] 6. 在线程发一条会触发权限的指令（如"跑 rm -rf /tmp/testdir"）→ 收到红色审批卡片 → 点拒绝 → agent 收到拒绝并调整
- [ ] 7. 点审批卡片"允许" → 工具执行成功
- [ ] 8. /quiet 后再驱动一轮 → 中间文本不推，只推最终结果
- [ ] 9. /status → 返回状态/队列信息
- [ ] 10. 桌面 App 开新会话 → 观察是否出现根卡片（hooks 路径）；若无，等 watcher 发现（转录路径）也算通过，并记录 hooks 是否触发（spec §10 验证项 1）
- [ ] 11. 桌面 App 会话保持打开、人为等 10 分钟静默 → 从飞书发消息 → 能续跑；回桌面 App 切换会话 → 新轮次可见（spec 中的人工约定）
- [ ] 12. bridge-running 时连发 3 条消息 → 提示排队，完成后合并为一轮投递
- [ ] 13. 杀掉 daemon 再启动 → 收到"上一轮已中断"提示（若当时有运行中轮次），排队消息自动投递
- [ ] 14. 验证 `claude --resume <id> -p` 默认不 fork session id（spec §10 验证项 2）：跑一轮后 `ls ~/.claude/projects/<proj>/` 确认没有新增 jsonl
