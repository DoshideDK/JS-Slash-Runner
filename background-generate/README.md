# 后台生成 (background-generate)

单角色卡 + Chat Completion 后台非阻塞生成插件（白名单接管正常发送、末尾新建 Swipe、空闲时重新生成；总开关由酒馆助手脚本开关统一管理）。

## 实现要点与避坑记录

- **统一执行器**：`send` / `regenerate` / `swipe` 全部收口到 `startBackgroundTask`，先同步写入占位楼层并注册任务，再经 `serializePrep` 串行组装 Prompt，避免多入口状态分裂。
- **`srcdoc` iframe 请求**：脚本运行在 `about:srcdoc` iframe 内，调用 SillyTavern 相对路径接口（`/api/chats/get`、`/api/chats/save`）必须使用 `window.parent.fetch`。
- **jQuery 事件优先级**：SillyTavern 键盘快捷键通过 `$('.swipe_right:last').trigger('click')` 触发，会先执行 jQuery 委托再触发原生 `elem.click()`。因此 `.last_mes .swipe_right` / `.swipe_left` 需在 `$(UI_DOC)` 上注册委托并置顶到 `jQuery._data(UI_DOC, 'events').click` 最前端，先于原生 `swipe()` 拦截，避免原生锁死 `swipeState` 与左键。
- **原地刷新与准备期保护**：新增 Swipe / 重生成优先用 `ctx.addOneMessage(msg, { type: 'swipe', forceId })` + `refreshSwipeUI` 原地同步计数与箭头；`serializePrep` 临时弹出 `chat[]` 期间，左右键与落盘写回均需等待 `prepChain` 恢复后再执行。
- **与 `message-queue` 解耦联动**：通过 `body.dataset.bgGenerating` 与 `window.parent.__stBgGen` 暴露当前聊天忙碌态，同聊天续发自动入队，切到其他空闲角色/分支立即可发。
