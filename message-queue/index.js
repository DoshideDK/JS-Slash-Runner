/*
 * 消息队列 (Message Queue) for SillyTavern + 酒馆助手 (JS-Slash-Runner)
 *
 * 功能：
 * 1. AI 生成回复期间，用户仍可在输入框继续打字并按 Enter（或点击「加入队列」按钮）将消息加入队列。
 * 2. 待当前回复完全结束后，严格按照先进先出 (FIFO) 顺序逐条发送，绝不合并。
 * 3. 自动保护输入框里尚未发送的草稿，派发队列消息时不覆盖正在输入的内容。
 * 4. 队列按角色/聊天隔离；用户手动中止生成或切换聊天时自动暂停队列，防止误发。
 */
;(function () {
  'use strict';

  const LOG = '[消息队列]';
  const UI_WINDOW = window.parent;
  const UI_DOC = UI_WINDOW.document;

  const STYLE_ID = 'mq_style';
  const BAR_ID = 'mq_bar';
  const ENQUEUE_BTN_ID = 'mq_enqueue_btn';
  const DISPATCH_DELAY_MS = 350;
  const WATCH_INTERVAL_MS = 500;
  const RETRY_DISPATCH_MS = 1200;
  const FAIL_TIMEOUT_MS = 6000;

  // 按 chatKey 隔离存储：{ [chatKey]: { items: Array<{ id: number, text: string }>, paused: boolean } }
  const queuesByChat = new Map();
  let nextItemId = 1;
  let lastChatKey = '';
  let dispatchTimer = null;
  let watchTimer = null;
  let retryTimer = null;
  let failTimer = null;
  let activeDispatch = null;
  let bodyObserver = null;

  function getContext() {
    return SillyTavern.getContext();
  }

  function computeChatKey() {
    const ctx = getContext();
    const chatId = ctx.getCurrentChatId?.() ?? ctx.chatId ?? '';
    if (ctx.groupId) {
      return `group:${ctx.groupId}:${chatId}`;
    }
    if (ctx.characterId !== undefined && ctx.characterId !== null) {
      return `char:${ctx.characterId}:${chatId}`;
    }
    return `none:${chatId}`;
  }

  function getState(chatKey = computeChatKey()) {
    lastChatKey = chatKey;
    if (!queuesByChat.has(chatKey)) {
      queuesByChat.set(chatKey, { items: [], paused: false });
    }
    return queuesByChat.get(chatKey);
  }

  function isGenerating() {
    return UI_DOC.body.dataset.generating === 'true' || $('#mes_stop').is(':visible');
  }

  function isPopupOpen() {
    const ctx = getContext();
    return Boolean(ctx.Popup?.util?.isPopupOpen?.());
  }

  function shouldSendOnEnter() {
    const ctx = getContext();
    return Boolean(ctx.shouldSendOnEnter?.());
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setTextareaValue(text) {
    const $ta = $('#send_textarea');
    if (!$ta.length) return;
    $ta.val(text);
    $ta[0].dispatchEvent(new UI_WINDOW.Event('input', { bubbles: true }));
  }

  function stopWatcher() {
    if (watchTimer !== null) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  function syncWatcher() {
    const state = getState();
    const shouldWatch = state.items.length > 0 && !state.paused;
    if (shouldWatch && watchTimer === null) {
      watchTimer = setInterval(() => {
        const cur = getState();
        if (cur.items.length === 0 || cur.paused) {
          stopWatcher();
          return;
        }
        if (!activeDispatch && dispatchTimer === null && !isGenerating() && !isPopupOpen()) {
          tryDispatchNext();
        }
      }, WATCH_INTERVAL_MS);
    } else if (!shouldWatch && watchTimer !== null) {
      stopWatcher();
    }
  }

  function clearAllTimers() {
    if (dispatchTimer !== null) {
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
    }
    stopWatcher();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (failTimer !== null) {
      clearTimeout(failTimer);
      failTimer = null;
    }
  }

  function clearDispatchTimers() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (failTimer !== null) {
      clearTimeout(failTimer);
      failTimer = null;
    }
  }

  function restoreDraftIfEmpty(draftInfo) {
    if (!draftInfo || !draftInfo.draft) return;
    const $ta = $('#send_textarea');
    if (!$ta.length) return;
    if (String($ta.val()) === '') {
      setTextareaValue(draftInfo.draft);
      try {
        if (typeof draftInfo.selStart === 'number' && typeof draftInfo.selEnd === 'number') {
          $ta[0].setSelectionRange(draftInfo.selStart, draftInfo.selEnd);
        }
      } catch (_) {
        // 忽略不可设置选区的异常
      }
    }
  }

  function confirmActiveDispatch() {
    if (!activeDispatch) return;
    const finished = activeDispatch;
    activeDispatch = null;
    clearDispatchTimers();
    console.debug(LOG, '队首消息已被酒馆受理', finished.item.id);
    // 稍等一个微任务，等酒馆清空 #send_textarea 后再恢复草稿
    setTimeout(() => {
      restoreDraftIfEmpty(finished.draftInfo);
      renderBar();
    }, 50);
  }

  function enqueueFromTextarea() {
    const $ta = $('#send_textarea');
    if (!$ta.length) return false;
    const rawText = String($ta.val());
    if (!rawText.trim()) return false;

    const state = getState();
    state.items.push({ id: nextItemId++, text: rawText });
    setTextareaValue('');
    $ta.trigger('focus');
    renderBar();

    // 若恰好已空闲且未暂停，直接调度派发
    if (!isGenerating() && !state.paused && !activeDispatch) {
      scheduleDispatch(80);
    }
    return true;
  }

  function scheduleDispatch(delayMs = DISPATCH_DELAY_MS) {
    if (dispatchTimer !== null) {
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
    }
    const state = getState();
    if (state.paused || state.items.length === 0 || activeDispatch) {
      return;
    }
    dispatchTimer = setTimeout(() => {
      dispatchTimer = null;
      tryDispatchNext();
    }, delayMs);
  }

  function tryDispatchNext() {
    const targetChatKey = computeChatKey();
    const state = getState(targetChatKey);

    if (state.paused || state.items.length === 0 || activeDispatch) {
      return;
    }
    if (isGenerating() || isPopupOpen()) {
      return;
    }

    const ctx = getContext();
    if (ctx.onlineStatus === 'no_connection') {
      state.paused = true;
      renderBar();
      toastr.warning('当前未连接 API，待发队列已暂停', '消息队列');
      return;
    }

    const $ta = $('#send_textarea');
    const $sendBut = $('#send_but');
    if (!$ta.length || !$sendBut.length) {
      return;
    }

    const item = state.items.shift();
    if (!item) return;

    const currentDraft = String($ta.val());
    const taEl = $ta[0];
    const draftInfo = {
      draft: currentDraft,
      selStart: taEl.selectionStart,
      selEnd: taEl.selectionEnd,
    };

    activeDispatch = { item, chatKey: targetChatKey, draftInfo };
    renderBar();

    console.debug(LOG, '派发队首消息', item.id);
    setTextareaValue(item.text);
    $sendBut.trigger('click');

    // 若 1.2s 后仍未进入生成且输入框文本仍在（可能被 SimpleMutex 吞掉），再触发一次
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!activeDispatch || activeDispatch.item.id !== item.id) return;
      if (isGenerating() || String($('#send_textarea').val()) !== item.text) {
        confirmActiveDispatch();
        return;
      }
      console.debug(LOG, '首次触发未响应，重试派发', item.id);
      $('#send_but').trigger('click');
    }, RETRY_DISPATCH_MS);

    // 6s 后仍无任何受理信号则判定失败，退回队首并暂停
    failTimer = setTimeout(() => {
      failTimer = null;
      if (!activeDispatch || activeDispatch.item.id !== item.id) return;
      const stillSameChat = computeChatKey() === targetChatKey;
      const nowText = String($('#send_textarea').val());
      if (isGenerating() || nowText !== item.text) {
        confirmActiveDispatch();
        return;
      }
      activeDispatch = null;
      clearDispatchTimers();
      state.items.unshift(item);
      state.paused = true;
      if (stillSameChat) {
        setTextareaValue(currentDraft);
      }
      renderBar();
      toastr.warning('自动发送队列消息超时未响应，已暂停队列', '消息队列');
    }, FAIL_TIMEOUT_MS);
  }

  // 主页面捕获阶段拦截 Enter 键
  function onDocumentKeyDown(e) {
    if (e.key !== 'Enter' || e.isComposing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
      return;
    }
    const taEl = $('#send_textarea')[0];
    if (!taEl || UI_DOC.activeElement !== taEl) {
      return;
    }
    if (isPopupOpen() || !shouldSendOnEnter()) {
      return;
    }

    const state = getState();
    const shouldQueue = isGenerating() || Boolean(activeDispatch) || (!state.paused && state.items.length > 0);
    if (!shouldQueue) {
      return;
    }

    if (!String($(taEl).val()).trim()) {
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    enqueueFromTextarea();
  }

  function injectStyle() {
    if (UI_DOC.getElementById(STYLE_ID)) return;
    const style = UI_DOC.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      /* 高优先级覆盖 #rightSendForm > div:not(.mes_stop) 的 display: flex，平时彻底隐藏 */
      #rightSendForm > #${ENQUEUE_BTN_ID} {
        display: none;
        position: relative;
        align-items: center;
        justify-content: center;
        width: var(--bottomFormBlockSize);
        height: var(--bottomFormBlockSize);
        margin: 0;
        border: none;
        cursor: pointer;
        opacity: 0.75;
        color: var(--SmartThemeBodyColor, #eee);
        order: 1;
      }
      #rightSendForm > #${ENQUEUE_BTN_ID}:hover {
        opacity: 1;
        filter: brightness(1.2);
      }
      body[data-generating="true"] #rightSendForm > #${ENQUEUE_BTN_ID} {
        display: flex;
      }
      #${ENQUEUE_BTN_ID} .mq-badge {
        position: absolute;
        top: 2px;
        right: 2px;
        min-width: 14px;
        height: 14px;
        padding: 0 3px;
        border-radius: 999px;
        background: var(--SmartThemeQuoteColor, #4a90e2);
        color: #fff;
        font-size: 10px;
        font-weight: 700;
        line-height: 14px;
        text-align: center;
        pointer-events: none;
      }
      #${ENQUEUE_BTN_ID} .mq-badge:empty {
        display: none;
      }

      #${BAR_ID} {
        display: none;
        flex-direction: column;
        gap: 4px;
        width: 100%;
        padding: 5px 8px;
        margin: 0 0 4px 0;
        box-sizing: border-box;
        border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.16));
        border-radius: 8px;
        background: var(--SmartThemeBlurTintColor, rgba(20, 20, 24, 0.85));
        color: var(--SmartThemeBodyColor, #eee);
        font-size: 12px;
        line-height: 1.3;
      }
      #${BAR_ID}.mq-visible {
        display: flex;
      }
      #${BAR_ID} .mq-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        min-height: 20px;
      }
      #${BAR_ID} .mq-title {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
        font-weight: 600;
        min-width: 0;
      }
      #${BAR_ID} .mq-title > i {
        font-size: 11px;
        opacity: 0.8;
      }
      #${BAR_ID} .mq-status {
        font-size: 11px;
        font-weight: 400;
        opacity: 0.68;
      }
      #${BAR_ID} .mq-status.mq-paused {
        color: #f0ad4e;
        opacity: 1;
      }
      #${BAR_ID} .mq-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      #${BAR_ID} .mq-action-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 3px;
        height: 20px;
        padding: 0 6px;
        margin: 0;
        border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.2));
        border-radius: 4px;
        background: transparent;
        color: inherit;
        font-size: 11px;
        line-height: 1;
        cursor: pointer;
        opacity: 0.82;
        user-select: none;
        box-sizing: border-box;
      }
      #${BAR_ID} .mq-action-btn > i {
        font-size: 10px;
        line-height: 1;
      }
      #${BAR_ID} .mq-action-btn:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.1);
      }
      #${BAR_ID} .mq-list {
        display: flex;
        flex-direction: column;
        gap: 3px;
        max-height: 132px;
        overflow-y: auto;
      }
      #${BAR_ID} .mq-item {
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 24px;
        padding: 2px 6px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.05);
        box-sizing: border-box;
      }
      #${BAR_ID} .mq-idx {
        flex-shrink: 0;
        width: 16px;
        height: 16px;
        border-radius: 4px;
        background: rgba(255, 255, 255, 0.12);
        font-size: 10px;
        font-weight: 600;
        line-height: 16px;
        text-align: center;
      }
      #${BAR_ID} .mq-text {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 12px;
        line-height: 1.3;
        opacity: 0.92;
      }
      #${BAR_ID} .mq-item-ops {
        display: flex;
        align-items: center;
        gap: 2px;
        flex-shrink: 0;
      }
      #${BAR_ID} .mq-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        padding: 0;
        margin: 0;
        border: none;
        border-radius: 4px;
        background: transparent;
        color: inherit;
        cursor: pointer;
        opacity: 0.65;
        user-select: none;
        box-sizing: border-box;
      }
      #${BAR_ID} .mq-icon-btn > i {
        font-size: 11px;
        line-height: 1;
      }
      #${BAR_ID} .mq-icon-btn:hover:not(.mq-disabled) {
        opacity: 1;
        background: rgba(255, 255, 255, 0.12);
      }
      #${BAR_ID} .mq-icon-btn.mq-disabled {
        opacity: 0.22;
        pointer-events: none;
      }
    `;
    UI_DOC.head.appendChild(style);
  }

  function mountUI() {
    if (!$(`#${BAR_ID}`).length) {
      const $bar = $(`<div id="${BAR_ID}"></div>`);
      const $nonQR = $('#nonQRFormItems');
      if ($nonQR.length) {
        $bar.insertBefore($nonQR);
      } else {
        $('#send_form').prepend($bar);
      }

      $bar.on('click', '[data-mq-action]', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if ($(this).hasClass('mq-disabled')) return;
        const action = $(this).attr('data-mq-action');
        const id = Number($(this).attr('data-mq-id'));
        handleBarAction(action, id);
      });
    }

    if (!$(`#${ENQUEUE_BTN_ID}`).length && $('#mes_stop').length) {
      const $btn = $(`
        <div id="${ENQUEUE_BTN_ID}" class="interactable" title="加入待发队列（生成完后按顺序发送）" tabindex="0">
          <i class="fa-solid fa-paper-plane"></i>
          <span class="mq-badge"></span>
        </div>
      `);
      $btn.insertBefore('#mes_stop');
      $btn.on('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (!enqueueFromTextarea()) {
          toastr.info('输入框为空，请先输入内容再加入队列', '消息队列');
        }
      });
    }
  }

  function handleBarAction(action, id) {
    const state = getState();
    const idx = state.items.findIndex(x => x.id === id);

    switch (action) {
      case 'toggle-pause':
        state.paused = !state.paused;
        if (state.paused) {
          if (dispatchTimer !== null) {
            clearTimeout(dispatchTimer);
            dispatchTimer = null;
          }
        } else if (!isGenerating() && state.items.length > 0 && !activeDispatch) {
          scheduleDispatch(80);
        }
        renderBar();
        break;

      case 'clear':
        if (dispatchTimer !== null) {
          clearTimeout(dispatchTimer);
          dispatchTimer = null;
        }
        state.items = [];
        state.paused = false;
        renderBar();
        break;

      case 'up':
        if (idx > 0) {
          [state.items[idx - 1], state.items[idx]] = [state.items[idx], state.items[idx - 1]];
          renderBar();
        }
        break;

      case 'down':
        if (idx >= 0 && idx < state.items.length - 1) {
          [state.items[idx], state.items[idx + 1]] = [state.items[idx + 1], state.items[idx]];
          renderBar();
        }
        break;

      case 'edit':
        if (idx >= 0) {
          const [removed] = state.items.splice(idx, 1);
          const $ta = $('#send_textarea');
          const cur = String($ta.val());
          const nextVal = cur.trim() ? `${cur}\n${removed.text}` : removed.text;
          setTextareaValue(nextVal);
          $ta.trigger('focus');
          if (state.items.length === 0) {
            state.paused = false;
          }
          renderBar();
        }
        break;

      case 'remove':
        if (idx >= 0) {
          state.items.splice(idx, 1);
          if (state.items.length === 0) {
            state.paused = false;
          }
          renderBar();
        }
        break;
    }
  }

  function renderBar() {
    const state = getState();
    const count = state.items.length;
    syncWatcher();

    const $badge = $(`#${ENQUEUE_BTN_ID} .mq-badge`);
    if ($badge.length) {
      $badge.text(count > 0 ? String(count) : '');
    }

    const $bar = $(`#${BAR_ID}`);
    if (!$bar.length) return;

    if (count === 0) {
      $bar.removeClass('mq-visible').empty();
      return;
    }

    let statusText = '等待回复结束…';
    let statusClass = '';
    if (state.paused) {
      statusText = '已暂停';
      statusClass = 'mq-paused';
    } else if (activeDispatch) {
      statusText = '正在发送队首…';
    } else if (!isGenerating()) {
      statusText = '准备发送下一条…';
    }

    const pauseLabel = state.paused ? '继续' : '暂停';
    const pauseIcon = state.paused ? 'fa-play' : 'fa-pause';

    const itemsHtml = state.items
      .map((item, i) => {
        const preview = item.text.replace(/\s+/g, ' ').trim();
        const escapedFull = escapeHtml(item.text);
        const escapedPreview = escapeHtml(preview);
        const upDisabled = i === 0 ? 'mq-disabled' : '';
        const downDisabled = i === count - 1 ? 'mq-disabled' : '';
        return `
          <div class="mq-item">
            <span class="mq-idx">${i + 1}</span>
            <span class="mq-text" title="${escapedFull}">${escapedPreview}</span>
            <span class="mq-item-ops">
              <span role="button" class="mq-icon-btn ${upDisabled}" data-mq-action="up" data-mq-id="${item.id}" title="上移">
                <i class="fa-solid fa-chevron-up"></i>
              </span>
              <span role="button" class="mq-icon-btn ${downDisabled}" data-mq-action="down" data-mq-id="${item.id}" title="下移">
                <i class="fa-solid fa-chevron-down"></i>
              </span>
              <span role="button" class="mq-icon-btn" data-mq-action="edit" data-mq-id="${item.id}" title="撤回输入框编辑">
                <i class="fa-solid fa-pen"></i>
              </span>
              <span role="button" class="mq-icon-btn" data-mq-action="remove" data-mq-id="${item.id}" title="删除">
                <i class="fa-solid fa-xmark"></i>
              </span>
            </span>
          </div>
        `;
      })
      .join('');

    $bar
      .addClass('mq-visible')
      .html(`
        <div class="mq-header">
          <div class="mq-title">
            <i class="fa-solid fa-list-ol"></i>
            <span>待发队列 (${count})</span>
            <span class="mq-status ${statusClass}">${statusText}</span>
          </div>
          <div class="mq-actions">
            <span role="button" class="mq-action-btn" data-mq-action="toggle-pause">
              <i class="fa-solid ${pauseIcon}"></i>
              <span>${pauseLabel}</span>
            </span>
            <span role="button" class="mq-action-btn" data-mq-action="clear" title="清空当前聊天的队列">
              <i class="fa-solid fa-trash"></i>
              <span>清空</span>
            </span>
          </div>
        </div>
        <div class="mq-list">${itemsHtml}</div>
      `);
  }

  function handleGenerationEnded() {
    console.debug(LOG, '收到 GENERATION_ENDED');
    renderBar();
    const state = getState();
    if (!state.paused && state.items.length > 0 && !activeDispatch) {
      scheduleDispatch(DISPATCH_DELAY_MS);
    }
  }

  function handleGenerationStopped() {
    clearAllTimers();
    activeDispatch = null;
    const state = getState();
    if (state.items.length > 0 && !state.paused) {
      state.paused = true;
      toastr.info('生成已中止，待发队列已自动暂停', '消息队列');
    }
    renderBar();
  }

  function handleChatChanged() {
    clearAllTimers();
    activeDispatch = null;

    if (lastChatKey && queuesByChat.has(lastChatKey)) {
      const prev = queuesByChat.get(lastChatKey);
      if (prev.items.length > 0) {
        prev.paused = true;
      }
    }

    lastChatKey = computeChatKey();
    renderBar();
  }

  function init() {
    lastChatKey = computeChatKey();
    injectStyle();
    mountUI();
    renderBar();

    UI_DOC.addEventListener('keydown', onDocumentKeyDown, true);

    // 监听 body[data-generating] 变化：确认派发受理 + 生成结束兜底调度
    bodyObserver = new UI_WINDOW.MutationObserver(() => {
      const generating = isGenerating();
      if (generating && activeDispatch) {
        confirmActiveDispatch();
      }
      renderBar();
      if (!generating) {
        const state = getState();
        if (!state.paused && state.items.length > 0 && !activeDispatch && dispatchTimer === null) {
          scheduleDispatch(DISPATCH_DELAY_MS);
        }
      }
    });
    bodyObserver.observe(UI_DOC.body, {
      attributes: true,
      attributeFilter: ['data-generating'],
    });

    eventOn(tavern_events.GENERATION_AFTER_COMMANDS, (_type, _opt, dryRun) => {
      if (dryRun) return;
      if (activeDispatch) confirmActiveDispatch();
    });
    eventOn(tavern_events.GENERATION_STARTED, (type, _opt, dryRun) => {
      if (dryRun || type === 'quiet') return;
      if (dispatchTimer !== null) {
        clearTimeout(dispatchTimer);
        dispatchTimer = null;
      }
      if (activeDispatch) confirmActiveDispatch();
      renderBar();
    });
    eventOn(tavern_events.MESSAGE_SENT, () => {
      if (activeDispatch) confirmActiveDispatch();
    });
    eventOn(tavern_events.GENERATION_ENDED, handleGenerationEnded);
    eventOn(tavern_events.GENERATION_STOPPED, handleGenerationStopped);
    eventOn(tavern_events.CHAT_CHANGED, handleChatChanged);

    console.log(LOG, '已加载');
  }

  function destroy() {
    clearAllTimers();
    activeDispatch = null;
    bodyObserver?.disconnect();
    bodyObserver = null;
    UI_DOC.removeEventListener('keydown', onDocumentKeyDown, true);
    $(`#${BAR_ID}`).remove();
    $(`#${ENQUEUE_BTN_ID}`).remove();
    UI_DOC.getElementById(STYLE_ID)?.remove();
  }

  $(init);
  $(window).on('pagehide', destroy);
})();
