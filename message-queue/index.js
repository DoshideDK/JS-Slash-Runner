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
  const DISPATCH_DELAY_MS = 300;
  const VERIFY_DISPATCH_MS = 180;

  // 按 chatKey 隔离存储：{ [chatKey]: { items: Array<{ id: number, text: string }>, paused: boolean } }
  const queuesByChat = new Map();
  let nextItemId = 1;
  let currentChatKey = '';
  let dispatchTimer = null;
  let verifyTimer = null;
  let isDispatching = false;
  let pendingDraftRestore = null;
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

  function getState(chatKey = currentChatKey) {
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

  function cancelDispatchTimer() {
    if (dispatchTimer !== null) {
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
    }
  }

  function cancelVerifyTimer() {
    if (verifyTimer !== null) {
      clearTimeout(verifyTimer);
      verifyTimer = null;
    }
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
    if (!isGenerating() && !state.paused && !isDispatching) {
      scheduleDispatch(50);
    }
    return true;
  }

  function scheduleDispatch(delayMs = DISPATCH_DELAY_MS) {
    cancelDispatchTimer();
    const state = getState();
    if (state.paused || state.items.length === 0 || isDispatching) {
      return;
    }
    dispatchTimer = setTimeout(() => {
      dispatchTimer = null;
      tryDispatchNext();
    }, delayMs);
  }

  function restoreSavedDraftIfUnchanged() {
    if (!pendingDraftRestore) return;
    const { draft, selStart, selEnd } = pendingDraftRestore;
    pendingDraftRestore = null;
    if (!draft) return;

    const $ta = $('#send_textarea');
    if (!$ta.length) return;
    // 仅当输入框当前为空（已被酒馆消费且用户未重新输入）时恢复草稿
    if (String($ta.val()) === '') {
      setTextareaValue(draft);
      try {
        if (typeof selStart === 'number' && typeof selEnd === 'number') {
          $ta[0].setSelectionRange(selStart, selEnd);
        }
      } catch (_) {
        // 忽略不可设置选区的异常
      }
    }
  }

  function tryDispatchNext() {
    const targetChatKey = currentChatKey;
    const state = getState(targetChatKey);

    if (state.paused || state.items.length === 0 || isDispatching) {
      return;
    }
    if (isGenerating() || isPopupOpen()) {
      return;
    }

    const $ta = $('#send_textarea');
    const $sendBut = $('#send_but');
    if (!$ta.length || !$sendBut.length) {
      return;
    }

    const item = state.items.shift();
    if (!item) return;

    // 暂存用户正在打字的草稿
    const currentDraft = String($ta.val());
    const taEl = $ta[0];
    pendingDraftRestore = {
      draft: currentDraft,
      selStart: taEl.selectionStart,
      selEnd: taEl.selectionEnd,
    };

    isDispatching = true;
    renderBar();

    setTextareaValue(item.text);
    $sendBut.trigger('click');

    // 验证发送是否被酒馆受理
    cancelVerifyTimer();
    verifyTimer = setTimeout(() => {
      verifyTimer = null;
      const stillSameChat = currentChatKey === targetChatKey;
      const nowText = String($('#send_textarea').val());
      const accepted = isGenerating() || nowText !== item.text;

      isDispatching = false;

      if (accepted) {
        restoreSavedDraftIfUnchanged();
        renderBar();
        // 兜底：若发的是瞬间完成的斜杠命令（没有进入生成态），继续派发下一条
        if (stillSameChat && !isGenerating() && !state.paused && state.items.length > 0) {
          scheduleDispatch(DISPATCH_DELAY_MS);
        }
      } else {
        // 未被酒馆受理（如离线、正在编辑等）：退回队首并暂停，恢复用户草稿
        state.items.unshift(item);
        state.paused = true;
        if (stillSameChat) {
          setTextareaValue(currentDraft);
          pendingDraftRestore = null;
        }
        renderBar();
        toastr.warning('无法自动发送队列消息（可能未连接 API 或正在编辑），已暂停队列', '消息队列');
      }
    }, VERIFY_DISPATCH_MS);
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
    const shouldQueue = isGenerating() || isDispatching || (!state.paused && state.items.length > 0);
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
      #${ENQUEUE_BTN_ID} {
        display: none;
        align-items: center;
        justify-content: center;
        position: relative;
        width: 40px;
        height: 40px;
        cursor: pointer;
        opacity: 0.8;
        transition: opacity 0.15s ease, transform 0.15s ease;
        color: var(--SmartThemeBodyColor, #eee);
      }
      #${ENQUEUE_BTN_ID}:hover {
        opacity: 1;
      }
      body[data-generating="true"] #${ENQUEUE_BTN_ID} {
        display: flex;
      }
      #${ENQUEUE_BTN_ID} .mq-badge {
        position: absolute;
        top: 2px;
        right: 2px;
        min-width: 15px;
        height: 15px;
        padding: 0 3px;
        border-radius: 999px;
        background: var(--SmartThemeQuoteColor, #4a90e2);
        color: #fff;
        font-size: 10px;
        font-weight: 700;
        line-height: 15px;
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
        padding: 6px 8px;
        margin-bottom: 4px;
        box-sizing: border-box;
        border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.18));
        border-radius: 8px;
        background: var(--SmartThemeBlurTintColor, rgba(20, 20, 24, 0.82));
        color: var(--SmartThemeBodyColor, #eee);
        font-size: 12px;
      }
      #${BAR_ID}.mq-visible {
        display: flex;
      }
      #${BAR_ID} .mq-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        line-height: 1.2;
      }
      #${BAR_ID} .mq-title {
        display: flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        min-width: 0;
      }
      #${BAR_ID} .mq-status {
        font-size: 11px;
        font-weight: 400;
        opacity: 0.72;
      }
      #${BAR_ID} .mq-status.mq-paused {
        color: #f0ad4e;
        opacity: 1;
      }
      #${BAR_ID} .mq-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      #${BAR_ID} .mq-btn {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        padding: 2px 7px;
        border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.2));
        border-radius: 5px;
        background: transparent;
        color: inherit;
        font-size: 11px;
        cursor: pointer;
        opacity: 0.85;
      }
      #${BAR_ID} .mq-btn:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.08);
      }
      #${BAR_ID} .mq-list {
        display: flex;
        flex-direction: column;
        gap: 3px;
        max-height: 140px;
        overflow-y: auto;
      }
      #${BAR_ID} .mq-item {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 3px 6px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.05);
      }
      #${BAR_ID} .mq-idx {
        flex-shrink: 0;
        min-width: 18px;
        height: 18px;
        border-radius: 4px;
        background: rgba(255, 255, 255, 0.12);
        font-size: 11px;
        font-weight: 600;
        line-height: 18px;
        text-align: center;
      }
      #${BAR_ID} .mq-text {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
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
        width: 22px;
        height: 22px;
        padding: 0;
        border: none;
        border-radius: 4px;
        background: transparent;
        color: inherit;
        cursor: pointer;
        opacity: 0.68;
        font-size: 11px;
      }
      #${BAR_ID} .mq-icon-btn:hover:not(:disabled) {
        opacity: 1;
        background: rgba(255, 255, 255, 0.1);
      }
      #${BAR_ID} .mq-icon-btn:disabled {
        opacity: 0.25;
        cursor: default;
      }
    `;
    UI_DOC.head.appendChild(style);
  }

  function mountUI() {
    // 1. 队列条：挂在 #send_form 顶部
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
        const action = $(this).attr('data-mq-action');
        const id = Number($(this).attr('data-mq-id'));
        handleBarAction(action, id);
      });
    }

    // 2. 加入队列按钮：紧挨 #mes_stop 左侧，仅生成中显示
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
          cancelDispatchTimer();
        } else if (!isGenerating() && state.items.length > 0) {
          scheduleDispatch(80);
        }
        renderBar();
        break;

      case 'clear':
        cancelDispatchTimer();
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

    let statusText = '等待当前回复结束…';
    let statusClass = '';
    if (state.paused) {
      statusText = '已暂停';
      statusClass = 'mq-paused';
    } else if (isDispatching) {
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
        return `
          <div class="mq-item">
            <span class="mq-idx">${i + 1}</span>
            <span class="mq-text" title="${escapedFull}">${escapedPreview}</span>
            <span class="mq-item-ops">
              <button type="button" class="mq-icon-btn" data-mq-action="up" data-mq-id="${item.id}" title="上移" ${i === 0 ? 'disabled' : ''}>
                <i class="fa-solid fa-arrow-up"></i>
              </button>
              <button type="button" class="mq-icon-btn" data-mq-action="down" data-mq-id="${item.id}" title="下移" ${i === count - 1 ? 'disabled' : ''}>
                <i class="fa-solid fa-arrow-down"></i>
              </button>
              <button type="button" class="mq-icon-btn" data-mq-action="edit" data-mq-id="${item.id}" title="撤回输入框编辑">
                <i class="fa-solid fa-pen"></i>
              </button>
              <button type="button" class="mq-icon-btn" data-mq-action="remove" data-mq-id="${item.id}" title="删除">
                <i class="fa-solid fa-xmark"></i>
              </button>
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
            <button type="button" class="mq-btn" data-mq-action="toggle-pause">
              <i class="fa-solid ${pauseIcon}"></i>
              <span>${pauseLabel}</span>
            </button>
            <button type="button" class="mq-btn" data-mq-action="clear" title="清空当前聊天的队列">
              <i class="fa-solid fa-trash"></i>
              <span>清空</span>
            </button>
          </div>
        </div>
        <div class="mq-list">${itemsHtml}</div>
      `);
  }

  function handleGenerationEnded() {
    renderBar();
    const state = getState();
    if (!state.paused && state.items.length > 0) {
      scheduleDispatch(DISPATCH_DELAY_MS);
    }
  }

  function handleGenerationStopped() {
    cancelDispatchTimer();
    const state = getState();
    if (state.items.length > 0 && !state.paused) {
      state.paused = true;
      toastr.info('生成已中止，待发队列已自动暂停', '消息队列');
    }
    renderBar();
  }

  function handleChatChanged() {
    cancelDispatchTimer();
    cancelVerifyTimer();
    isDispatching = false;
    pendingDraftRestore = null;

    // 切出前若旧聊天还有队列，标记暂停，切回时由用户手动继续
    if (currentChatKey && queuesByChat.has(currentChatKey)) {
      const prev = queuesByChat.get(currentChatKey);
      if (prev.items.length > 0) {
        prev.paused = true;
      }
    }

    currentChatKey = computeChatKey();
    renderBar();
  }

  function init() {
    currentChatKey = computeChatKey();
    injectStyle();
    mountUI();
    renderBar();

    UI_DOC.addEventListener('keydown', onDocumentKeyDown, true);

    // 监听 body[data-generating] 变化，及时刷新状态并在结束时兜底调度
    bodyObserver = new UI_WINDOW.MutationObserver(() => {
      renderBar();
      if (!isGenerating()) {
        const state = getState();
        if (!state.paused && state.items.length > 0 && !isDispatching && dispatchTimer === null) {
          scheduleDispatch(DISPATCH_DELAY_MS);
        }
      }
    });
    bodyObserver.observe(UI_DOC.body, {
      attributes: true,
      attributeFilter: ['data-generating'],
    });

    eventOn(tavern_events.MESSAGE_SENT, () => {
      if (pendingDraftRestore) {
        restoreSavedDraftIfUnchanged();
      }
    });
    eventOn(tavern_events.GENERATION_STARTED, () => {
      cancelDispatchTimer();
      renderBar();
    });
    eventOn(tavern_events.GENERATION_ENDED, handleGenerationEnded);
    eventOn(tavern_events.GENERATION_STOPPED, handleGenerationStopped);
    eventOn(tavern_events.CHAT_CHANGED, handleChatChanged);

    console.log(LOG, '已加载');
  }

  function destroy() {
    cancelDispatchTimer();
    cancelVerifyTimer();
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
