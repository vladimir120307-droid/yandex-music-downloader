// Music Downloader — попап

document.addEventListener('DOMContentLoaded', () => {
  const { utils, OAUTH_URL } = globalThis.YMD;
  const noTrackEl = document.getElementById('no-track');
  const trackInfoEl = document.getElementById('current-track');
  const titleEl = document.getElementById('track-title');
  const artistEl = document.getElementById('track-artist');
  const downloadBtn = document.getElementById('download-btn');
  const statusEl = document.getElementById('status');
  const urlInput = document.getElementById('url-input');
  const urlHint = document.getElementById('url-hint');
  const pasteBtn = document.getElementById('paste-btn');
  const pasteProgress = document.getElementById('paste-progress');
  const progressFill = document.getElementById('progress-fill');
  const progressText = document.getElementById('progress-text');
  const stopBtn = document.getElementById('stop-btn');

  // Версия и уведомление о новой
  const update = globalThis.YMD.update;
  document.getElementById('footer-version').textContent = 'v' + update.currentVersion();
  const updateBanner = document.getElementById('update-banner');
  update.getAvailable().then((u) => {
    if (!u || u.dismissed) return;
    document.getElementById('update-version').textContent = u.version;
    document.getElementById('update-link').href = u.url;
    updateBanner.style.display = 'block';
  });
  document.getElementById('update-dismiss').addEventListener('click', () => {
    updateBanner.style.display = 'none';
    update.dismiss();
  });

  // ═══ Настройки ═══
  function bindToggle(id, key, byDefault) {
    const el = document.getElementById(id);
    chrome.storage.local.get(key, (d) => { el.checked = d[key] ?? byDefault; });
    el.addEventListener('change', () => chrome.storage.local.set({ [key]: el.checked }));
  }
  bindToggle('save-as-toggle', 'saveAs', false);
  bindToggle('batch-folders-toggle', 'batchFolders', true);
  bindToggle('flac-native-toggle', 'yamFlacNative', true);
  bindToggle('lyrics-toggle', 'yamLyrics', false);

  const qualitySelect = document.getElementById('quality-select');
  chrome.storage.local.get('yamQuality', (d) => { qualitySelect.value = d.yamQuality || 'auto'; });
  qualitySelect.addEventListener('change', () => chrome.storage.local.set({ yamQuality: qualitySelect.value }));

  // ═══ Трек, который играет на странице Яндекс Музыки ═══
  chrome.runtime.sendMessage({ action: 'getCurrentTrack' }, (resp) => {
    if (chrome.runtime.lastError || !resp) return;
    if (resp.success && resp.trackId) {
      noTrackEl.style.display = 'none';
      trackInfoEl.style.display = 'flex';
      titleEl.textContent = resp.title || 'Трек #' + resp.trackId;
      artistEl.textContent = resp.artist || '—';
    } else if (resp.code === 'reload') {
      noTrackEl.textContent = resp.error;
    }
  });

  downloadBtn.addEventListener('click', () => {
    downloadBtn.classList.add('loading');
    statusEl.style.display = 'none';
    chrome.runtime.sendMessage({ action: 'dlCurrentTrack' }, (resp) => {
      downloadBtn.classList.remove('loading');
      if (resp?.success) showStatus('✓ ' + (resp.filename || 'Скачивание начато'), 'success');
      else showError(resp);
    });
  });

  // ═══ Скачивание по ссылке ═══
  let detectTimeout = null;
  urlInput.addEventListener('input', () => {
    clearTimeout(detectTimeout);
    const url = urlInput.value.trim();
    if (!url) { urlHint.textContent = ''; urlHint.className = 'url-hint'; return; }
    detectTimeout = setTimeout(() => {
      chrome.runtime.sendMessage({ action: 'detectUrl', url }, (resp) => {
        urlHint.textContent = resp?.success ? `${resp.displayName} · ${typeLabel(resp.type)}` : (resp?.error || '');
        urlHint.className = 'url-hint ' + (resp?.success ? 'ok' : 'warn');
      });
    }, 200);
  });

  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') pasteBtn.click();
  });

  pasteBtn.addEventListener('click', () => {
    const url = urlInput.value.trim();
    if (!url) { showStatus('Вставьте ссылку', 'error'); return; }
    statusEl.style.display = 'none';
    chrome.runtime.sendMessage({ action: 'startJob', url }, (resp) => {
      if (resp?.started) renderJob(resp.job);
      else showError(resp);
    });
  });

  stopBtn.addEventListener('click', () => {
    stopBtn.disabled = true;
    chrome.runtime.sendMessage({ action: 'stopJob' });
  });

  // Скачивание живёт в background. Попап только показывает его состояние —
  // в том числе если его закрывали и открыли снова.
  function renderJob(job) {
    if (!job?.status) return;
    const active = utils.isJobActive(job);
    pasteProgress.style.display = active ? 'block' : 'none';
    pasteBtn.disabled = active;
    if (active) {
      const percent = job.total ? Math.round(job.downloaded / job.total * 100) : 0;
      progressFill.style.width = Math.max(percent, 3) + '%';
      progressText.textContent = job.total ? `${job.current}/${job.total} · ${job.title || ''}` : job.title;
      progressText.title = job.label;
      return;
    }
    stopBtn.disabled = false;
    if (job.seen) return;
    const { text, type, report } = utils.jobSummary(job);
    if (type === 'error') showError({ error: text, code: job.code }, report);
    else showStatus(text, type);
    chrome.runtime.sendMessage({ action: 'jobSeen' });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'ymdJob') renderJob(msg.job);
  });
  chrome.runtime.sendMessage({ action: 'getJob' }, (job) => {
    if (!chrome.runtime.lastError) renderJob(job);
  });

  // ═══ Доступ к Яндекс Музыке ═══
  const tokenStatus = document.getElementById('token-status');
  const tokenInput = document.getElementById('token-input');
  const tokenSaveBtn = document.getElementById('token-save-btn');
  const tokenClearBtn = document.getElementById('token-clear-btn');
  const tokenSection = document.getElementById('token-section');
  const getTokenBtn = document.getElementById('get-token-btn');

  function refreshTokenStatus() {
    chrome.storage.local.get(['yamToken', 'yamTokenBad'], (d) => {
      const expired = !!d.yamToken && d.yamToken === d.yamTokenBad;
      const ok = !!d.yamToken && !expired;
      tokenStatus.textContent = ok ? '✓ Доступ к Яндекс Музыке есть'
        : expired ? '⚠ Доступ к Яндекс Музыке истёк' : '⚠ Нет доступа к Яндекс Музыке';
      tokenStatus.className = 'token-status ' + (ok ? 'ok' : 'warn');
      if (!ok) tokenSection.open = true;
    });
  }
  refreshTokenStatus();
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.yamToken || changes.yamTokenBad) refreshTokenStatus();
  });

  getTokenBtn.addEventListener('click', () => chrome.tabs.create({ url: OAUTH_URL }));

  tokenSaveBtn.addEventListener('click', () => {
    let raw = (tokenInput.value || '').trim();
    if (!raw) { showStatus('Токен пустой', 'error'); return; }
    // Принимаем полный URL — вытащим access_token из него
    const m = raw.match(/[#&?]access_token=([A-Za-z0-9_.\-]+)/);
    const t = m ? m[1] : raw;
    if (!/^[A-Za-z0-9_.\-]{20,}$/.test(t)) {
      showStatus('Формат токена не похож на правильный', 'error');
      return;
    }
    chrome.storage.local.set({ yamToken: t, yamTokenSource: m ? 'manual-url' : 'manual', yamTokenAt: Date.now() }, () => {
      tokenInput.value = '';
      refreshTokenStatus();
      showStatus('✓ Токен сохранён', 'success');
    });
  });

  tokenClearBtn.addEventListener('click', () => {
    chrome.storage.local.remove(['yamToken', 'yamTokenSource', 'yamTokenAt'], () => {
      refreshTokenStatus();
      showStatus('Токен удалён', 'info');
    });
  });

  function typeLabel(type) {
    switch (type) {
      case 'track': return 'трек';
      case 'album': return 'альбом';
      case 'playlist': return 'плейлист';
      case 'discography': return 'дискография';
      case 'artist': return 'все треки исполнителя';
      case 'chart': return 'чарт';
      default: return type;
    }
  }

  function showStatus(msg, type) {
    statusEl.textContent = msg;
    statusEl.className = 'status ' + type;
    statusEl.style.display = 'block';
  }

  // Проверить API Яндекса с серверов GitHub нельзя (зарубежным IP он отвечает 451),
  // поэтому о поломках узнаём от людей: форма открывается уже заполненной.
  // Если дело не в поломке (истёк доступ, нет сети), её не предлагаем.
  function showError(resp, report = !utils.USER_CODES.has(resp?.code)) {
    const message = resp?.error || 'Ошибка скачивания';
    showStatus(message, 'error');
    if (resp?.code === 'token' || resp?.code === 'auth') tokenSection.open = true;
    if (!report) return;
    const params = new URLSearchParams({
      template: 'bug_report.yml',
      where: 'Расширение (браузер)',
      version: 'v' + update.currentVersion(),
      env: navigator.userAgent,
      console: message.slice(0, 300),
    });
    const link = document.createElement('a');
    link.className = 'status-report';
    link.href = 'https://github.com/vladimir120307-droid/yandex-music-downloader/issues/new?' + params;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'Сообщить об ошибке';
    statusEl.append(document.createElement('br'), link);
  }
});
