// Music Downloader — кнопки на страницах music.yandex.*
// Здесь только интерфейс: само скачивание идёт в background.js, поэтому
// страницу можно обновить или закрыть.

(function () {
  'use strict';

  // Пока вкладка грузится, скрипт могут подключить дважды: сам браузер и
  // background после установки. Второй экземпляр качал бы всё ещё раз.
  if (globalThis.ymdPageReady) return;
  globalThis.ymdPageReady = true;

  const DOWNLOAD_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
  const { registry, utils } = globalThis.YMD;

  // Скрипт подключают и в уже открытую вкладку — убираем то, что осталось от прежнего
  document.querySelectorAll('#ymd-fab, #ymd-notif, .ymd-dl-btn, .ymd-page-btn').forEach(el => el.remove());

  // ═══════════════════════════════════════
  // СВЯЗЬ С РАСШИРЕНИЕМ
  // ═══════════════════════════════════════

  const RELOAD_ERROR = { success: false, code: 'reload', error: 'Расширение обновилось. Обновите страницу (F5)' };

  // После обновления расширения скрипт на открытой странице от него отрезан
  const alive = () => !!chrome.runtime?.id;

  async function ask(message) {
    if (!alive()) return RELOAD_ERROR;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (e) {
      return alive() ? { success: false, error: e.message } : RELOAD_ERROR;
    }
  }

  // ═══════════════════════════════════════
  // ЧТО НА СТРАНИЦЕ
  // ═══════════════════════════════════════

  function parseTrackLink(link) {
    const href = link?.getAttribute('href') || '';
    const trackId = href.match(/\/track\/(\d+)/)?.[1];
    return trackId ? { trackId, albumId: href.match(/\/album\/(\d+)/)?.[1] || null } : null;
  }

  function getCurrentPlayerInfo() {
    const players = ['[class*="PlayerBarDesktop"]', '[class*="PlayerBar"]', '.player-controls'];
    let track = null, title = '', artist = '';
    for (const sel of players) {
      for (const link of document.querySelectorAll(`${sel} a[href*="/track/"]`)) {
        track = parseTrackLink(link);
        if (track) break;
      }
      if (track) break;
    }
    for (const sel of players) {
      const c = document.querySelector(sel);
      if (!c) continue;
      title = c.querySelector('[class*="Meta_title"], a[class*="title"]')?.textContent.trim() || '';
      artist = c.querySelector('[class*="Meta_artist"], [class*="artist"]')?.textContent.trim() || '';
      if (title) break;
    }
    return { trackId: track?.trackId || null, albumId: track?.albumId || null, title, artist };
  }

  // Альбом, плейлист, исполнитель или чарт, открытые сейчас
  function currentPage() {
    const detected = registry.detectByUrl(location.href);
    if (!detected || detected.parsed.type === 'track') return null;
    const label = {
      album: 'Скачать альбом', playlist: 'Скачать плейлист', chart: 'Скачать чарт', artist: 'Скачать все треки',
    }[detected.parsed.type];
    return { key: registry.keyOf(detected), label };
  }

  // ═══════════════════════════════════════
  // СКАЧИВАНИЕ
  // ═══════════════════════════════════════

  async function downloadTrack(info) {
    showNotification('Скачиваю…', 'loading');
    const res = await ask({ action: 'downloadPageTrack', trackId: info.trackId, albumId: info.albumId });
    if (res?.success) showNotification(`✓ ${res.filename}${res.quality ? ` [${res.quality}]` : ''}`, 'success');
    else showError(res);
    return res;
  }

  async function downloadCurrentTrack() {
    const info = getCurrentPlayerInfo();
    if (!info.trackId) {
      const error = 'Сначала включите трек';
      showNotification(error, 'error');
      return { success: false, code: 'unsupported', error };
    }
    return downloadTrack(info);
  }

  // Состояние альбома или плейлиста, который качается в background
  let job = null;

  function onJob(next) {
    const finished = utils.isJobActive(job) && next && !utils.isJobActive(next);
    job = next;
    renderPageButton();
    if (!finished) return;
    const { text, type } = utils.jobSummary(next);
    if (type === 'error') showError({ error: text, code: next.code });
    else showNotification(text, type === 'info' ? 'loading' : 'success', 8000);
  }

  // ═══════════════════════════════════════
  // КНОПКИ
  // ═══════════════════════════════════════

  function createFAB() {
    const fab = document.createElement('button');
    fab.id = 'ymd-fab';
    fab.title = 'Скачать текущий трек (зажмите и тяните, чтобы переместить)';
    fab.innerHTML = DOWNLOAD_SVG.replace(/(width|height)="16"/g, '$1="22"');
    document.body.appendChild(fab);

    const FAB_SIZE = 48, MARGIN = 8, DRAG_THRESHOLD = 4;

    function applyPos(left, top) {
      const maxL = window.innerWidth - FAB_SIZE - MARGIN;
      const maxT = window.innerHeight - FAB_SIZE - MARGIN;
      fab.style.left = Math.max(MARGIN, Math.min(maxL, left)) + 'px';
      fab.style.top = Math.max(MARGIN, Math.min(maxT, top)) + 'px';
      fab.style.right = 'auto';
      fab.style.bottom = 'auto';
    }

    try {
      const saved = JSON.parse(localStorage.getItem('ymd-fab-pos') || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) applyPos(saved.left, saved.top);
    } catch { /* ignore */ }

    window.addEventListener('resize', () => {
      if (fab.style.left) applyPos(parseFloat(fab.style.left), parseFloat(fab.style.top));
    });

    let dragging = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;
    fab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true; moved = false;
      sx = e.clientX; sy = e.clientY;
      const r = fab.getBoundingClientRect(); ox = r.left; oy = r.top;
      fab.setPointerCapture(e.pointerId); e.preventDefault();
    });
    fab.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      moved = true; fab.classList.add('ymd-dragging'); applyPos(ox + dx, oy + dy);
    });
    fab.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false; fab.classList.remove('ymd-dragging');
      try { fab.releasePointerCapture(e.pointerId); } catch {}
      if (moved) {
        try { localStorage.setItem('ymd-fab-pos', JSON.stringify({ left: parseFloat(fab.style.left), top: parseFloat(fab.style.top) })); } catch {}
      }
    });
    fab.addEventListener('click', async (e) => {
      if (moved) { e.preventDefault(); e.stopPropagation(); moved = false; return; }
      // Повторные нажатия, пока качается, давали копии того же трека
      if (fab.classList.contains('ymd-loading')) return;
      fab.classList.add('ymd-loading');
      await downloadCurrentTrack();
      fab.classList.remove('ymd-loading');
    });
  }

  function flash(el, ok) {
    const cls = ok ? 'ymd-success' : 'ymd-error';
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), 3000);
  }

  function injectTrackButtons() {
    document.querySelectorAll('[class*="CommonTrack_root"]').forEach(row => {
      if (row.querySelector('.ymd-dl-btn')) return;
      const trackLink = () => parseTrackLink(row.querySelector('a[href*="/track/"]'));
      if (!trackLink()) return;
      const btn = document.createElement('button');
      btn.className = 'ymd-dl-btn'; btn.innerHTML = DOWNLOAD_SVG; btn.title = 'Скачать';
      btn.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        // Сайт переиспользует строки списка при прокрутке: какой трек в строке
        // сейчас, узнаём в момент нажатия
        const info = trackLink();
        if (!info || btn.classList.contains('ymd-loading')) return;
        btn.classList.add('ymd-loading');
        const res = await downloadTrack(info);
        btn.classList.remove('ymd-loading');
        flash(btn, res?.success);
      });
      const controls = row.querySelector('[class*="CommonControlsBar"]');
      if (controls) { controls.appendChild(btn); return; }
      row.style.position = row.style.position || 'relative';
      btn.style.cssText = 'position:absolute;right:8px;top:50%;transform:translateY(-50%)';
      row.appendChild(btn);
    });
  }

  // Селекторы Я.Музыки меняются, ищем широко
  const HEADER_SELECTOR =
    '[class*="PageHeaderPlaylist"], [class*="PageHeaderBase"], [class*="CommonPageHeader"], ' +
    '[class*="PageAlbum"], [class*="PageHeader"], [class*="Header_root"], ' +
    '[data-test-id*="HEADER"], main h1, [class*="d-generic-page-head"]';

  function injectPageButton() {
    let btn = document.querySelector('.ymd-page-btn');
    if (!currentPage()) { btn?.remove(); return; }
    if (!btn) {
      btn = document.createElement('button');
      btn.className = 'ymd-page-btn';
      btn.innerHTML = `${DOWNLOAD_SVG} <span></span>`;
      btn.addEventListener('click', onPageButtonClick);
    }
    const header = document.querySelector(HEADER_SELECTOR);
    if (header) {
      // Заголовок мог появиться позже кнопки — тогда переносим её на место
      if (!btn.isConnected || btn.parentElement === document.body) {
        btn.classList.remove('ymd-floating');
        header.appendChild(btn);
      }
    } else if (!btn.isConnected) {
      btn.classList.add('ymd-floating');
      document.body.appendChild(btn);
    }
    renderPageButton();
  }

  function renderPageButton() {
    const btn = document.querySelector('.ymd-page-btn');
    const page = btn && currentPage();
    if (!page) return;
    const mine = job?.key === page.key && utils.isJobActive(job);
    btn.classList.toggle('ymd-running', mine);
    const text = !mine ? page.label : job.total ? `Остановить · ${job.current}/${job.total}` : 'Остановить';
    const span = btn.querySelector('span');
    // Каждая запись в DOM снова будит наблюдатель за страницей
    if (span.textContent !== text) span.textContent = text;
  }

  async function onPageButtonClick(e) {
    e.preventDefault(); e.stopPropagation();
    // Второй щелчок двойного: кнопка уже стала «Остановить», и он отменял бы скачивание
    if (e.detail > 1) return;
    const page = currentPage();
    if (!page) return;
    if (job?.key === page.key && utils.isJobActive(job)) {
      await ask({ action: 'stopJob' });
      return;
    }
    const btn = e.currentTarget;
    const res = await ask({ action: 'startJob', url: location.href });
    if (res?.started) showNotification('Качаю. Прогресс — на кнопке и на значке расширения', 'loading', 5000);
    else { showError(res); flash(btn, false); }
  }

  // ═══════════════════════════════════════
  // УВЕДОМЛЕНИЯ
  // ═══════════════════════════════════════

  let notifTimer = null;

  // Без ms «loading» висит до следующего уведомления, остальные — 4 секунды
  function showNotification(text, type, ms) {
    let el = document.getElementById('ymd-notif');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ymd-notif';
      el.title = 'Нажмите, чтобы скрыть';
      el.addEventListener('click', () => { el.style.display = 'none'; });
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.className = 'ymd-notif ymd-notif-' + type;
    el.style.display = 'block';
    clearTimeout(notifTimer);
    const hideAfter = ms || (type === 'loading' ? 0 : 4000);
    if (hideAfter) notifTimer = setTimeout(() => { el.style.display = 'none'; }, hideAfter);
    return el;
  }

  function showError(res) {
    const needAccess = res?.code === 'token' || res?.code === 'auth';
    const el = showNotification(res?.error || 'Не получилось скачать', 'error', needAccess ? 20000 : 8000);
    if (!needAccess) return;
    const btn = document.createElement('button');
    btn.className = 'ymd-notif-btn';
    btn.textContent = 'Получить доступ';
    btn.addEventListener('click', () => ask({ action: 'openTokenPage' }));
    el.append(btn);
  }

  // ═══════════════════════════════════════
  // ЗАПУСК
  // ═══════════════════════════════════════

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'ymdJob') { onJob(message.job); return; }
    if (message.action === 'getPlayerInfo') {
      const info = getCurrentPlayerInfo();
      sendResponse({ ...info, success: !!info.trackId });
    }
    if (message.action === 'dlCurrentTrack') {
      downloadCurrentTrack().then(sendResponse);
      return true;
    }
  });

  // Человек вернулся со страницы «Разрешить доступ» — говорим, что всё готово
  function announceToken() { showNotification('✓ Доступ к Яндекс Музыке получен, можно скачивать', 'success', 8000); }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.yamToken?.newValue) announceToken();
  });
  chrome.storage.local.get(['yamToken', 'yamTokenAt']).then(({ yamToken, yamTokenAt }) => {
    if (yamToken && Date.now() - yamTokenAt < 15000) announceToken();
  });

  ask({ action: 'getJob' }).then((current) => { if (current?.status) onJob(current); });

  createFAB();
  injectTrackButtons();
  injectPageButton();

  // Я.Музыка — тяжёлая SPA, DOM меняется тысячи раз, поэтому не чаще раза в 300 мс
  let debounceTimer = null;
  const observer = new MutationObserver(() => {
    debounceTimer ??= setTimeout(() => {
      debounceTimer = null;
      if (!alive()) { retire(); return; }
      injectTrackButtons();
      injectPageButton();
    }, 300);
  });
  observer.observe(document.body, { childList: true, subtree: true });

  let lastUrl = location.href;
  const urlTimer = setInterval(() => {
    if (!alive()) { retire(); return; }
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    document.querySelector('.ymd-page-btn')?.remove();
    setTimeout(() => { injectTrackButtons(); injectPageButton(); }, 1500);
  }, 500);

  // Расширение обновилось: новый скрипт поставит свои кнопки, этот им не мешает
  function retire() {
    observer.disconnect();
    clearInterval(urlTimer);
  }
})();
