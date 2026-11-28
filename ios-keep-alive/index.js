/**
 * iOS 后台保活与完成提醒（酒馆助手脚本）
 * - 仅在 iOS / iPadOS 浏览器生效（Linux / macOS / Windows 桌面端自动跳过）
 * - 全自动：首次轻触页面无感解锁音频，仅在 AI 生成期间播放内存合成静音 WAV 防止切后台/锁屏断连
 * - 生成结束自动停止保活；若此时不在 SillyTavern 页面（切到其他 App / 锁屏），播放轻柔提示音提醒
 */

(() => {
  const LOG_PREFIX = '[iOS后台保活]';
  const SILENCE_DURATION_SEC = 15;
  const MAX_KEEP_ALIVE_MS = 10 * 60 * 1000; // 最长保活兜底：10 分钟
  const STOP_GRACE_MS = 1500; // 生成结束后延迟停播，确保消息渲染与落盘完成

  const parentWin = window.parent || window;
  const parentDoc = parentWin.document || document;

  function isIOSDevice() {
    const nav = parentWin.navigator || navigator;
    const ua = nav.userAgent || '';
    if (/iPhone|iPad|iPod/i.test(ua)) return true;
    // iPadOS 13+ 桌面模式会伪装成 MacIntel，但 maxTouchPoints > 1
    if (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1) return true;
    return false;
  }

  function writeAscii(view, offset, str) {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  function arrayBufferToWavDataUrl(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x4000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return `data:audio/wav;base64,${btoa(binary)}`;
  }

  /**
   * 构造 8kHz / 8-bit 单声道纯静音 WAV Data URL
   * 8-bit PCM 静音中值为 0x80，避免起停爆音
   */
  function createSilenceWavUrl(durationSec) {
    const sampleRate = 8000;
    const numSamples = sampleRate * durationSec;
    const buffer = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buffer);

    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + numSamples, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // PCM format
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true); // byte rate
    view.setUint16(32, 1, true); // block align
    view.setUint16(34, 8, true); // bits per sample
    writeAscii(view, 36, 'data');
    view.setUint32(40, numSamples, true);

    new Uint8Array(buffer, 44).fill(0x80);
    return arrayBufferToWavDataUrl(buffer);
  }

  /**
   * 构造 22.05kHz / 16-bit 轻柔双音提示音 WAV Data URL（A5 -> D6）
   */
  function createChimeWavUrl() {
    const sampleRate = 22050;
    const durationSec = 0.55;
    const numSamples = Math.floor(sampleRate * durationSec);
    const dataSize = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, 'data');
    view.setUint32(40, dataSize, true);

    const notes = [
      { start: 0.0, end: 0.28, freq: 880.0, gain: 0.22 }, // A5
      { start: 0.15, end: 0.52, freq: 1174.66, gain: 0.24 }, // D6
    ];

    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      let sample = 0;

      for (const note of notes) {
        if (t >= note.start && t <= note.end) {
          const dt = t - note.start;
          const dur = note.end - note.start;
          const attack = Math.min(1, dt / 0.008);
          const decay = Math.exp((-5.5 * dt) / dur);
          sample += Math.sin(2 * Math.PI * note.freq * dt) * note.gain * attack * decay;
        }
      }

      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
    }

    return arrayBufferToWavDataUrl(buffer);
  }

  function createHiddenAudio(src, loop) {
    const audio = parentDoc.createElement('audio');
    audio.src = src;
    audio.loop = loop;
    audio.preload = 'auto';
    audio.setAttribute('playsinline', '');
    audio.setAttribute('webkit-playsinline', '');
    audio.style.display = 'none';
    parentDoc.body.appendChild(audio);
    return audio;
  }

  function isPageInBackground() {
    return parentDoc.hidden === true || parentDoc.visibilityState === 'hidden';
  }

  function updateMediaSession(title) {
    try {
      const ms = parentWin.navigator?.mediaSession;
      if (!ms || typeof parentWin.MediaMetadata !== 'function') return;
      ms.metadata = new parentWin.MediaMetadata({
        title,
        artist: 'SillyTavern',
      });
    } catch {
      // 忽略不支持 MediaSession 的环境
    }
  }

  function tryWebNotification() {
    try {
      const Notif = parentWin.Notification;
      if (typeof Notif === 'function' && Notif.permission === 'granted') {
        new Notif('SillyTavern', {
          body: 'AI 回复已完成',
          tag: 'st-ios-keep-alive-done',
        });
      }
    } catch {
      // iOS 非 PWA 环境不支持 Notification，静默跳过
    }
  }

  function init() {
    if (!isIOSDevice()) {
      console.info(`${LOG_PREFIX} 非 iOS 设备，脚本跳过`);
      return;
    }

    console.info(`${LOG_PREFIX} 检测到 iOS 设备，已启用全自动后台保活与完成提醒`);

    const silenceUrl = createSilenceWavUrl(SILENCE_DURATION_SEC);
    const chimeUrl = createChimeWavUrl();

    // 两个独立 audio：先都用 silenceUrl 无感解锁，解锁后再给 chimeAudio 切到提示音
    const silenceAudio = createHiddenAudio(silenceUrl, true);
    const chimeAudio = createHiddenAudio(silenceUrl, false);

    let unlocked = false;
    let unlocking = false;
    let chimeReady = false;
    let disposed = false;

    const activeTasks = new Set();
    let maxTimeoutTimer = null;
    let stopGraceTimer = null;
    let gesturePrewarmTimer = null;

    function clearTimers() {
      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
        maxTimeoutTimer = null;
      }
      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }
      if (gesturePrewarmTimer !== null) {
        clearTimeout(gesturePrewarmTimer);
        gesturePrewarmTimer = null;
      }
    }

    function stopSilenceNow() {
      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }
      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
        maxTimeoutTimer = null;
      }
      try {
        if (!silenceAudio.paused) {
          silenceAudio.pause();
        }
      } catch (err) {
        console.warn(`${LOG_PREFIX} 停止静音保活失败`, err);
      }
    }

    function startSilenceNow() {
      if (disposed) return;

      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }

      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
      }
      maxTimeoutTimer = setTimeout(() => {
        console.warn(`${LOG_PREFIX} 超过 ${MAX_KEEP_ALIVE_MS / 60000} 分钟未收到结束事件，自动停止保活`);
        activeTasks.clear();
        stopSilenceNow();
      }, MAX_KEEP_ALIVE_MS);

      updateMediaSession('AI 正在生成回复…');

      if (!silenceAudio.paused) return;
      const playPromise = silenceAudio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(err => {
          console.warn(`${LOG_PREFIX} 启动静音保活被拦截（等待用户手势解锁）`, err);
        });
      }
    }

    function playCompletionChimeThenStop() {
      updateMediaSession('✅ AI 回复已完成');
      tryWebNotification();

      if (!chimeReady) {
        chimeAudio.src = chimeUrl;
        chimeReady = true;
      }

      let finished = false;
      const finishAfterChime = () => {
        if (finished || disposed) return;
        finished = true;
        chimeAudio.removeEventListener('ended', finishAfterChime);
        if (activeTasks.size === 0) {
          stopSilenceNow();
        }
      };

      chimeAudio.addEventListener('ended', finishAfterChime, { once: true });
      chimeAudio.currentTime = 0;

      const p = chimeAudio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(err => {
          console.warn(`${LOG_PREFIX} 播放完成提示音失败`, err);
          finishAfterChime();
        });
      }

      // 兜底：若 ended 未触发，1.5s 后停止保活
      stopGraceTimer = setTimeout(finishAfterChime, STOP_GRACE_MS);
    }

    function onGenerationBegin(taskKey) {
      if (gesturePrewarmTimer !== null) {
        clearTimeout(gesturePrewarmTimer);
        gesturePrewarmTimer = null;
      }
      activeTasks.add(taskKey);
      startSilenceNow();
    }

    function onGenerationFinish(taskKey, isAborted) {
      activeTasks.delete(taskKey);
      if (activeTasks.size > 0) return;

      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }

      if (isAborted) {
        stopSilenceNow();
        return;
      }

      if (isPageInBackground()) {
        // 不在 SillyTavern 页面时：先播轻提示音，再停静音保活
        playCompletionChimeThenStop();
      } else {
        // 就在前台看回复：不打扰，稍等消息渲染落盘后停止保活
        stopGraceTimer = setTimeout(() => {
          if (activeTasks.size === 0) {
            stopSilenceNow();
          }
        }, STOP_GRACE_MS);
      }
    }

    function unlockAudioOnGesture() {
      if (unlocked || unlocking || disposed) return;
      unlocking = true;

      const p1 = silenceAudio.play();
      const p2 = chimeAudio.play();

      Promise.allSettled([p1, p2]).then(results => {
        unlocking = false;
        const ok1 = results[0]?.status === 'fulfilled';
        const ok2 = results[1]?.status === 'fulfilled';

        if (ok1) {
          unlocked = true;
          if (activeTasks.size === 0 && gesturePrewarmTimer === null) {
            silenceAudio.pause();
          }
        }

        if (ok2) {
          chimeAudio.pause();
          chimeAudio.src = chimeUrl;
          chimeAudio.load();
          chimeReady = true;
        }

        if (unlocked && chimeReady) {
          removeUnlockListeners();
          console.info(`${LOG_PREFIX} 音频通道已无感解锁`);
        }
      });
    }

    // 点击发送/重生成/Swipe 等触发生成的按钮时，同步预热静音保活，双保险规避 iOS 异步手势过期
    const TRIGGER_SELECTOR = '#send_but, #option_regenerate, #option_continue, .swipe_right, .swipe_left, .mes_edit_done';

    function onDocumentClickCapture(event) {
      unlockAudioOnGesture();
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (!target.closest(TRIGGER_SELECTOR)) return;

      startSilenceNow();
      if (gesturePrewarmTimer !== null) {
        clearTimeout(gesturePrewarmTimer);
      }
      // 如果 4 秒内没有真正进入生成流程（例如输入框为空），自动停止预热
      gesturePrewarmTimer = setTimeout(() => {
        gesturePrewarmTimer = null;
        if (activeTasks.size === 0) {
          stopSilenceNow();
        }
      }, 4000);
    }

    function removeUnlockListeners() {
      parentDoc.removeEventListener('touchend', unlockAudioOnGesture, true);
      parentDoc.removeEventListener('keydown', unlockAudioOnGesture, true);
    }

    parentDoc.addEventListener('touchend', unlockAudioOnGesture, true);
    parentDoc.addEventListener('keydown', unlockAudioOnGesture, true);
    parentDoc.addEventListener('click', onDocumentClickCapture, true);

    // 监听酒馆主生成事件
    eventOn(tavern_events.GENERATION_STARTED, (_type, _option, dryRun) => {
      if (dryRun) return;
      onGenerationBegin('tavern');
    });
    eventOn(tavern_events.GENERATION_ENDED, () => {
      onGenerationFinish('tavern', false);
    });
    eventOn(tavern_events.GENERATION_STOPPED, () => {
      onGenerationFinish('tavern', true);
    });

    // 监听酒馆助手脚本触发的生成事件
    eventOn(iframe_events.GENERATION_STARTED, generationId => {
      onGenerationBegin(`iframe:${generationId || 'default'}`);
    });
    eventOn(iframe_events.GENERATION_ENDED, (_text, generationId) => {
      onGenerationFinish(`iframe:${generationId || 'default'}`, false);
    });

    // 卸载清理
    $(window).on('pagehide', () => {
      disposed = true;
      clearTimers();
      removeUnlockListeners();
      parentDoc.removeEventListener('click', onDocumentClickCapture, true);
      stopSilenceNow();
      try {
        chimeAudio.pause();
      } catch {
        // ignore
      }
      silenceAudio.remove();
      chimeAudio.remove();
    });
  }

  $(() => {
    errorCatched(init)();
  });
})();
