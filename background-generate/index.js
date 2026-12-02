/*
 * 后台生成 (Background Generate) for SillyTavern + 酒馆助手 (JS-Slash-Runner)
 *
 * 功能：
 * 1. 白名单接管单角色卡的「正常发送」与「末尾新建 Swipe」，不触碰 SillyTavern 原生 is_send_press 锁。
 * 2. 请求发出后即可自由切换分支、切换角色卡，或在同一聊天继续并发开新的 Swipe。
 * 3. 停留在原聊天时实时流式渲染（含思考过程 reasoning）并显示当前聊天的独立停止按钮；
 *    切走后静默在后台累积，切回原聊天自动无缝重挂流式进度；
 *    后台完成后通过 /api/chats/get + /api/chats/save 串行合并落盘，并弹出可一键直达的通知。
 * 4. 群聊、斜杠命令（/ 开头）、已有 Swipe 左右翻页、重新生成、继续等全部放行走原生。
 * 5. 与消息队列 (message-queue) 轻量联动：当前聊天有后台任务时自动通知队列插件，同聊天续发自动入队。
 */
;(function () {
  'use strict';

  const LOG = '[后台生成]';
  const VERSION = '0.2.5';
  const LOADED_REF = (() => {
    try {
      const m = String(import.meta.url || '').match(/@([^/]+)\//);
      if (!m) return '';
      const ref = m[1];
      return /^[0-9a-f]{10,}$/i.test(ref) ? ref.slice(0, 7) : ref;
    } catch (_) {
      return '';
    }
  })();
  const VERSION_TAG = LOADED_REF ? `v${VERSION} · ${LOADED_REF}` : `v${VERSION}`;
  const UI_WINDOW = window.parent || window;
  const UI_DOC = UI_WINDOW.document;

  const STYLE_ID = 'bg_gen_style';
  const STOP_BTN_ID = 'bg_stop_btn';
  const CAPSULE_ID = 'bg_gen_capsule';
  const PANEL_ID = 'bg_gen_panel';

  const STREAM_RENDER_INTERVAL_MS = 60;
  const CAPSULE_TICK_INTERVAL_MS = 1000;
  const MAX_RECENT_TASKS = 8;

  /**
   * 活跃后台任务表: Map<generationId, Task>
   * Task = {
   *   id: string,
   *   mode: 'send' | 'swipe',
   *   chatKey: string,
   *   avatarUrl: string,
   *   chName: string,
   *   fileName: string,
   *   targetMesId: number,
   *   swipeIndex: number,
   *   startedAt: number,
   *   text: string,
   *   reasoning: string,
   *   reasoningStartedAt: number | null,
   *   reasoningFinishedAt: number | null,
   *   status: 'preparing' | 'streaming' | 'saving' | 'done' | 'stopped' | 'error',
   *   lastRenderAt: number,
   *   renderTimer: number | null,
   *   userText: string,
   * }
   */
  const tasks = new Map();

  /** 最近结束的后台任务记录（用于胶囊面板随时查看与一键跳转） */
  const recentTasks = [];

  /** 按 chatKey 串行化后台落盘，避免同文件并发写覆盖 */
  const writeQueues = new Map();

  /** 串行化 prompt 组装阶段（几十毫秒），防止连点并发 Swipe 时临时修改 chat[] 冲突 */
  let prepChain = Promise.resolve();
  let prepActiveCount = 0;

  function isPreppingPrompt() {
    return prepActiveCount > 0;
  }

  /** 正在准备启动的任务数，防止快速连点触发重复发送 */
  let isSendStarting = false;

  let panelExpanded = false;
  let recentExpanded = false;
  let capsuleTickTimer = null;
  let destroyed = false;

  /** 仅用于本次事件解绑 */
  const eventStoppers = [];

  /** 仅在我们主动放行 ArrowRight 做「已有 Swipe 翻页」后的短窗口内忽略 jQuery 合成 click */
  let ignoreSyntheticSwipeRightUntil = 0;

  // ==================== 基础工具 ====================

  function getContext() {
    return SillyTavern.getContext();
  }

  function normalizeFileName(fileName) {
    return String(fileName ?? '').replace(/\.jsonl$/i, '');
  }

  function getCurrentChatFileName(ctx = getContext()) {
    if (ctx.groupId) return '';
    if (ctx.characterId === undefined || ctx.characterId === null) return '';
    const ch = ctx.characters?.[ctx.characterId];
    if (!ch) return '';
    return normalizeFileName(ctx.getCurrentChatId?.() ?? ctx.chatId ?? ch.chat ?? '');
  }

  function makeChatKey(avatarUrl, fileName) {
    return `char:${avatarUrl || ''}:${normalizeFileName(fileName)}`;
  }

  function computeCurrentChatKey() {
    const ctx = getContext();
    if (ctx.groupId) return '';
    if (ctx.characterId === undefined || ctx.characterId === null) return '';
    const ch = ctx.characters?.[ctx.characterId];
    if (!ch) return '';
    const fileName = getCurrentChatFileName(ctx);
    return makeChatKey(ch.avatar, fileName);
  }

  function isSingleCharChatReady() {
    const ctx = getContext();
    if (ctx.groupId) return false;
    if (ctx.characterId === undefined || ctx.characterId === null) return false;
    if (!ctx.characters?.[ctx.characterId]) return false;
    if (ctx.mainApi !== 'openai') return false;
    if (ctx.onlineStatus === 'no_connection') return false;
    return true;
  }

  function isNativeBusy() {
    if (UI_DOC.body.dataset.generating === 'true' || UI_DOC.body.dataset.swiping === 'true') {
      return true;
    }
    const mesStop = UI_DOC.getElementById('mes_stop');
    if (mesStop && UI_WINDOW.getComputedStyle(mesStop).display !== 'none') {
      return true;
    }
    return false;
  }

  function isPopupOpen() {
    const ctx = getContext();
    return Boolean(ctx.Popup?.util?.isPopupOpen?.());
  }

  function shouldSendOnEnter() {
    const ctx = getContext();
    if (typeof ctx.shouldSendOnEnter === 'function') {
      return Boolean(ctx.shouldSendOnEnter());
    }
    const mode = ctx.powerUserSettings?.send_on_enter;
    if (mode === 0 || mode === 'disabled') return false;
    if (mode === 2 || mode === 'enabled') return true;
    const isMob = typeof ctx.isMobile === 'function' ? ctx.isMobile() : false;
    return !isMob;
  }

  function isStreamingEnabled() {
    const ctx = getContext();
    return Boolean(ctx.chatCompletionSettings?.stream_openai);
  }

  function hasPendingFileAttachment() {
    const fileInput = UI_DOC.getElementById('file_form_input');
    return Boolean(fileInput && fileInput.files && fileInput.files.length > 0);
  }

  function isContinueOnSendCondition(ctx, text) {
    if (!ctx.powerUserSettings?.continue_on_send) return false;
    if (hasPendingFileAttachment()) return false;
    if (String(text ?? '') !== '') return false;
    if (ctx.groupId) return false;
    if (!Array.isArray(ctx.chat) || ctx.chat.length === 0) return false;
    const lastMsg = ctx.chat[ctx.chat.length - 1];
    return Boolean(lastMsg && !lastMsg.is_user && !lastMsg.is_system);
  }

  function refreshSwipeUI(ctx = getContext(), mesId = undefined) {
    try {
      ctx.swipe?.show?.();
    } catch (_) {
      // 忽略
    }
    try {
      ctx.swipe?.refresh?.(true);
    } catch (_) {
      // 忽略
    }
    // 兜底直接同步 DOM（兼容不支持 ctx.swipe 或 refreshSwipeButtons 未更新计数的 SillyTavern 版本）
    try {
      $(UI_DOC.body).removeClass('hideAllSwipeButtons');
      const targetId = typeof mesId === 'number' ? mesId : (Array.isArray(ctx.chat) ? ctx.chat.length - 1 : -1);
      if (targetId >= 0 && ctx.chat?.[targetId]) {
        const msg = ctx.chat[targetId];
        if (!msg.is_user && !msg.is_system) {
          ensureMessageSwipesInitialized(msg);
          const $mes = $(`#chat .mes[mesid="${targetId}"]`);
          if ($mes.length) {
            const total = msg.swipes.length;
            const cur = msg.swipe_id;
            $mes.attr('swipeid', String(cur));
            $mes.toggleClass('swipes_visible', total > 1);
            $mes.toggleClass('last_swipe', cur >= total - 1);
            $mes.find('.swipes-counter').text(`${cur + 1}/${total}`).prop('hidden', false);
          }
        }
      }
    } catch (_) {
      // 忽略
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatElapsed(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${min}m${rem < 10 ? '0' : ''}${rem}s`;
  }

  function getActiveTasks() {
    const list = [];
    for (const task of tasks.values()) {
      if (task.status === 'preparing' || task.status === 'streaming' || task.status === 'saving') {
        list.push(task);
      }
    }
    return list;
  }

  function getActiveTasksForChat(chatKey) {
    if (!chatKey) return [];
    const list = [];
    for (const task of tasks.values()) {
      if (
        task.chatKey === chatKey &&
        (task.status === 'preparing' || task.status === 'streaming' || task.status === 'saving')
      ) {
        list.push(task);
      }
    }
    return list;
  }

  function isChatBusy(chatKey) {
    return getActiveTasksForChat(chatKey).length > 0;
  }

  function enqueueWrite(chatKey, fn) {
    const prev = writeQueues.get(chatKey) || Promise.resolve();
    const next = prev.then(fn, fn);
    writeQueues.set(
      chatKey,
      next.finally(() => {
        if (writeQueues.get(chatKey) === next) {
          writeQueues.delete(chatKey);
        }
      }),
    );
    return next;
  }

  function serializePrep(fn) {
    prepActiveCount += 1;
    const next = prepChain.then(fn, fn);
    const done = next.finally(() => {
      prepActiveCount = Math.max(0, prepActiveCount - 1);
    });
    prepChain = done.catch(() => {});
    return done;
  }

  // ==================== 状态同步与队列桥接 ====================

  function notifyBridgeState(chatKey) {
    const currentKey = computeCurrentChatKey();
    const currentBusy = isChatBusy(currentKey);

    if (currentBusy) {
      UI_DOC.body.dataset.bgGenerating = 'true';
    } else {
      delete UI_DOC.body.dataset.bgGenerating;
    }

    try {
      UI_WINDOW.dispatchEvent(
        new UI_WINDOW.CustomEvent('st-bg-gen-state', {
          detail: {
            chatKey: chatKey || currentKey,
            busy: isChatBusy(chatKey || currentKey),
            currentChatKey: currentKey,
            currentBusy,
          },
        }),
      );
    } catch (_) {
      // 忽略
    }
  }

  function installBridge() {
    UI_WINDOW.__stBgGen = {
      isChatBusy: key => isChatBusy(key || computeCurrentChatKey()),
      getActiveCount: () => getActiveTasks().length,
      stopCurrentChat: () => stopTasksForChat(computeCurrentChatKey()),
      stopAll: () => stopAllTasks(),
      trySendFromTextarea: () => {
        if (!shouldInterceptSend({ allowEmpty: false })) return false;
        const text = String($('#send_textarea').val() ?? '');
        launchBackgroundSend(text);
        return true;
      },
    };
  }

  function recordRecentTask(task, finalStatus, errorMessage = '') {
    const isUnread = finalStatus === 'done' && computeCurrentChatKey() !== task.chatKey;
    recentTasks.unshift({
      id: task.id,
      mode: task.mode,
      chatKey: task.chatKey,
      avatarUrl: task.avatarUrl,
      chName: task.chName,
      fileName: task.fileName,
      swipeIndex: task.swipeIndex,
      chars: task.text.length,
      finishedAt: Date.now(),
      status: finalStatus,
      errorMessage,
      unread: isUnread,
    });
    if (recentTasks.length > MAX_RECENT_TASKS) {
      recentTasks.length = MAX_RECENT_TASKS;
    }
  }

  function markRecentReadForChat(chatKey) {
    if (!chatKey) return;
    for (const item of recentTasks) {
      if (item.chatKey === chatKey) {
        item.unread = false;
      }
    }
  }

  function uninstallBridge() {
    delete UI_DOC.body.dataset.bgGenerating;
    if (UI_WINDOW.__stBgGen) {
      delete UI_WINDOW.__stBgGen;
    }
  }

  // ==================== 消息对象与 DOM 渲染 ====================

  function buildUserMessage(ctx, text) {
    return {
      name: ctx.name1,
      is_user: true,
      is_system: false,
      send_date: ctx.humanizedDateTime(),
      mes: text,
      extra: {},
    };
  }

  function buildAiPlaceholder(ctx, ch, startedAt) {
    const sendDate = ctx.humanizedDateTime();
    const genStarted = new Date(startedAt).toISOString();
    return {
      name: ch.name,
      is_user: false,
      is_system: false,
      send_date: sendDate,
      mes: '...',
      gen_started: genStarted,
      gen_finished: null,
      swipe_id: 0,
      swipes: ['...'],
      swipe_info: [
        {
          send_date: sendDate,
          gen_started: genStarted,
          gen_finished: null,
          extra: {},
        },
      ],
      extra: {
        api: ctx.mainApi,
        model: ctx.getChatCompletionModel?.() || '',
      },
    };
  }

  function ensureMessageSwipesInitialized(msg) {
    if (!Array.isArray(msg.swipes) || msg.swipes.length === 0) {
      msg.swipes = [msg.mes ?? ''];
      msg.swipe_id = 0;
    }
    if (typeof msg.swipe_id !== 'number' || msg.swipe_id < 0 || msg.swipe_id >= msg.swipes.length) {
      msg.swipe_id = 0;
    }
    if (!Array.isArray(msg.swipe_info)) {
      msg.swipe_info = [];
    }
    while (msg.swipe_info.length < msg.swipes.length) {
      msg.swipe_info.push({
        send_date: msg.send_date,
        gen_started: msg.gen_started,
        gen_finished: msg.gen_finished,
        extra: structuredClone(msg.extra || {}),
      });
    }
  }

  function isTaskVisibleInDom(task) {
    if (computeCurrentChatKey() !== task.chatKey) return false;
    const ctx = getContext();
    const msg = ctx.chat?.[task.targetMesId];
    if (!msg) return false;
    ensureMessageSwipesInitialized(msg);
    return msg.swipe_id === task.swipeIndex;
  }

  function applyTaskProgressToLiveChat(task, { isFinal = false } = {}) {
    if (computeCurrentChatKey() !== task.chatKey) return;
    const ctx = getContext();
    const msg = ctx.chat?.[task.targetMesId];
    if (!msg) return;

    ensureMessageSwipesInitialized(msg);
    const displayText = task.text || (isFinal ? '' : '...');
    const reasoningDuration =
      task.reasoning && task.reasoningStartedAt
        ? (task.reasoningFinishedAt || Date.now()) - task.reasoningStartedAt
        : null;

    // 写入对应 swipe 槽位
    while (msg.swipes.length <= task.swipeIndex) {
      msg.swipes.push('');
    }
    while (msg.swipe_info.length <= task.swipeIndex) {
      msg.swipe_info.push({ extra: {} });
    }

    msg.swipes[task.swipeIndex] = displayText;
    const swipeInfo = msg.swipe_info[task.swipeIndex] || (msg.swipe_info[task.swipeIndex] = {});
    swipeInfo.extra = swipeInfo.extra || {};
    if (task.reasoning) {
      swipeInfo.extra.reasoning = task.reasoning;
      if (reasoningDuration !== null) {
        swipeInfo.extra.reasoning_duration = reasoningDuration;
      }
    }
    if (isFinal) {
      const finishedIso = new Date().toISOString();
      swipeInfo.gen_finished = finishedIso;
    }

    // 仅当用户当前正停在该 swipe 槽位上时，同步顶层字段并刷新 DOM
    if (msg.swipe_id !== task.swipeIndex) {
      if (isFinal) {
        refreshSwipeUI(ctx, task.targetMesId);
      }
      return;
    }

    msg.mes = displayText;
    msg.extra = msg.extra || {};
    if (task.reasoning) {
      msg.extra.reasoning = task.reasoning;
      if (reasoningDuration !== null) {
        msg.extra.reasoning_duration = reasoningDuration;
      }
    }
    if (isFinal) {
      msg.gen_finished = new Date().toISOString();
    }

    const $mes = $(`#chat .mes[mesid="${task.targetMesId}"]`);
    if (!$mes.length) return;

    if (isFinal) {
      try {
        ctx.updateMessageBlock(task.targetMesId, msg, { rerenderMessage: true });
      } catch (err) {
        console.warn(LOG, 'updateMessageBlock 失败，回退手动渲染', err);
        $mes.find('.mes_text').html(ctx.messageFormatting(displayText, task.chName, false, false, task.targetMesId));
      }
      if (task.reasoning) {
        try {
          ctx.updateReasoningUI(task.targetMesId);
        } catch (_) {
          // 忽略
        }
      }
      refreshSwipeUI(ctx, task.targetMesId);
    } else {
      const html = ctx.messageFormatting(displayText, task.chName, false, false, task.targetMesId);
      $mes.find('.mes_text').html(html);
      if (task.reasoning) {
        try {
          ctx.updateReasoningUI?.(task.targetMesId);
        } catch (_) {
          // 忽略
        }
      }
    }
  }

  function scheduleStreamRender(task) {
    if (!isTaskVisibleInDom(task)) return;
    const now = Date.now();
    const elapsed = now - task.lastRenderAt;
    if (elapsed >= STREAM_RENDER_INTERVAL_MS) {
      task.lastRenderAt = now;
      applyTaskProgressToLiveChat(task, { isFinal: false });
      return;
    }
    if (task.renderTimer !== null) return;
    task.renderTimer = UI_WINDOW.setTimeout(() => {
      task.renderTimer = null;
      if (task.status !== 'streaming') return;
      task.lastRenderAt = Date.now();
      applyTaskProgressToLiveChat(task, { isFinal: false });
    }, STREAM_RENDER_INTERVAL_MS - elapsed);
  }

  function clearTaskRenderTimer(task) {
    if (task.renderTimer !== null) {
      UI_WINDOW.clearTimeout(task.renderTimer);
      task.renderTimer = null;
    }
  }

  // ==================== 后台落盘（当前聊天 vs 非当前聊天） ====================

  async function persistTaskResult(task, finalText, finalReasoning, { wasStopped = false } = {}) {
    task.status = 'saving';
    task.text = finalText;
    if (finalReasoning) {
      task.reasoning = finalReasoning;
      if (task.reasoningStartedAt && !task.reasoningFinishedAt) {
        task.reasoningFinishedAt = Date.now();
      }
    }

    const finishedIso = new Date().toISOString();
    const reasoningDuration =
      task.reasoning && task.reasoningStartedAt
        ? (task.reasoningFinishedAt || Date.now()) - task.reasoningStartedAt
        : null;

    await enqueueWrite(task.chatKey, async () => {
      // 若此时另一个并发任务正处于几十毫秒的 prompt 准备窗口（chat[] 临时弹出），先等其恢复再落盘
      if (isPreppingPrompt()) {
        await prepChain;
      }
      const ctx = getContext();

      // 情况 1：落盘时仍在目标聊天且目标楼层仍在内存中 -> 直接更新内存并调用原生 saveChat()
      if (computeCurrentChatKey() === task.chatKey && ctx.chat?.[task.targetMesId]) {
        applyTaskProgressToLiveChat(task, { isFinal: true });
        await ctx.saveChat();
        if (!wasStopped) {
          try {
            await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, task.targetMesId);
          } catch (_) {
            // 忽略扩展回调异常
          }
        }
        return;
      }

      // 情况 2：已切到别的分支/角色卡，或正处于 clearChat 切换窗口 -> 通过 /api/chats/get + /api/chats/save 静默合并落盘
      try {
        const cleanFileName = normalizeFileName(task.fileName);
        let saved = false;

        for (let attempt = 0; attempt < 2 && !saved; attempt++) {
          const getRes = await UI_WINDOW.fetch('/api/chats/get', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify({
              ch_name: task.chName,
              file_name: cleanFileName,
              avatar_url: task.avatarUrl,
            }),
            cache: 'no-cache',
          });

          if (!getRes.ok) {
            throw new Error(`/api/chats/get failed: ${getRes.status}`);
          }

          const rawChat = await getRes.json();
          if (!Array.isArray(rawChat) || rawChat.length === 0) {
            throw new Error('目标聊天文件为空或格式异常');
          }

          const header = rawChat[0];
          const messages = rawChat.slice(1);
          let msg = messages[task.targetMesId];

          if (!msg) {
            // 兜底：若目标楼层意外不存在，则追加到末尾
            msg = {
              name: task.chName,
              is_user: false,
              is_system: false,
              send_date: ctx.humanizedDateTime(),
              mes: finalText,
              gen_started: new Date(task.startedAt).toISOString(),
              gen_finished: finishedIso,
              swipe_id: 0,
              swipes: [finalText],
              swipe_info: [
                {
                  send_date: ctx.humanizedDateTime(),
                  gen_started: new Date(task.startedAt).toISOString(),
                  gen_finished: finishedIso,
                  extra: {},
                },
              ],
              extra: {},
            };
            messages.push(msg);
            task.swipeIndex = 0;
          }

          ensureMessageSwipesInitialized(msg);
          while (msg.swipes.length <= task.swipeIndex) {
            msg.swipes.push('');
          }
          while (msg.swipe_info.length <= task.swipeIndex) {
            msg.swipe_info.push({ extra: {} });
          }

          msg.swipes[task.swipeIndex] = finalText;
          const swipeInfo = msg.swipe_info[task.swipeIndex] || (msg.swipe_info[task.swipeIndex] = {});
          swipeInfo.gen_finished = finishedIso;
          swipeInfo.extra = swipeInfo.extra || {};
          if (task.reasoning) {
            swipeInfo.extra.reasoning = task.reasoning;
            if (reasoningDuration !== null) {
              swipeInfo.extra.reasoning_duration = reasoningDuration;
            }
          }

          if (msg.swipe_id === task.swipeIndex) {
            msg.mes = finalText;
            msg.gen_finished = finishedIso;
            msg.extra = msg.extra || {};
            if (task.reasoning) {
              msg.extra.reasoning = task.reasoning;
              if (reasoningDuration !== null) {
                msg.extra.reasoning_duration = reasoningDuration;
              }
            }
          }

          const saveRes = await UI_WINDOW.fetch('/api/chats/save', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify({
              ch_name: task.chName,
              file_name: cleanFileName,
              avatar_url: task.avatarUrl,
              chat: [header, ...messages],
              force: false,
            }),
            cache: 'no-cache',
          });

          if (saveRes.ok) {
            saved = true;
          } else if (saveRes.status === 400 && attempt === 0) {
            // 可能与原生防抖保存发生 integrity 竞态，重新拉取合并再试一次
            continue;
          } else {
            throw new Error(`/api/chats/save failed: ${saveRes.status}`);
          }
        }

        // 若后台落盘期间用户刚好切回了原聊天，同步刷新当前内存与 DOM
        if (computeCurrentChatKey() === task.chatKey) {
          applyTaskProgressToLiveChat(task, { isFinal: true });
        } else if (!wasStopped) {
          // 切走状态下完成：弹出可点击直达的通知
          showCompletionToast(task);
        }
      } catch (err) {
        console.error(LOG, '后台落盘失败:', err);
        toastr.error(`后台写入 ${task.chName} 失败：${err?.message || err}`, '后台生成');
      }
    });
  }

  function showCompletionToast(task) {
    const shortFile = task.fileName.length > 26 ? `${task.fileName.slice(0, 26)}…` : task.fileName;
    const modeLabel =
      task.mode === 'swipe' ? `Swipe #${task.swipeIndex + 1}` : task.mode === 'regenerate' ? '重生成' : '回复';
    const toast = toastr.success(
      `「${escapeHtml(task.chName)}」的后台${modeLabel}已完成（点击直达）<br><small style="opacity:0.75">${escapeHtml(shortFile)}</small>`,
      '后台生成',
      {
        timeOut: 6000,
        onclick: () => {
          jumpToTask(task);
        },
      },
    );
    return toast;
  }

  // ==================== 跳转与中止 ====================

  async function jumpToTask(task) {
    if (!task) return;
    const ctx = getContext();
    if (isNativeBusy()) {
      toastr.info('当前有原生生成正在进行，请稍后再跳转', '后台生成');
      return;
    }

    const charIdx = ctx.characters.findIndex(c => c && c.avatar === task.avatarUrl);
    if (charIdx === -1) {
      toastr.warning(`未找到角色「${task.chName}」`, '后台生成');
      return;
    }

    if (ctx.groupId || String(ctx.characterId) !== String(charIdx)) {
      await ctx.selectCharacterById(charIdx, { switchMenu: false });
    }

    const nowCtx = getContext();
    const nowFile = getCurrentChatFileName(nowCtx);
    const targetFile = normalizeFileName(task.fileName);
    if (targetFile && nowFile !== targetFile) {
      await nowCtx.openCharacterChat(targetFile);
    }

    markRecentReadForChat(task.chatKey);
    panelExpanded = false;
    renderCapsule();
  }

  function stopTaskById(generationId) {
    const task = tasks.get(generationId);
    if (!task) return;
    task.status = 'stopped';
    clearTaskRenderTimer(task);
    try {
      stopGenerationById(generationId);
    } catch (err) {
      console.warn(LOG, 'stopGenerationById 失败:', err);
    }
    notifyBridgeState(task.chatKey);
    renderCapsule();
  }

  function stopTasksForChat(chatKey) {
    const list = getActiveTasksForChat(chatKey);
    for (const task of list) {
      stopTaskById(task.id);
    }
  }

  function stopAllTasks() {
    for (const task of getActiveTasks()) {
      stopTaskById(task.id);
    }
  }

  // ==================== 核心：发起后台发送 & 后台 Swipe ====================

  function waitForGenerationStarted(generationId, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = UI_WINDOW.setTimeout(() => {
        if (settled) return;
        settled = true;
        stopper?.stop?.();
        reject(new Error('等待生成启动超时'));
      }, timeoutMs);

      const stopper = eventOn(iframe_events.GENERATION_STARTED, startedId => {
        if (startedId !== generationId || settled) return;
        settled = true;
        UI_WINDOW.clearTimeout(timer);
        stopper?.stop?.();
        resolve();
      });
    });
  }

  function rerenderMessageInPlace(ctx, mesId, msg, { scroll = false } = {}) {
    let rerenderedViaAddOne = false;
    try {
      ctx.addOneMessage(msg, { type: "swipe", forceId: mesId, scroll, showSwipes: true });
      rerenderedViaAddOne = true;
    } catch (_) {
      // 回退
    }
    if (!rerenderedViaAddOne) {
      try {
        ctx.updateMessageBlock?.(mesId, msg, { rerenderMessage: true });
      } catch (_) {
        $(`#chat .mes[mesid="${mesId}"] .mes_text`).html("...");
      }
    }
    try {
      ctx.updateReasoningUI?.(mesId, { reset: true });
    } catch (_) {
      // 忽略
    }
    refreshSwipeUI(ctx, mesId);
  }

  /**
   * 统一后台生成引擎：send / regenerate / swipe 三种入口全部走同一套算法：
   * 1. 若有前置 prompt 准备窗口正在执行，先等待其恢复 chat[]
   * 2. 同步把占位 AI 楼层 / 新 Swipe 槽位写入 chat[] 并刷新 DOM，同时立即注册任务
   * 3. 统一在 serializePrep 中临时弹出末尾 AI（及其前一条纯用户消息）组装 Prompt 并等待 js_generation_started
   * 4. 恢复 chat[] 后异步落盘占位，交由 finalizeGenerationPromise 接管流式与最终写回
   */
  async function startBackgroundTask({ mode, userText = "", mesId = -1 }) {
    if (isPreppingPrompt()) {
      await prepChain;
    }
    if (!isSingleCharChatReady()) return;

    const ctx = getContext();
    const ch = ctx.characters[ctx.characterId];
    const fileName = getCurrentChatFileName(ctx);
    if (!fileName) {
      if (mode === "send") {
        toastr.warning("当前聊天尚未初始化文件，无法后台发送", "后台生成");
      }
      return;
    }

    const chatKey = makeChatKey(ch.avatar, fileName);
    const chatArr = ctx.chat;
    if (!Array.isArray(chatArr)) return;

    // 入口态复核（等待 prepChain 后再次校验）
    if (mode === "regenerate") {
      if (isChatBusy(chatKey) || isNativeBusy() || isSendStarting) return;
      const lastIdx = chatArr.length - 1;
      const lastMsg = lastIdx >= 0 ? chatArr[lastIdx] : null;
      if (lastMsg && !lastMsg.is_user && $(`.mes[mesid="${lastIdx}"] .mes_edit_done:visible`).length > 0) {
        toastr.warning("请先完成消息编辑再重新生成。", "后台生成");
        return;
      }
      if (!lastMsg || lastMsg.is_user) {
        mode = "send";
        userText = "";
      } else {
        mesId = lastIdx;
      }
    } else if (mode === "swipe") {
      const latestMesId = getInterceptableLastSwipeMesId();
      if (latestMesId === -1) return;
      mesId = latestMesId;
    }

    const hasUserText = mode === "send" && Boolean(String(userText ?? "").trim());
    const startedAt = Date.now();
    const useStream = isStreamingEnabled();
    const generationId = `bg_${mode}_${ctx.uuidv4()}`;
    const $ta = $("#send_textarea");

    let targetMesId = -1;
    let swipeIndex = 0;

    // 阶段 1：同步更新 chat[] 与 DOM（所有模式完成后，ctx.chat[targetMesId] 都是末尾目标 AI 楼层）
    if (mode === "send") {
      if (isSendStarting) return;
      isSendStarting = true;

      if (hasUserText) {
        $ta.val("");
        $ta[0]?.dispatchEvent(new UI_WINDOW.Event("input", { bubbles: true }));

        const userMsg = buildUserMessage(ctx, userText);
        chatArr.push(userMsg);
        const userMesId = chatArr.length - 1;
        ctx.addOneMessage(userMsg, { forceId: userMesId, scroll: true });
        try {
          ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SENT, userMesId);
        } catch (_) {
          // 忽略
        }
      }

      const aiMsg = buildAiPlaceholder(ctx, ch, startedAt);
      chatArr.push(aiMsg);
      targetMesId = chatArr.length - 1;
      swipeIndex = 0;
      ctx.addOneMessage(aiMsg, { forceId: targetMesId, scroll: true });
      refreshSwipeUI(ctx, targetMesId);
      ctx.scrollChatToBottom?.();
    } else if (mode === "regenerate") {
      const freshAiMsg = buildAiPlaceholder(ctx, ch, startedAt);
      chatArr[mesId] = freshAiMsg;
      targetMesId = mesId;
      swipeIndex = 0;
      rerenderMessageInPlace(ctx, targetMesId, freshAiMsg, { scroll: true });
    } else if (mode === "swipe") {
      const msg = chatArr[mesId];
      if (!msg || msg.is_user || msg.is_system) return;
      ensureMessageSwipesInitialized(msg);

      const newSwipeIndex = msg.swipes.length;
      const sendDate = ctx.humanizedDateTime();
      const genStarted = new Date(startedAt).toISOString();
      msg.swipes.push("...");
      msg.swipe_info.push({
        send_date: sendDate,
        gen_started: genStarted,
        gen_finished: null,
        extra: {
          api: ctx.mainApi,
          model: ctx.getChatCompletionModel?.() || "",
        },
      });
      msg.swipe_id = newSwipeIndex;
      msg.mes = "...";
      msg.gen_started = genStarted;
      msg.gen_finished = null;
      msg.extra = {
        api: ctx.mainApi,
        model: ctx.getChatCompletionModel?.() || "",
      };

      targetMesId = mesId;
      swipeIndex = newSwipeIndex;
      rerenderMessageInPlace(ctx, targetMesId, msg, { scroll: false });
    }

    // 阶段 2：同步注册任务并通知状态
    const task = {
      id: generationId,
      mode,
      chatKey,
      avatarUrl: ch.avatar,
      chName: ch.name,
      fileName,
      targetMesId,
      swipeIndex,
      startedAt,
      text: "",
      reasoning: "",
      reasoningStartedAt: null,
      reasoningFinishedAt: null,
      status: "preparing",
      lastRenderAt: 0,
      renderTimer: null,
      userText: hasUserText ? userText : "",
    };

    tasks.set(generationId, task);
    if (mode === "send") {
      isSendStarting = false;
    }
    notifyBridgeState(chatKey);
    renderCapsule();

    // 阶段 3：统一串行组装 Prompt（几十毫秒），然后立刻放行
    let genPromise;
    try {
      await serializePrep(async () => {
        const nowCtx = getContext();
        const liveChat = nowCtx.chat;

        if (computeCurrentChatKey() !== chatKey || !Array.isArray(liveChat) || liveChat.length - 1 !== targetMesId) {
          throw new Error("聊天已切换或楼层变化，取消本次生成");
        }

        const poppedAi = liveChat.pop();
        let poppedUser = null;
        let promptUserInput = "";
        let stripEmptyTrailingUser = false;

        const prevMsg = liveChat[liveChat.length - 1];
        if (prevMsg && prevMsg.is_user && !prevMsg.is_system && !prevMsg.extra?.image) {
          poppedUser = liveChat.pop();
          promptUserInput = poppedUser.mes || "";
        } else if (mode === "send" && !hasUserText) {
          const sendIfEmpty = String(nowCtx.chatCompletionSettings?.send_if_empty ?? "").trim();
          promptUserInput = sendIfEmpty;
          stripEmptyTrailingUser = !sendIfEmpty;
        } else {
          stripEmptyTrailingUser = true;
        }

        let afterDataListener = null;
        if (stripEmptyTrailingUser) {
          afterDataListener = data => {
            if (Array.isArray(data?.prompt) && data.prompt.length > 0) {
              const lastP = data.prompt[data.prompt.length - 1];
              if (lastP && lastP.role === "user" && lastP.content === "") {
                data.prompt.pop();
              }
            }
          };
          nowCtx.eventSource.once(nowCtx.eventTypes.GENERATE_AFTER_DATA, afterDataListener);
        }

        try {
          const startedPromise = waitForGenerationStarted(generationId);
          genPromise = generate({
            generation_id: generationId,
            user_input: promptUserInput,
            should_stream: useStream,
            should_silence: true,
            should_return_reasoning: true,
          });

          await Promise.race([
            startedPromise,
            genPromise.then(
              () => {},
              err => {
                throw err;
              },
            ),
          ]);
        } finally {
          if (afterDataListener) {
            nowCtx.eventSource.removeListener(nowCtx.eventTypes.GENERATE_AFTER_DATA, afterDataListener);
          }
          if (computeCurrentChatKey() === chatKey && nowCtx.chat === liveChat) {
            if (poppedUser) liveChat.push(poppedUser);
            if (poppedAi) liveChat.push(poppedAi);
          }
        }

        if (task.status === "preparing") {
          task.status = "streaming";
        }
      });
    } catch (err) {
      console.error(LOG, `后台 ${mode} 启动失败:`, err);
      tasks.delete(generationId);
      // 若 Swipe 尚未开始就失败，回滚刚预留的空 "..." 槽位，避免残留空 Swipe
      if (mode === "swipe" && computeCurrentChatKey() === chatKey) {
        const curMsg = getContext().chat?.[targetMesId];
        if (curMsg && Array.isArray(curMsg.swipes) && curMsg.swipes.length > 1 && curMsg.swipes[swipeIndex] === "...") {
          curMsg.swipes.splice(swipeIndex, 1);
          if (Array.isArray(curMsg.swipe_info)) curMsg.swipe_info.splice(swipeIndex, 1);
          curMsg.swipe_id = Math.min(curMsg.swipe_id, curMsg.swipes.length - 1);
          curMsg.mes = curMsg.swipes[curMsg.swipe_id] ?? "";
          rerenderMessageInPlace(getContext(), targetMesId, curMsg, { scroll: false });
        }
      }
      notifyBridgeState(chatKey);
      renderCapsule();
      toastr.error(`后台生成启动失败：${err?.message || err}`, "后台生成");
      return;
    }

    notifyBridgeState(chatKey);
    renderCapsule();

    // 阶段 4：异步落盘占位，并接管生成完成与写回
    enqueueWrite(chatKey, async () => {
      if (isPreppingPrompt()) {
        await prepChain;
      }
      if (computeCurrentChatKey() === chatKey) {
        await getContext().saveChat();
      }
    });

    finalizeGenerationPromise(task, genPromise);
  }

  function launchBackgroundSend(userText) {
    return startBackgroundTask({ mode: "send", userText });
  }

  function launchBackgroundSwipe(mesId) {
    return startBackgroundTask({ mode: "swipe", mesId });
  }

  function launchBackgroundRegenerate() {
    return startBackgroundTask({ mode: "regenerate" });
  }

  function finalizeGenerationPromise(task, genPromise) {
    Promise.resolve(genPromise)
      .then(async result => {
        clearTaskRenderTimer(task);
        const wasStopped = task.status === 'stopped';

        let finalText = '';
        let finalReasoning = task.reasoning || '';

        if (typeof result === 'string') {
          finalText = result;
        } else if (result && typeof result === 'object') {
          finalText = result.content ?? task.text ?? '';
          if (result.reasoning) {
            finalReasoning = result.reasoning;
          }
        } else {
          finalText = task.text || '';
        }

        // 若被手动中止且已有部分流式文本，保留已生成内容；否则保持当前文本
        if (wasStopped && !finalText && task.text) {
          finalText = task.text;
        }

        await persistTaskResult(task, finalText, finalReasoning, { wasStopped });
        task.status = wasStopped ? 'stopped' : 'done';
        recordRecentTask(task, task.status);
      })
      .catch(async err => {
        clearTaskRenderTimer(task);
        const wasStopped = task.status === 'stopped';
        if (wasStopped) {
          // 中止导致的 abort：若已有流式内容则落盘保留
          if (task.text) {
            await persistTaskResult(task, task.text, task.reasoning || '', { wasStopped: true });
          }
          recordRecentTask(task, 'stopped');
          return;
        }
        task.status = 'error';
        recordRecentTask(task, 'error', String(err?.message || err));
        console.error(LOG, `任务 ${task.id} 失败:`, err);
        toastr.error(`「${task.chName}」后台生成出错：${err?.message || err}`, '后台生成');
      })
      .finally(() => {
        tasks.delete(task.id);
        notifyBridgeState(task.chatKey);
        renderCapsule();
      });
  }

  // ==================== 监听酒馆助手流式事件 ====================

  function bindGenerationEvents() {
    eventStoppers.push(
      eventOn(iframe_events.STREAM_TOKEN_RECEIVED_FULLY, (fullText, generationId) => {
        const task = tasks.get(generationId);
        if (!task || task.status === 'stopped') return;
        if (task.reasoningStartedAt && !task.reasoningFinishedAt && fullText) {
          task.reasoningFinishedAt = Date.now();
        }
        task.text = fullText;
        scheduleStreamRender(task);
      }),
    );

    // 监听思考过程流式事件（酒馆助手发出 js_reasoning_token_received_fully）
    eventStoppers.push(
      eventOn('js_reasoning_token_received_fully', (fullReasoning, generationId) => {
        const task = tasks.get(generationId);
        if (!task || task.status === 'stopped' || !fullReasoning) return;
        if (!task.reasoningStartedAt) {
          task.reasoningStartedAt = Date.now();
        }
        task.reasoning = fullReasoning;
        scheduleStreamRender(task);
      }),
    );

    if (tavern_events.MESSAGE_SWIPED) {
      eventStoppers.push(
        eventOn(tavern_events.MESSAGE_SWIPED, swipedMesId => {
          const currentKey = computeCurrentChatKey();
          const activeHere = getActiveTasksForChat(currentKey);
          for (const task of activeHere) {
            if (task.targetMesId === Number(swipedMesId) && task.status === 'streaming') {
              applyTaskProgressToLiveChat(task, { isFinal: false });
            }
          }
        }),
      );
    }

    eventStoppers.push(
      eventOn(tavern_events.CHAT_CHANGED, () => {
        const currentKey = computeCurrentChatKey();
        markRecentReadForChat(currentKey);
        notifyBridgeState(currentKey);
        renderCapsule();

        // 若切回了有正在进行后台任务的聊天，立刻把当前进度重挂到 DOM
        const activeHere = getActiveTasksForChat(currentKey);
        if (activeHere.length > 0) {
          UI_WINDOW.setTimeout(() => {
            for (const task of activeHere) {
              if (task.status === 'streaming') {
                applyTaskProgressToLiveChat(task, { isFinal: false });
              }
            }
            refreshSwipeUI(getContext());
          }, 80);
        }
      }),
    );
  }

  // ==================== 白名单交互拦截（发送 + 末尾新 Swipe） ====================

  function shouldInterceptSend({ allowEmpty = false } = {}) {
    if (isSendStarting) return false;
    if (!isSingleCharChatReady()) return false;
    if (isPopupOpen()) return false;
    if (isNativeBusy()) return false;
    // 若当前聊天尚未初始化文件，放行走原生以创建聊天文件
    const ctx = getContext();
    if (!getCurrentChatFileName(ctx)) return false;
    // 有待发送附件时放行走原生，避免丢弃附件
    if (hasPendingFileAttachment()) return false;
    // 若当前聊天已有后台任务，放行给 message-queue 拦截入队
    if (isChatBusy(computeCurrentChatKey())) return false;

    const text = String($('#send_textarea').val() ?? '');
    // 空输入且开启了 continue_on_send 且末尾为 AI 消息时，原生语义是 Continue，白名单不接管
    if (isContinueOnSendCondition(ctx, text)) return false;
    if (!allowEmpty && !text.trim()) return false;
    // 斜杠命令放行走原生
    if (text.trimStart().startsWith('/')) return false;
    return true;
  }

  function shouldInterceptRegenerate() {
    if (isSendStarting) return false;
    if (!isSingleCharChatReady()) return false;
    if (isPopupOpen()) return false;
    if (isNativeBusy()) return false;
    const ctx = getContext();
    if (!getCurrentChatFileName(ctx)) return false;
    return true;
  }

  async function handleCtrlEnterRegenerate() {
    const ctx = getContext();
    const skipConfirm = ctx.accountStorage?.getItem?.('RegenerateWithCtrlEnter') === 'true';
    if (!skipConfirm && ctx.Popup?.show?.confirm) {
      let dontAskAgain = false;
      const confirmed = await ctx.Popup.show.confirm(
        'Regenerate Message',
        'Are you sure you want to regenerate the latest message?',
        {
          customInputs: [{ id: 'regenerateWithCtrlEnter', label: "Don't ask again" }],
          onClose: popup => {
            dontAskAgain = Boolean(popup?.inputResults?.get?.('regenerateWithCtrlEnter') ?? false);
          },
        },
      );
      if (!confirmed) return;
      if (dontAskAgain) {
        ctx.accountStorage?.setItem?.('RegenerateWithCtrlEnter', 'true');
      }
    }
    launchBackgroundRegenerate();
  }

  function diagnoseSwipeIntercept() {
    const ctx = getContext();
    const mesId = Array.isArray(ctx.chat) ? ctx.chat.length - 1 : -1;
    const msg = mesId >= 0 ? ctx.chat[mesId] : null;
    const swipesLen = Array.isArray(msg?.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
    const curSwipeId = typeof msg?.swipe_id === 'number' ? msg.swipe_id : 0;
    return {
      singleReady: isSingleCharChatReady(),
      popupOpen: isPopupOpen(),
      nativeBusy: isNativeBusy(),
      prepping: isPreppingPrompt(),
      chatLen: ctx.chat?.length ?? 0,
      mesId,
      isUser: msg?.is_user,
      isSystem: msg?.is_system,
      tainted: ctx.chatMetadata?.tainted,
      curSwipeId,
      swipesLen,
      domLastMesId: $('#chat .mes.last_mes').attr('mesid'),
      activeTag: UI_DOC.activeElement?.tagName,
      taValLen: String($('#send_textarea').val() ?? '').length,
      charPopupVis: $('#character_popup').is(':visible'),
      chatPopupVis: $('#shadow_select_chat_popup').is(':visible'),
      tasksCount: getActiveTasks().length,
    };
  }

  function hasExistingNextSwipe() {
    const ctx = getContext();
    if (!Array.isArray(ctx.chat) || ctx.chat.length === 0) return false;
    const msg = ctx.chat[ctx.chat.length - 1];
    if (!msg || msg.is_user || msg.is_system) return false;
    const swipesLen = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
    const curSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
    return curSwipeId < swipesLen - 1;
  }

  function getInterceptableLastSwipeMesId() {
    if (!isSingleCharChatReady() || isPopupOpen() || isNativeBusy()) return -1;
    const ctx = getContext();
    if (!Array.isArray(ctx.chat) || ctx.chat.length === 0) return -1;
    const mesId = ctx.chat.length - 1;
    const msg = ctx.chat[mesId];
    if (!msg || msg.is_user || msg.is_system) return -1;
    // 首条未污染开场白右滑是循环切换备选开场白，不触发新生成，放行走原生
    if (mesId === 0 && !ctx.chatMetadata?.tainted) return -1;

    const swipesLen = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
    const curSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
    // 仅在位于最后一个 Swipe（点右箭头会触发新生成）时拦截；已有 Swipe 之间翻页放行走原生
    if (curSwipeId < swipesLen - 1) return -1;
    return mesId;
  }

  function isInputElementFocused() {
    const active = UI_DOC.activeElement;
    if (!active) return false;
    const tag = active.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(active.isContentEditable);
  }

  function onDocumentKeyDown(e) {
    if (e.isComposing) return;

    // 1. Enter / Ctrl+Enter 发送与重生成（严格对齐 RossAscends-mods.js：Ctrl+Enter 不受 shouldSendOnEnter 限制）
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey) {
      if (e.ctrlKey) {
        // 正在编辑消息或思考过程时，Ctrl+Enter 是保存编辑，不拦截
        if ($('.mes_edit_done:visible, .mes_reasoning_edit_done:visible').length > 0) return;

        const text = String($('#send_textarea').val() ?? '');
        if (text.trim() !== '') {
          // 非空时 Ctrl+Enter 等同于发送（即使输入框未聚焦）
          if (!shouldInterceptSend({ allowEmpty: false })) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          launchBackgroundSend(text);
          return;
        }

        // 空输入时 Ctrl+Enter 是 Regenerate：当前聊天等待中禁止触发（不入队），空闲时走后台重生成
        if (isSingleCharChatReady() && !isPopupOpen() && !isNativeBusy()) {
          if (isChatBusy(computeCurrentChatKey())) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
          }
          if (shouldInterceptRegenerate()) {
            e.preventDefault();
            e.stopImmediatePropagation();
            handleCtrlEnterRegenerate();
            return;
          }
        }
        return;
      }

      if (!shouldSendOnEnter()) return;

      const taEl = UI_DOC.getElementById('send_textarea');
      if (!taEl || UI_DOC.activeElement !== taEl) return;
      // 原生在 send_textarea 聚焦时，空输入按 Enter 也会触发 sendTextareaMessage()（Continue 情况已在 shouldInterceptSend 排除）
      if (!shouldInterceptSend({ allowEmpty: true })) return;

      const text = String($(taEl).val() ?? '');
      e.preventDefault();
      e.stopImmediatePropagation();
      launchBackgroundSend(text);
      return;
    }

    // 2. 键盘左右箭头（在 prompt 组装的 ~30ms 窗口内延迟执行，防止原生 swipe() 读到临时 pop 后的 chat[] 导致 swipeState 卡死）
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (isInputElementFocused()) return;
      if (String($('#send_textarea').val() ?? '') !== '') return;
      if ($('#character_popup').is(':visible')) return;
      if ($('#shadow_select_chat_popup').is(':visible')) return;
      if (UI_DOC.body.classList.contains('nGY2_body_scrollbar')) return;

      if (isPreppingPrompt()) {
        const key = e.key;
        const originChatKey = computeCurrentChatKey();
        e.preventDefault();
        e.stopImmediatePropagation();
        prepChain.finally(() => {
          if (destroyed || computeCurrentChatKey() !== originChatKey) return;
          if (key === 'ArrowRight') {
            const mesId = getInterceptableLastSwipeMesId();
            if (mesId !== -1) {
              launchBackgroundSwipe(mesId);
            } else if (hasExistingNextSwipe()) {
              ignoreSyntheticSwipeRightUntil = Date.now() + 200;
              $('.swipe_right:last').trigger('click');
            } else {
              console.warn(LOG, '[诊断] prep 后 ArrowRight 既未拦截也无下一条已有 Swipe:', diagnoseSwipeIntercept());
            }
          } else {
            $('.swipe_left:last').trigger('click');
          }
        });
        return;
      }

      if (e.key === 'ArrowRight') {
        const mesId = getInterceptableLastSwipeMesId();
        if (mesId === -1) {
          if (hasExistingNextSwipe()) {
            ignoreSyntheticSwipeRightUntil = Date.now() + 200;
          } else {
            console.warn(LOG, '[诊断] ArrowRight 未拦截:', diagnoseSwipeIntercept());
          }
          return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();
        launchBackgroundSwipe(mesId);
      }
    }
  }

  function onDocumentClickCapture(e) {
    const target = e.target;
    const targetEl = target instanceof UI_WINDOW.Element ? target : target?.parentElement;
    if (!targetEl) return;

    // 1. 拦截正常发送按钮（#send_but），支持带文本发送与空输入触发 AI 回复
    const sendBtn = targetEl.closest('#send_but');
    if (sendBtn) {
      if (!shouldInterceptSend({ allowEmpty: true })) return;
      const text = String($('#send_textarea').val() ?? '');
      e.preventDefault();
      e.stopImmediatePropagation();
      launchBackgroundSend(text);
      return;
    }

    // 3. 拦截选项菜单的「重新生成」（#option_regenerate）：等待中直接禁止，空闲时走后台重生成（绝不入队）
    const regenBtn = targetEl.closest('#option_regenerate');
    if (regenBtn) {
      if (isSingleCharChatReady() && !isPopupOpen() && !isNativeBusy()) {
        if (isChatBusy(computeCurrentChatKey())) {
          e.preventDefault();
          e.stopImmediatePropagation();
          $('#options').hide();
          return;
        }
        if (shouldInterceptRegenerate()) {
          e.preventDefault();
          e.stopImmediatePropagation();
          $('#options').hide();
          launchBackgroundRegenerate();
          return;
        }
      }
    }

    // .last_mes .swipe_right / .swipe_left 已由 bindPrioritySwipeHandlers 在 jQuery 队列最前端统一接管
  }

  /**
   * 将本插件的 .last_mes .swipe_right / .swipe_left jQuery 委托处理器插到 $(UI_DOC) 事件队列最前端，
   * 确保无论是真实鼠标点击还是 RossAscends-mods.js 的 $('.swipe_right:last').trigger('click')，
   * 都在 SillyTavern 原生 swipe() 之前先经过我们判断，彻底杜绝原生 swipe() 先跑把 swipeState / is_send_press 锁死。
   */
  function bindPrioritySwipeHandlers() {
    const $doc = $(UI_DOC);
    $doc.off('.bgGenSwipe');

    const handleSwipeRight = function (e) {
      if (!e.isTrusted && Date.now() < ignoreSyntheticSwipeRightUntil) {
        return;
      }
      if (isPreppingPrompt()) {
        const originChatKey = computeCurrentChatKey();
        e.preventDefault();
        e.stopImmediatePropagation();
        prepChain.finally(() => {
          if (destroyed || computeCurrentChatKey() !== originChatKey) return;
          const mesId = getInterceptableLastSwipeMesId();
          if (mesId !== -1) {
            launchBackgroundSwipe(mesId);
          } else if (hasExistingNextSwipe()) {
            ignoreSyntheticSwipeRightUntil = Date.now() + 250;
            $('.swipe_right:last').trigger('click');
          }
        });
        return;
      }

      const mesEl = this.closest('.mes');
      if (!mesEl) return;
      const mesId = Number(mesEl.getAttribute('mesid'));
      const interceptableId = getInterceptableLastSwipeMesId();

      if (interceptableId !== -1 && mesId === interceptableId) {
        e.preventDefault();
        e.stopImmediatePropagation();
        launchBackgroundSwipe(mesId);
        return;
      }

      // 放行翻到下一条已有 Swipe（例如 2/3 -> 3/3），短暂屏蔽紧随其后的 jQuery 尾部原生 elem.click()
      if (hasExistingNextSwipe()) {
        ignoreSyntheticSwipeRightUntil = Date.now() + 250;
      }
    };

    const handleSwipeLeft = function (e) {
      if (!isPreppingPrompt()) return;
      const originChatKey = computeCurrentChatKey();
      e.preventDefault();
      e.stopImmediatePropagation();
      prepChain.finally(() => {
        if (destroyed || computeCurrentChatKey() !== originChatKey) return;
        $('.swipe_left:last').trigger('click');
      });
    };

    $doc.on('click.bgGenSwipe', '.last_mes .swipe_right', handleSwipeRight);
    $doc.on('click.bgGenSwipe', '.last_mes .swipe_left', handleSwipeLeft);

    // 将刚绑定的两个 bgGenSwipe 委托挪到 click 队列最前面（早于 script.js L11146）
    try {
      const jq = UI_WINDOW.jQuery || $;
      const clickEvents = jq?._data?.(UI_DOC, 'events')?.click;
      if (Array.isArray(clickEvents) && clickEvents.length >= 2) {
        const ours = [];
        for (let i = clickEvents.length - 1; i >= 0; i--) {
          if (clickEvents[i]?.namespace === 'bgGenSwipe') {
            ours.unshift(clickEvents.splice(i, 1)[0]);
          }
        }
        if (ours.length > 0) {
          clickEvents.unshift(...ours);
        }
      }
    } catch (err) {
      console.warn(LOG, '提升 swipe 处理器优先级失败，使用捕获兜底:', err);
    }
  }

  function unbindPrioritySwipeHandlers() {
    $(UI_DOC).off('.bgGenSwipe');
  }

  // ==================== UI：独立停止按钮 + 后台任务胶囊 ====================

  function injectStyle() {
    if (UI_DOC.getElementById(STYLE_ID)) return;
    const style = UI_DOC.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      /* 当前聊天有后台任务时，隐藏原生发送按钮并显示本插件的独立停止按钮（不碰原生 data-generating） */
      body[data-bg-generating="true"] #send_but {
        display: none !important;
      }
      #rightSendForm > #${STOP_BTN_ID} {
        display: none;
        align-items: center;
        justify-content: center;
        width: var(--bottomFormBlockSize);
        height: var(--bottomFormBlockSize);
        margin: 0;
        padding-right: 2px;
        border: none;
        cursor: pointer;
        color: inherit;
        opacity: 0.7;
        transition: opacity var(--animation-duration-2x);
        order: 2;
      }
      #rightSendForm > #${STOP_BTN_ID}:hover {
        opacity: 1;
        filter: brightness(1.2);
      }
      body[data-bg-generating="true"] #rightSendForm > #${STOP_BTN_ID} {
        display: flex;
      }
      body[data-generating="true"] #rightSendForm > #${STOP_BTN_ID} {
        display: none !important;
      }

      /* 后台任务悬浮胶囊（常驻可见；空闲时低存在感，有任务或未读完成时高亮） */
      #${CAPSULE_ID} {
        position: fixed;
        right: 14px;
        bottom: 72px;
        z-index: 9990;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 6px;
        font-family: inherit;
        pointer-events: none;
      }
      #${CAPSULE_ID} .bg-pill {
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 28px;
        padding: 0 10px;
        border-radius: 999px;
        border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.2));
        background: var(--SmartThemeBlurTintColor, rgba(22, 22, 28, 0.88));
        color: var(--SmartThemeBodyColor, #eee);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32);
        backdrop-filter: blur(8px);
        user-select: none;
        opacity: 0.68;
        transition: opacity 0.18s ease, filter 0.18s ease, border-color 0.18s ease;
      }
      #${CAPSULE_ID}.bg-active .bg-pill,
      #${CAPSULE_ID}.bg-has-unread .bg-pill,
      #${CAPSULE_ID} .bg-pill:hover {
        opacity: 1;
      }
      #${CAPSULE_ID} .bg-pill:hover {
        filter: brightness(1.12);
      }
      #${CAPSULE_ID} .bg-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.42);
        flex-shrink: 0;
      }
      #${CAPSULE_ID}.bg-active .bg-dot {
        background: #4cd964;
        animation: bgGenPulse 1.4s infinite ease-in-out;
      }
      #${CAPSULE_ID}.bg-has-unread:not(.bg-active) .bg-dot {
        background: #4a90e2;
      }
      @keyframes bgGenPulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.4; transform: scale(0.8); }
      }
      #${PANEL_ID} {
        pointer-events: auto;
        width: 292px;
        max-height: 320px;
        display: none;
        flex-direction: column;
        gap: 6px;
        padding: 8px;
        border-radius: 10px;
        border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.2));
        background: var(--SmartThemeBlurTintColor, rgba(20, 20, 26, 0.94));
        color: var(--SmartThemeBodyColor, #eee);
        font-size: 12px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        backdrop-filter: blur(10px);
        box-sizing: border-box;
      }
      #${PANEL_ID}.bg-open {
        display: flex;
      }
      #${PANEL_ID} .bg-panel-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding-bottom: 4px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        font-weight: 600;
      }
      #${PANEL_ID} .bg-panel-title {
        display: inline-flex;
        align-items: baseline;
        gap: 6px;
        min-width: 0;
      }
      #${PANEL_ID} .bg-ver-tag {
        font-size: 10px;
        font-weight: 400;
        opacity: 0.55;
        font-family: monospace;
      }
      #${PANEL_ID} .bg-head-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      #${PANEL_ID} .bg-stop-all,
      #${PANEL_ID} .bg-clear-recent {
        padding: 2px 6px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
      }
      #${PANEL_ID} .bg-stop-all {
        border: 1px solid rgba(226, 85, 85, 0.45);
        color: #ff7b7b;
      }
      #${PANEL_ID} .bg-stop-all:hover {
        background: rgba(226, 85, 85, 0.16);
      }
      #${PANEL_ID} .bg-clear-recent {
        border: 1px solid rgba(255, 255, 255, 0.22);
        color: inherit;
        opacity: 0.78;
      }
      #${PANEL_ID} .bg-clear-recent:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.1);
      }
      #${PANEL_ID} .bg-section-label {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 11px;
        opacity: 0.72;
        margin-top: 2px;
        flex-shrink: 0;
      }
      #${PANEL_ID} .bg-section-toggle {
        cursor: pointer;
        padding: 3px 4px;
        border-radius: 4px;
        user-select: none;
      }
      #${PANEL_ID} .bg-section-toggle:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.08);
      }
      #${PANEL_ID} .bg-empty-tip {
        padding: 8px 4px;
        font-size: 11px;
        opacity: 0.68;
        line-height: 1.45;
      }
      #${PANEL_ID} .bg-task-list {
        display: flex;
        flex-direction: column;
        gap: 5px;
        overflow-y: auto;
        min-height: 0;
      }
      #${PANEL_ID} .bg-active-list {
        flex-shrink: 0;
        max-height: 180px;
      }
      #${PANEL_ID} .bg-recent-list {
        flex: 1 1 auto;
        max-height: 150px;
      }
      #${PANEL_ID} .bg-task-item {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 7px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.06);
        cursor: pointer;
      }
      #${PANEL_ID} .bg-task-item.bg-recent-unread {
        border-left: 2px solid #4a90e2;
      }
      #${PANEL_ID} .bg-task-item:hover {
        background: rgba(255, 255, 255, 0.11);
      }
      #${PANEL_ID} .bg-task-meta {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      #${PANEL_ID} .bg-task-name {
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${PANEL_ID} .bg-task-sub {
        font-size: 11px;
        opacity: 0.72;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${PANEL_ID} .bg-task-badge {
        flex-shrink: 0;
        padding: 1px 5px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
      }
      #${PANEL_ID} .bg-task-badge.bg-done {
        background: rgba(76, 217, 100, 0.16);
        color: #6ee787;
      }
      #${PANEL_ID} .bg-task-badge.bg-stopped {
        background: rgba(240, 173, 78, 0.18);
        color: #f0ad4e;
      }
      #${PANEL_ID} .bg-task-badge.bg-error {
        background: rgba(226, 85, 85, 0.18);
        color: #ff7b7b;
      }
      #${PANEL_ID} .bg-task-stop {
        flex-shrink: 0;
        width: 22px;
        height: 22px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 4px;
        color: #ff7b7b;
        opacity: 0.8;
        cursor: pointer;
      }
      #${PANEL_ID} .bg-task-stop:hover {
        opacity: 1;
        background: rgba(226, 85, 85, 0.18);
      }
    `;
    UI_DOC.head.appendChild(style);
  }

  function mountUI() {
    if (!$(`#${STOP_BTN_ID}`).length && $('#mes_stop').length) {
      const $stop = $(`
        <div id="${STOP_BTN_ID}" class="mes_stop interactable" title="停止当前聊天的后台生成" tabindex="0">
          <i class="fa-solid fa-circle-stop"></i>
        </div>
      `);
      $stop.insertAfter('#mes_stop');
      $stop.on('click', e => {
        e.preventDefault();
        e.stopPropagation();
        stopTasksForChat(computeCurrentChatKey());
      });
    }

    if (!$(`#${CAPSULE_ID}`).length) {
      const $capsule = $(`
        <div id="${CAPSULE_ID}">
          <div id="${PANEL_ID}"></div>
          <div class="bg-pill" role="button" tabindex="0" title="查看后台生成任务">
            <span class="bg-dot"></span>
            <span class="bg-pill-text"></span>
          </div>
        </div>
      `);
      $(UI_DOC.body).append($capsule);

      $capsule.on('click', '.bg-pill', e => {
        e.preventDefault();
        e.stopPropagation();
        panelExpanded = !panelExpanded;
        renderCapsule();
      });

      $capsule.on('click', '.bg-stop-all', e => {
        e.preventDefault();
        e.stopPropagation();
        stopAllTasks();
      });

      $capsule.on('click', '.bg-clear-recent', e => {
        e.preventDefault();
        e.stopPropagation();
        recentTasks.length = 0;
        recentExpanded = false;
        renderCapsule();
      });

      $capsule.on('click', '.bg-section-toggle', e => {
        e.preventDefault();
        e.stopPropagation();
        recentExpanded = !recentExpanded;
        renderCapsule();
      });

      $capsule.on('click', '.bg-task-stop', function (e) {
        e.preventDefault();
        e.stopPropagation();
        const id = $(this).attr('data-bg-id');
        if (id) stopTaskById(id);
      });

      $capsule.on('click', '.bg-task-item', function (e) {
        if ($(e.target).closest('.bg-task-stop').length) return;
        const id = $(this).attr('data-bg-id');
        const kind = $(this).attr('data-bg-kind');
        if (kind === 'recent') {
          const item = recentTasks.find(x => x.id === id);
          if (item) {
            item.unread = false;
            jumpToTask(item);
          }
          return;
        }
        const task = id ? tasks.get(id) : null;
        if (task) jumpToTask(task);
      });
    }
  }

  function syncCapsuleTimer(hasActive) {
    if (hasActive && capsuleTickTimer === null) {
      capsuleTickTimer = UI_WINDOW.setInterval(() => {
        if (destroyed) return;
        renderCapsule();
      }, CAPSULE_TICK_INTERVAL_MS);
    } else if (!hasActive && capsuleTickTimer !== null) {
      UI_WINDOW.clearInterval(capsuleTickTimer);
      capsuleTickTimer = null;
    }
  }

  function renderCapsule() {
    const active = getActiveTasks();
    syncCapsuleTimer(active.length > 0);

    const $capsule = $(`#${CAPSULE_ID}`);
    const $panel = $(`#${PANEL_ID}`);
    if (!$capsule.length) return;

    const currentKey = computeCurrentChatKey();
    const otherCount = active.filter(t => t.chatKey !== currentKey).length;
    const unreadCount = recentTasks.filter(t => t.unread).length;

    $capsule.toggleClass('bg-active', active.length > 0);
    $capsule.toggleClass('bg-has-unread', unreadCount > 0);

    let pillLabel = '后台';
    if (active.length > 0) {
      pillLabel = otherCount > 0 ? `后台 ${otherCount}/${active.length}` : `后台 ${active.length}`;
    } else if (unreadCount > 0) {
      pillLabel = `后台 · ${unreadCount}完成`;
    }
    $capsule.find('.bg-pill-text').text(pillLabel);

    if (!panelExpanded) {
      $panel.removeClass('bg-open');
      return;
    }

    const now = Date.now();
    const activeHtml = active
      .map(t => {
        const isHere = t.chatKey === currentKey;
        const tag =
          t.mode === 'swipe' ? `Swipe #${t.swipeIndex + 1}` : t.mode === 'regenerate' ? '重生成' : '发送';
        const chars = t.text.length;
        const elapsed = formatElapsed(now - t.startedAt);
        const sub = `${isHere ? '当前 · ' : ''}${tag} · ${chars}字 · ${elapsed}`;
        return `
          <div class="bg-task-item" data-bg-kind="active" data-bg-id="${escapeHtml(t.id)}" title="${escapeHtml(t.fileName)}">
            <div class="bg-task-meta">
              <div class="bg-task-name">${escapeHtml(t.chName)}</div>
              <div class="bg-task-sub">${escapeHtml(sub)}</div>
            </div>
            <span class="bg-task-stop" data-bg-id="${escapeHtml(t.id)}" title="中止该任务">
              <i class="fa-solid fa-xmark"></i>
            </span>
          </div>
        `;
      })
      .join('');

    const recentHtml = recentTasks
      .map(t => {
        const tag =
          t.mode === 'swipe' ? `Swipe #${t.swipeIndex + 1}` : t.mode === 'regenerate' ? '重生成' : '发送';
        const ago = formatElapsed(now - t.finishedAt);
        const sub = `${tag} · ${t.chars}字 · ${ago}前`;
        const badgeClass = t.status === 'done' ? 'bg-done' : t.status === 'stopped' ? 'bg-stopped' : 'bg-error';
        const badgeText = t.status === 'done' ? '完成' : t.status === 'stopped' ? '中止' : '失败';
        const unreadClass = t.unread ? 'bg-recent-unread' : '';
        return `
          <div class="bg-task-item ${unreadClass}" data-bg-kind="recent" data-bg-id="${escapeHtml(t.id)}" title="${escapeHtml(t.fileName)}">
            <div class="bg-task-meta">
              <div class="bg-task-name">${escapeHtml(t.chName)}</div>
              <div class="bg-task-sub">${escapeHtml(sub)}</div>
            </div>
            <span class="bg-task-badge ${badgeClass}">${badgeText}</span>
          </div>
        `;
      })
      .join('');

    const headActions = [];
    if (active.length > 0) {
      headActions.push('<span class="bg-stop-all" role="button">全部中止</span>');
    }
    if (recentTasks.length > 0) {
      headActions.push('<span class="bg-clear-recent" role="button">清空记录</span>');
    }

    let bodyHtml = '';
    if (active.length === 0 && recentTasks.length === 0) {
      bodyHtml = '<div class="bg-empty-tip">当前无后台任务。单角色卡正常发送或末尾新建 Swipe 将自动在后台运行，可随时切分支或切卡。</div>';
    } else {
      if (active.length > 0) {
        bodyHtml += `<div class="bg-section-label"><span>进行中 (${active.length})</span></div><div class="bg-task-list bg-active-list">${activeHtml}</div>`;
      } else {
        bodyHtml += '<div class="bg-empty-tip">当前无进行中的后台任务</div>';
      }
      if (recentTasks.length > 0) {
        const arrow = recentExpanded ? '▾' : '▸';
        const unreadHint = unreadCount > 0 ? ` · ${unreadCount}未读` : '';
        bodyHtml += `<div class="bg-section-label bg-section-toggle" role="button" tabindex="0"><span>${arrow} 历史记录 (${recentTasks.length}${unreadHint})</span></div>`;
        if (recentExpanded) {
          bodyHtml += `<div class="bg-task-list bg-recent-list">${recentHtml}</div>`;
        }
      }
    }

    $panel.addClass('bg-open').html(`
      <div class="bg-panel-head">
        <span class="bg-panel-title">
          <span>后台生成${active.length > 0 ? ` (${active.length})` : ''}</span>
          <span class="bg-ver-tag" title="当前加载版本与 CDN 引用">${escapeHtml(VERSION_TAG)}</span>
        </span>
        <span class="bg-head-actions">${headActions.join('')}</span>
      </div>
      ${bodyHtml}
    `);
  }

  // ==================== 生命周期 ====================

  function init() {
    destroyed = false;
    injectStyle();
    mountUI();
    installBridge();
    bindGenerationEvents();

    UI_DOC.addEventListener('keydown', onDocumentKeyDown, true);
    UI_DOC.addEventListener('click', onDocumentClickCapture, true);
    bindPrioritySwipeHandlers();

    notifyBridgeState(computeCurrentChatKey());
    renderCapsule();
    console.log(LOG, `已加载 (${VERSION_TAG})`);
  }

  function destroy() {
    destroyed = true;
    stopAllTasks();

    if (capsuleTickTimer !== null) {
      UI_WINDOW.clearInterval(capsuleTickTimer);
      capsuleTickTimer = null;
    }

    for (const s of eventStoppers) {
      try {
        s?.stop?.();
      } catch (_) {
        // 忽略
      }
    }
    eventStoppers.length = 0;

    UI_DOC.removeEventListener('keydown', onDocumentKeyDown, true);
    UI_DOC.removeEventListener('click', onDocumentClickCapture, true);
    unbindPrioritySwipeHandlers();

    uninstallBridge();
    $(`#${STOP_BTN_ID}`).remove();
    $(`#${CAPSULE_ID}`).remove();
    UI_DOC.getElementById(STYLE_ID)?.remove();
  }

  $(init);
  $(window).on('pagehide', destroy);
})();
