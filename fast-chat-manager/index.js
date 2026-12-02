/*
 * 快速聊天管理 (Fast Chat Manager) for SillyTavern + 酒馆助手 (JS-Slash-Runner)
 *
 * 优化 SillyTavern 原生「管理聊天文件」弹窗的性能与体验：
 * 1. 点击即秒开弹窗，不再等待全量文件扫描完成。
 * 2. 首屏立即渲染最近的 15 条聊天记录，剩余条目在后台按帧分批追加。
 * 3. 单角色改走并发的 /api/characters/chats；群组优先并发拉取最近 15 条 /api/chats/group/info。
 * 4. 内存 + localStorage SWR 缓存 + 切换角色后空闲后台预热，二次及日常打开 0ms 秒出。
 * 5. 搜索支持 0ms 本地瞬时过滤 + 后台防抖全文搜索（自动取消过时请求）。
 */
;(function () {
  'use strict';

  const LOG = '[快速聊天管理]';
  const EVENT_NS = '.fastChatMgr';
  const STYLE_ID = 'fast-chat-manager-style';
  const SYNC_BANNER_CLASS = 'fcm-sync-banner';
  const SPACER_CLASS = 'fcm-spacer';
  const PROGRESS_CLASS = 'fcm-load-progress';
  const EMPTY_CLASS = 'fcm-empty-state';

  const FIRST_BATCH_SIZE = 15;
  const CHUNK_SIZE = 20;
  const GROUP_CONCURRENCY = 8;
  const PRELOAD_DELAY_MS = 2000;
  const SEARCH_DEBOUNCE_MS = 280;

  const STORAGE_PREFIX = 'fcm_chat_cache_v1:';
  const STORAGE_INDEX_KEY = 'fcm_chat_cache_v1:__index__';
  const STORAGE_MAX_ITEMS = 60;
  const STORAGE_MAX_KEYS = 20;
  const PREVIEW_MAX_LEN = 400;

  const UI_WINDOW = window.parent || window;
  const UI_DOCUMENT = UI_WINDOW.document;

  /** @type {Map<string, { items: Array<object>, signature: string, ts: number, stale: boolean }>} */
  const memoryCache = new Map();

  let activeToken = 0;
  let activeFetchController = null;
  let searchFetchController = null;
  let preloadController = null;
  let preloadTimerId = null;
  let searchDebounceId = null;
  let pendingChunkHandle = null;
  let backupsBrowserLoader = null;
  let destroyed = false;

  // ==================== 工具函数 ====================

  function scheduleIdle(cb) {
    if (typeof UI_WINDOW.requestIdleCallback === 'function') {
      const id = UI_WINDOW.requestIdleCallback(cb, { timeout: 120 });
      return { type: 'idle', id };
    }
    const id = UI_WINDOW.requestAnimationFrame(() => cb({ timeRemaining: () => 8 }));
    return { type: 'raf', id };
  }

  function cancelIdle(handle) {
    if (!handle) return;
    if (handle.type === 'idle' && typeof UI_WINDOW.cancelIdleCallback === 'function') {
      UI_WINDOW.cancelIdleCallback(handle.id);
    } else if (handle.type === 'raf' && typeof UI_WINDOW.cancelAnimationFrame === 'function') {
      UI_WINDOW.cancelAnimationFrame(handle.id);
    }
  }

  function truncatePreview(text) {
    if (!text) return '';
    const str = String(text);
    return str.length > PREVIEW_MAX_LEN
      ? '...' + str.substring(str.length - PREVIEW_MAX_LEN)
      : str;
  }

  function getContextSafe() {
    return SillyTavern.getContext();
  }

  function getChatContextInfo() {
    const ctx = getContextSafe();
    const isGroup = Boolean(ctx.groupId);
    if (isGroup) {
      const group = Array.isArray(ctx.groups)
        ? ctx.groups.find(g => String(g.id) === String(ctx.groupId))
        : null;
      if (!group) return null;
      return {
        key: `group:${group.id}`,
        isGroup: true,
        groupId: group.id,
        group,
        avatarUrl: null,
        avatarImg: group.avatar_url || '',
        currentChat: group.chat_id || '',
        displayName: group.name || '',
      };
    }

    const chid = ctx.characterId;
    if (chid === undefined || chid === null) return null;
    const char = Array.isArray(ctx.characters) ? ctx.characters[chid] : null;
    if (!char || !char.avatar) return null;

    return {
      key: `char:${char.avatar}`,
      isGroup: false,
      groupId: null,
      group: null,
      avatarUrl: char.avatar,
      avatarImg: ctx.getThumbnailUrl('avatar', char.avatar),
      currentChat: char.chat || '',
      displayName: char.name || '',
    };
  }

  function parseTimestampMs(rawLastMes, timestampToMoment) {
    if (typeof rawLastMes === 'number' && Number.isFinite(rawLastMes)) {
      return rawLastMes;
    }
    try {
      const m = timestampToMoment(rawLastMes);
      if (m && typeof m.valueOf === 'function') {
        const val = m.valueOf();
        if (Number.isFinite(val)) return val;
      }
    } catch {
      // 忽略解析异常，回退到 Date.parse
    }
    const parsed = Date.parse(rawLastMes);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function normalizeChatItem(raw, timestampToMoment) {
    if (!raw) return null;
    const rawName = raw.file_id || raw.file_name || '';
    const fileName = String(rawName).replace(/\.jsonl$/i, '');
    if (!fileName) return null;

    const lastMes = raw.last_mes ?? 0;
    const preview = raw.preview_message !== undefined
      ? String(raw.preview_message)
      : truncatePreview(raw.mes);

    return {
      file_name: fileName,
      file_size: raw.file_size || '0 B',
      message_count: Number(raw.message_count ?? raw.chat_items ?? 0),
      last_mes: lastMes,
      preview_message: preview,
      sortTs: parseTimestampMs(lastMes, timestampToMoment),
    };
  }

  function sortChatsDesc(items) {
    return items.sort((a, b) => (b.sortTs || 0) - (a.sortTs || 0));
  }

  function computeSignature(items) {
    if (!Array.isArray(items) || items.length === 0) return '0';
    let sig = `${items.length}:`;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      sig += `${it.file_name}|${it.message_count}|${it.file_size}|${it.sortTs};`;
    }
    return sig;
  }

  function isPopupVisible() {
    const el = UI_DOCUMENT.getElementById('shadow_select_chat_popup');
    return Boolean(el && UI_WINDOW.getComputedStyle(el).display !== 'none');
  }

  // ==================== 缓存层（内存 + localStorage SWR） ====================

  function readStorageCache(key) {
    try {
      const raw = UI_WINDOW.localStorage.getItem(STORAGE_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.items)) return null;
      return {
        items: parsed.items,
        signature: computeSignature(parsed.items),
        ts: parsed.ts || 0,
        stale: true,
      };
    } catch {
      return null;
    }
  }

  function writeStorageCache(key, items) {
    try {
      const trimmed = items.slice(0, STORAGE_MAX_ITEMS);
      const payload = JSON.stringify({ ts: Date.now(), items: trimmed });
      UI_WINDOW.localStorage.setItem(STORAGE_PREFIX + key, payload);

      let index = [];
      try {
        const rawIdx = UI_WINDOW.localStorage.getItem(STORAGE_INDEX_KEY);
        if (rawIdx) index = JSON.parse(rawIdx);
      } catch {
        index = [];
      }
      if (!Array.isArray(index)) index = [];
      index = index.filter(k => k !== key);
      index.unshift(key);

      while (index.length > STORAGE_MAX_KEYS) {
        const evicted = index.pop();
        if (evicted) {
          UI_WINDOW.localStorage.removeItem(STORAGE_PREFIX + evicted);
        }
      }
      UI_WINDOW.localStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(index));
    } catch {
      // localStorage 满或禁用时静默跳过，不影响内存缓存
    }
  }

  function getCached(key) {
    const mem = memoryCache.get(key);
    if (mem) return mem;
    const stored = readStorageCache(key);
    if (stored) {
      memoryCache.set(key, stored);
      return stored;
    }
    return null;
  }

  function setCached(key, items) {
    const sorted = sortChatsDesc([...items]);
    const entry = {
      items: sorted,
      signature: computeSignature(sorted),
      ts: Date.now(),
      stale: false,
    };
    memoryCache.set(key, entry);
    writeStorageCache(key, sorted);
    return entry;
  }

  function markCacheStale(key) {
    if (!key) return;
    const entry = memoryCache.get(key);
    if (entry) {
      entry.stale = true;
    }
  }

  // ==================== 数据拉取层 ====================

  async function fetchCharacterChats(avatarUrl, signal) {
    const ctx = getContextSafe();
    const res = await UI_WINDOW.fetch('/api/characters/chats', {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify({ avatar_url: avatarUrl }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    const items = [];
    for (const raw of data) {
      const normalized = normalizeChatItem(raw, ctx.timestampToMoment);
      if (normalized) items.push(normalized);
    }
    return sortChatsDesc(items);
  }

  async function runPool(tasks, concurrency, signal) {
    const results = [];
    let cursor = 0;

    async function worker() {
      while (cursor < tasks.length) {
        if (signal?.aborted) return;
        const idx = cursor++;
        try {
          const val = await tasks[idx]();
          if (val) results.push(val);
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }
    }

    const workers = [];
    const count = Math.min(concurrency, tasks.length);
    for (let i = 0; i < count; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  }

  async function fetchOneGroupChatInfo(chatId, headers, timestampToMoment, signal) {
    const res = await UI_WINDOW.fetch('/api/chats/group/info', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: chatId }),
      signal,
    });
    if (!res.ok) return null;
    const raw = await res.json();
    return normalizeChatItem(raw, timestampToMoment);
  }

  async function fetchGroupChatsProgressive(group, signal, onFirstBatch) {
    const ctx = getContextSafe();
    const rawChatIds = Array.isArray(group?.chats) ? group.chats : [];
    if (rawChatIds.length === 0) return [];

    // 优先拉取当前聊天和列表末尾（通常最新创建）的 15 条，实现首屏秒出
    const reversed = [...rawChatIds].reverse();
    const uniqueIds = [];
    const seen = new Set();
    if (group.chat_id && rawChatIds.includes(group.chat_id)) {
      uniqueIds.push(group.chat_id);
      seen.add(group.chat_id);
    }
    for (const id of reversed) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    const headers = ctx.getRequestHeaders();
    const firstIds = uniqueIds.slice(0, FIRST_BATCH_SIZE);
    const restIds = uniqueIds.slice(FIRST_BATCH_SIZE);

    const firstTasks = firstIds.map(
      id => () => fetchOneGroupChatInfo(id, headers, ctx.timestampToMoment, signal),
    );
    const firstItems = sortChatsDesc(await runPool(firstTasks, GROUP_CONCURRENCY, signal));

    if (signal?.aborted) return firstItems;
    if (typeof onFirstBatch === 'function' && restIds.length > 0) {
      onFirstBatch(firstItems, uniqueIds.length);
    }

    if (restIds.length === 0) {
      return firstItems;
    }

    const restTasks = restIds.map(
      id => () => fetchOneGroupChatInfo(id, headers, ctx.timestampToMoment, signal),
    );
    const restItems = await runPool(restTasks, GROUP_CONCURRENCY, signal);
    if (signal?.aborted) return firstItems;

    return sortChatsDesc([...firstItems, ...restItems]);
  }

  async function fetchSearchChats(query, ctxInfo, signal) {
    const ctx = getContextSafe();
    const res = await UI_WINDOW.fetch('/api/chats/search', {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify({
        query,
        avatar_url: ctxInfo.isGroup ? null : ctxInfo.avatarUrl,
        group_id: ctxInfo.isGroup ? ctxInfo.groupId : null,
      }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    const items = [];
    for (const raw of data) {
      const normalized = normalizeChatItem(raw, ctx.timestampToMoment);
      if (normalized) items.push(normalized);
    }
    return sortChatsDesc(items);
  }

  // ==================== 渐进式 DOM 渲染层 ====================

  function injectStyle() {
    if (UI_DOCUMENT.getElementById(STYLE_ID)) return;
    const style = UI_DOCUMENT.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .${SYNC_BANNER_CLASS} {
        position: absolute;
        right: 18px;
        bottom: 12px;
        z-index: 10;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        font-size: 0.8em;
        border-radius: 999px;
        pointer-events: none;
        background: var(--SmartThemeBlurTintColor, rgba(20, 20, 20, 0.88));
        border: 1px solid var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.15));
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
        opacity: 0.9;
      }
      .${SPACER_CLASS} {
        box-sizing: border-box;
        width: 100%;
        flex-shrink: 0;
        pointer-events: none;
      }
      .${PROGRESS_CLASS} {
        text-align: center;
        padding: 10px;
        font-size: 0.85em;
        opacity: 0.72;
      }
      .${EMPTY_CLASS} {
        text-align: center;
        padding: 24px 12px;
        opacity: 0.7;
      }
    `;
    UI_DOCUMENT.head.appendChild(style);
  }

  function removeStyle() {
    UI_DOCUMENT.getElementById(STYLE_ID)?.remove();
  }

  function cancelPendingRender() {
    cancelIdle(pendingChunkHandle);
    pendingChunkHandle = null;
  }

  function abortActiveRequests() {
    if (activeFetchController) {
      activeFetchController.abort();
      activeFetchController = null;
    }
    if (searchFetchController) {
      searchFetchController.abort();
      searchFetchController = null;
    }
    if (searchDebounceId !== null) {
      clearTimeout(searchDebounceId);
      searchDebounceId = null;
    }
  }

  function setSyncBanner(text) {
    const popup = UI_DOCUMENT.getElementById('select_chat_popup');
    if (!popup) return;
    let banner = popup.querySelector(`:scope > .${SYNC_BANNER_CLASS}`);
    if (!text) {
      banner?.remove();
      return;
    }
    if (!banner) {
      banner = UI_DOCUMENT.createElement('div');
      banner.className = SYNC_BANNER_CLASS;
      popup.appendChild(banner);
    }
    banner.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span></span>`;
    banner.querySelector('span').textContent = text;
  }

  function buildChatRowElement(templateSource, chat, currentChat, avatarImg, timestampToMoment) {
    const wrapper = templateSource.cloneNode(true);
    const block = wrapper.querySelector('.select_chat_block');
    if (block) {
      block.setAttribute('file_name', chat.file_name);
      if (currentChat === chat.file_name) {
        block.setAttribute('highlight', 'true');
      } else {
        block.removeAttribute('highlight');
      }
    }

    const img = wrapper.querySelector('.avatar img');
    if (img && avatarImg) {
      img.setAttribute('src', avatarImg);
    }

    const filenameEl = wrapper.querySelector('.select_chat_block_filename');
    if (filenameEl) filenameEl.textContent = chat.file_name;

    const sizeEl = wrapper.querySelector('.chat_file_size');
    if (sizeEl) sizeEl.textContent = `(${chat.file_size},`;

    const countEl = wrapper.querySelector('.chat_messages_num');
    if (countEl) countEl.textContent = `${chat.message_count} 💬)`;

    const mesEl = wrapper.querySelector('.select_chat_block_mes');
    if (mesEl) mesEl.textContent = chat.preview_message || '';

    const crossEl = wrapper.querySelector('.PastChat_cross');
    if (crossEl) crossEl.setAttribute('file_name', chat.file_name);

    const dateEl = wrapper.querySelector('.chat_messages_date');
    if (dateEl) {
      try {
        dateEl.textContent = timestampToMoment(chat.last_mes).format('lll');
      } catch {
        dateEl.textContent = '';
      }
    }

    return wrapper;
  }

  function renderChatsProgressive(items, ctxInfo, token, options = {}) {
    if (destroyed || token !== activeToken) return;

    cancelPendingRender();

    const container = UI_DOCUMENT.getElementById('select_chat_div');
    const templateSource = UI_DOCUMENT.querySelector('#past_chat_template .select_chat_block_wrapper');
    if (!container || !templateSource) return;

    const { timestampToMoment } = getContextSafe();
    const { preserveScroll = false, syncText = '', expectedTotal = items?.length || 0 } = options;
    const prevScrollTop = preserveScroll ? container.scrollTop : 0;

    container.textContent = '';

    if (!items || items.length === 0) {
      setSyncBanner('');
      const empty = UI_DOCUMENT.createElement('div');
      empty.className = EMPTY_CLASS;
      if (syncText) {
        empty.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> <span></span>`;
        empty.querySelector('span').textContent = syncText;
      } else {
        empty.textContent = '暂无聊天记录';
      }
      container.appendChild(empty);
      return;
    }

    setSyncBanner(syncText);

    // 第一批：立即同步渲染前 15 条
    const firstEnd = Math.min(FIRST_BATCH_SIZE, items.length);
    const firstFrag = UI_DOCUMENT.createDocumentFragment();
    for (let i = 0; i < firstEnd; i++) {
      firstFrag.appendChild(
        buildChatRowElement(templateSource, items[i], ctxInfo.currentChat, ctxInfo.avatarImg, timestampToMoment),
      );
    }
    const firstRowEl = firstFrag.firstElementChild;
    const lastRowEl = firstFrag.lastElementChild;
    container.appendChild(firstFrag);

    // 用首尾元素实际位置计算精确单条步进高度（含 margin / gap，不受空容器 clientHeight 干扰）
    let avgRowHeight = 72;
    if (firstRowEl && lastRowEl) {
      if (firstEnd > 1) {
        const stride = (lastRowEl.getBoundingClientRect().top - firstRowEl.getBoundingClientRect().top) / (firstEnd - 1);
        if (stride > 10) avgRowHeight = stride;
      } else {
        const h = firstRowEl.getBoundingClientRect().height;
        if (h > 10) avgRowHeight = h;
      }
    }

    const totalForSpacer = Math.max(items.length, expectedTotal);
    const remainingTotal = totalForSpacer - firstEnd;

    // 用底部占位撑起最终总高度，让右侧滚动条滑块从首帧即定格在最终大小
    let spacerEl = null;
    let progressEl = null;
    let spacerHeight = 0;
    if (remainingTotal > 0) {
      spacerHeight = Math.round(remainingTotal * avgRowHeight);
      spacerEl = UI_DOCUMENT.createElement('div');
      spacerEl.className = SPACER_CLASS;
      spacerEl.style.height = `${spacerHeight}px`;

      if (firstEnd < items.length) {
        progressEl = UI_DOCUMENT.createElement('div');
        progressEl.className = PROGRESS_CLASS;
        progressEl.textContent = `已加载 ${firstEnd} / ${totalForSpacer} 条，后台加载中…`;
        spacerEl.appendChild(progressEl);
      }
      container.appendChild(spacerEl);
    }

    if (preserveScroll) {
      container.scrollTop = prevScrollTop;
    } else {
      container.scrollTop = 0;
    }

    if (firstEnd >= items.length) {
      return;
    }

    // 剩余条目：后台按帧分批追加，每插一批等量扣减 spacer 高度，保证滑块不抖动
    let index = firstEnd;

    function appendNextChunk() {
      if (destroyed || token !== activeToken || !isPopupVisible()) {
        pendingChunkHandle = null;
        return;
      }

      const end = Math.min(index + CHUNK_SIZE, items.length);
      const frag = UI_DOCUMENT.createDocumentFragment();
      for (; index < end; index++) {
        frag.appendChild(
          buildChatRowElement(templateSource, items[index], ctxInfo.currentChat, ctxInfo.avatarImg, timestampToMoment),
        );
      }

      const batchFirstEl = frag.firstElementChild;
      if (spacerEl && spacerEl.parentNode === container) {
        container.insertBefore(frag, spacerEl);
      } else {
        container.appendChild(frag);
      }
      const addedHeight = (batchFirstEl && spacerEl && spacerEl.parentNode === container)
        ? Math.max(0, spacerEl.getBoundingClientRect().top - batchFirstEl.getBoundingClientRect().top)
        : 0;

      if (index < items.length) {
        if (spacerEl) {
          spacerHeight = Math.max(0, spacerHeight - addedHeight);
          spacerEl.style.height = `${spacerHeight}px`;
        }
        if (progressEl) {
          progressEl.textContent = `已加载 ${index} / ${totalForSpacer} 条，后台加载中…`;
        }
        pendingChunkHandle = scheduleIdle(appendNextChunk);
      } else {
        if (spacerEl) {
          const extraRemaining = totalForSpacer - items.length;
          if (extraRemaining > 0) {
            spacerHeight = Math.max(0, spacerHeight - addedHeight);
            spacerEl.style.height = `${spacerHeight}px`;
            progressEl?.remove();
          } else {
            spacerEl.remove();
          }
        }
        pendingChunkHandle = null;
      }
    }

    pendingChunkHandle = scheduleIdle(appendNextChunk);
  }

  // ==================== 本地 + 全文搜索 ====================

  function filterItemsLocally(items, query) {
    const fragments = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (fragments.length === 0) return items;
    return items.filter(it => {
      const name = (it.file_name || '').toLowerCase();
      const preview = (it.preview_message || '').toLowerCase();
      return fragments.every(f => name.includes(f) || preview.includes(f));
    });
  }

  function mergeSearchResults(localItems, remoteItems) {
    const map = new Map();
    for (const it of remoteItems) {
      map.set(it.file_name, it);
    }
    for (const it of localItems) {
      if (!map.has(it.file_name)) {
        map.set(it.file_name, it);
      }
    }
    return sortChatsDesc(Array.from(map.values()));
  }

  function bindSearchHandler(ctxInfo, sessionToken) {
    const $search = $('#select_chat_search');
    $search.val('').off('input').off(`input${EVENT_NS}`);

    $search.on(`input${EVENT_NS}`, function () {
      if (destroyed || !isPopupVisible()) return;
      const query = String($(this).val() || '');

      if (searchDebounceId !== null) {
        clearTimeout(searchDebounceId);
        searchDebounceId = null;
      }
      if (searchFetchController) {
        searchFetchController.abort();
        searchFetchController = null;
      }

      // 每次搜索刷新渲染 token，中止未完成的旧分批渲染
      const renderToken = ++activeToken;
      const cached = getCached(ctxInfo.key);
      const baseItems = cached ? cached.items : [];

      if (!query.trim()) {
        renderChatsProgressive(baseItems, ctxInfo, renderToken);
        return;
      }

      // 1. 0ms 本地瞬时过滤（文件名 + 预览消息）
      const localMatches = filterItemsLocally(baseItems, query);
      renderChatsProgressive(localMatches, ctxInfo, renderToken, {
        syncText: '全文搜索中…',
      });

      // 2. 防抖后台全文搜索，补齐正文命中
      searchDebounceId = setTimeout(async () => {
        if (destroyed || renderToken !== activeToken || !isPopupVisible()) return;
        const controller = new AbortController();
        searchFetchController = controller;
        try {
          const remoteMatches = await fetchSearchChats(query, ctxInfo, controller.signal);
          if (destroyed || renderToken !== activeToken || !isPopupVisible()) return;
          const merged = mergeSearchResults(localMatches, remoteMatches);
          if (computeSignature(merged) !== computeSignature(localMatches)) {
            renderChatsProgressive(merged, ctxInfo, renderToken);
          } else {
            setSyncBanner('');
            if (merged.length === 0) {
              const container = UI_DOCUMENT.getElementById('select_chat_div');
              if (container) {
                container.textContent = '';
                const empty = UI_DOCUMENT.createElement('div');
                empty.className = EMPTY_CLASS;
                empty.textContent = '未找到匹配的聊天记录';
                container.appendChild(empty);
              }
            }
          }
        } catch (err) {
          if (err?.name === 'AbortError') return;
          console.warn(LOG, '全文搜索失败', err);
          if (renderToken === activeToken) {
            setSyncBanner('');
          }
        } finally {
          if (searchFetchController === controller) {
            searchFetchController = null;
          }
        }
      }, SEARCH_DEBOUNCE_MS);
    });

    // 仅桌面端自动聚焦搜索框，避免移动端弹出软键盘遮挡列表
    const ctx = getContextSafe();
    const isMobile = typeof ctx.isMobile === 'function' ? ctx.isMobile() : false;
    if (!isMobile) {
      setTimeout(() => {
        if (sessionToken === activeToken && isPopupVisible()) {
          $search.trigger('focus').trigger('select');
        }
      }, 60);
    }
  }

  // ==================== 备份浏览器兼容 ====================

  function ensureBackupsBrowser() {
    if (!backupsBrowserLoader) {
      const url = `${UI_WINDOW.location.origin}/scripts/chat-backups.js`;
      backupsBrowserLoader = import(url).catch(err => {
        console.warn(LOG, '加载 chat-backups.js 失败，跳过备份按钮挂载', err);
        return null;
      });
    }
    backupsBrowserLoader.then(mod => {
      if (!destroyed && mod && typeof mod.addChatBackupsBrowser === 'function') {
        mod.addChatBackupsBrowser();
      }
    });
  }

  // ==================== 核心流程：秒开弹窗 + SWR 刷新 ====================

  function hideOptionsMenu() {
    const $options = $('#options');
    if ($options.is(':visible')) {
      $('#options_button').trigger('click');
    }
  }

  function showPopupImmediately() {
    const $popup = $('#shadow_select_chat_popup');
    $popup.stop(true, true).css({ display: 'block', opacity: 1 });
  }

  async function openFastChatManager(ctxInfo) {
    // 终止上一次未完成的渲染和请求
    cancelPendingRender();
    abortActiveRequests();
    if (preloadController) {
      preloadController.abort();
      preloadController = null;
    }

    const token = ++activeToken;

    // 1. 立即收起选项菜单并秒开弹窗
    hideOptionsMenu();
    showPopupImmediately();

    // 2. 绑定搜索框 & 挂载原版备份浏览器（均不阻塞）
    bindSearchHandler(ctxInfo, token);
    ensureBackupsBrowser();

    // 3. 命中缓存则 0ms 立刻渲染前 15 条，未命中则展示加载中
    const cached = getCached(ctxInfo.key);
    if (cached && cached.items.length > 0) {
      renderChatsProgressive(cached.items, ctxInfo, token, {
        syncText: cached.stale ? '正在同步最新列表…' : '',
      });
    } else {
      renderChatsProgressive([], ctxInfo, token, {
        syncText: '正在加载聊天列表…',
      });
    }

    // 4. 后台拉取最新数据并平滑更新
    const controller = new AbortController();
    activeFetchController = controller;

    try {
      let freshItems;
      if (ctxInfo.isGroup) {
        freshItems = await fetchGroupChatsProgressive(
          ctxInfo.group,
          controller.signal,
          (firstBatch, totalCount) => {
            if (destroyed || token !== activeToken || !isPopupVisible()) return;
            // 无缓存时，群组前 15 条一回来立刻上屏，并按总数预先撑起滚动条高度
            if (!cached || cached.items.length === 0) {
              renderChatsProgressive(firstBatch, ctxInfo, token, {
                expectedTotal: totalCount,
                syncText: `已加载 ${firstBatch.length} / ${totalCount} 条，后台拉取剩余记录…`,
              });
            }
          },
        );
      } else {
        freshItems = await fetchCharacterChats(ctxInfo.avatarUrl, controller.signal);
      }

      if (destroyed || controller.signal.aborted) return;

      const prevSig = cached ? cached.signature : '';
      const updated = setCached(ctxInfo.key, freshItems);

      // 若用户已经关闭弹窗或开始搜索，则只静默更新缓存，不覆盖当前视图
      const currentQuery = String($('#select_chat_search').val() || '').trim();
      if (token !== activeToken || !isPopupVisible() || currentQuery) return;

      if (!cached || updated.signature !== prevSig) {
        renderChatsProgressive(updated.items, ctxInfo, token, {
          preserveScroll: Boolean(cached && cached.items.length > 0),
        });
      } else {
        setSyncBanner('');
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.error(LOG, '加载聊天列表失败', err);
      if (token === activeToken && isPopupVisible()) {
        setSyncBanner('');
        if (!cached || cached.items.length === 0) {
          toastr.error('加载聊天列表失败，请重试。');
        }
      }
    } finally {
      if (activeFetchController === controller) {
        activeFetchController = null;
      }
    }
  }

  // ==================== 空闲后台预热 ====================

  function schedulePreload(delayMs = PRELOAD_DELAY_MS) {
    if (destroyed) return;
    if (preloadTimerId !== null) {
      clearTimeout(preloadTimerId);
      preloadTimerId = null;
    }
    if (preloadController) {
      preloadController.abort();
      preloadController = null;
    }

    preloadTimerId = setTimeout(() => {
      preloadTimerId = null;
      if (destroyed || isPopupVisible()) return;

      const ctxInfo = getChatContextInfo();
      if (!ctxInfo) return;

      const cached = getCached(ctxInfo.key);
      if (cached && !cached.stale && Date.now() - cached.ts < 60_000) {
        return;
      }

      const controller = new AbortController();
      preloadController = controller;

      const runner = ctxInfo.isGroup
        ? fetchGroupChatsProgressive(ctxInfo.group, controller.signal)
        : fetchCharacterChats(ctxInfo.avatarUrl, controller.signal);

      runner
        .then(items => {
          if (!destroyed && !controller.signal.aborted) {
            setCached(ctxInfo.key, items);
          }
        })
        .catch(err => {
          if (err?.name !== 'AbortError') {
            console.debug(LOG, '后台预热跳过', err);
          }
        })
        .finally(() => {
          if (preloadController === controller) {
            preloadController = null;
          }
        });
    }, delayMs);
  }

  // ==================== 拦截入口 & 事件绑定 ====================

  function isGeneratingNow() {
    const ctx = getContextSafe();
    if (ctx.streamingProcessor) return true;
    const stopBtn = UI_DOCUMENT.getElementById('mes_stop');
    return Boolean(stopBtn && UI_WINDOW.getComputedStyle(stopBtn).display !== 'none');
  }

  function installClickInterceptor() {
    const $btn = $('#option_select_chat');
    if (!$btn.length) {
      console.warn(LOG, '未找到 #option_select_chat 按钮');
      return;
    }

    $btn.off(`click${EVENT_NS}`).on(`click${EVENT_NS}`, function (event, customData) {
      // 斜杠命令（如 /delchat）、正在生成中、或未选择角色/群组时，放行给原版处理
      if (customData?.fromSlashCommand) return;
      if (isGeneratingNow()) return;

      const ctxInfo = getChatContextInfo();
      if (!ctxInfo) return;

      event.stopImmediatePropagation();
      event.preventDefault();
      openFastChatManager(ctxInfo);
    });

    // 把我们的监听器提到 jQuery click 队列首位，抢在原版 listener 之前执行
    const rawEl = $btn[0];
    const events = $._data && $._data(rawEl, 'events');
    if (events && Array.isArray(events.click) && events.click.length > 1) {
      const ours = events.click.pop();
      events.click.unshift(ours);
    }
  }

  function installLifecycleListeners() {
    // 关闭弹窗或点击切换聊天时，立刻停止后台分批渲染和在途请求
    $('#select_chat_cross')
      .off(`click${EVENT_NS}`)
      .on(`click${EVENT_NS}`, () => {
        activeToken++;
        cancelPendingRender();
        abortActiveRequests();
        setSyncBanner('');
      });

    $(UI_DOCUMENT)
      .off(`click${EVENT_NS}`, '.select_chat_block')
      .on(`click${EVENT_NS}`, '.select_chat_block', e => {
        if ($(e.target).closest('.renameChatButton, .exportChatButton, .exportRawChatButton, .PastChat_cross').length) {
          return;
        }
        activeToken++;
        cancelPendingRender();
        abortActiveRequests();
        setSyncBanner('');
      });

    // 删除/重命名/新建聊天时同步标记缓存过期
    $(UI_DOCUMENT)
      .off(`click${EVENT_NS}`, '.PastChat_cross, .renameChatButton, #newChatFromManageScreenButton')
      .on(`click${EVENT_NS}`, '.PastChat_cross, .renameChatButton, #newChatFromManageScreenButton', () => {
        const ctxInfo = getChatContextInfo();
        if (ctxInfo) markCacheStale(ctxInfo.key);
      });

    // 酒馆事件：聊天切换、消息增删改时自动标记过期并在空闲时预热
    const onChatChanged = () => {
      const ctxInfo = getChatContextInfo();
      if (ctxInfo) {
        markCacheStale(ctxInfo.key);
        schedulePreload(PRELOAD_DELAY_MS);
      }
    };

    const onChatMutated = () => {
      const ctxInfo = getChatContextInfo();
      if (ctxInfo) {
        markCacheStale(ctxInfo.key);
      }
    };

    eventOn(tavern_events.CHAT_CHANGED, onChatChanged);
    eventOn(tavern_events.MESSAGE_SENT, onChatMutated);
    eventOn(tavern_events.MESSAGE_RECEIVED, onChatMutated);
    eventOn(tavern_events.MESSAGE_DELETED, onChatMutated);
    eventOn(tavern_events.MESSAGE_EDITED, onChatMutated);
  }

  function init() {
    injectStyle();
    installClickInterceptor();
    installLifecycleListeners();
    schedulePreload(PRELOAD_DELAY_MS);
    console.info(LOG, '已加载');
  }

  function destroy() {
    destroyed = true;
    activeToken++;
    cancelPendingRender();
    abortActiveRequests();

    if (preloadTimerId !== null) {
      clearTimeout(preloadTimerId);
      preloadTimerId = null;
    }
    if (preloadController) {
      preloadController.abort();
      preloadController = null;
    }

    $('#option_select_chat').off(`click${EVENT_NS}`);
    $('#select_chat_cross').off(`click${EVENT_NS}`);
    $('#select_chat_search').off(`input${EVENT_NS}`);
    $(UI_DOCUMENT).off(EVENT_NS);
    setSyncBanner('');
    removeStyle();
    console.info(LOG, '已卸载');
  }

  $(init);
  $(window).on('pagehide', destroy);
})();
