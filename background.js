// Music Downloader — Background Service Worker.
// Всё скачивание идёт здесь, и со страницы, и по ссылке из попапа: вкладку и
// попап можно закрыть, альбом докачается.

importScripts(
  'lib/md5.js',
  'lib/core.js',
  'lib/id3.js',
  'lib/mp4cover.js',
  'lib/flacremux.js',
  'services/yandex.js',
  'services/bandcamp.js',
  'services/soundcloud.js',
  'lib/update.js',
);

const { fail, sleep, STOP_CODES, RETRY_CODES, isJobActive, jobSummary } = globalThis.YMD.utils;

// Адреса Яндекс Музыки — те же, на которых работают кнопки
const YANDEX_PAGES = chrome.runtime.getManifest().content_scripts[0].matches;

// После установки кнопки должны появиться и в уже открытых вкладках. При
// обновлении с версий до 3.15 в них ещё работает старый скрипт, он мешал бы
// новому — там попап подскажет обновить страницу.
chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  const [major, minor] = String(previousVersion || '0.0').split('.').map(Number);
  const oldScriptLeaves = major > 3 || (major === 3 && minor >= 15);
  if (reason !== 'install' && !(reason === 'update' && oldScriptLeaves)) return;
  const { js, css } = chrome.runtime.getManifest().content_scripts[0];
  for (const tab of await chrome.tabs.query({ url: YANDEX_PAGES })) {
    const target = { tabId: tab.id };
    try {
      await chrome.scripting.insertCSS({ target, files: css });
      await chrome.scripting.executeScript({ target, files: js });
    } catch (e) { console.warn('[YMD] вкладка не подключена:', e.message); }
  }
});

// ═══════════════════════════════════════
// ТОКЕН ЯНДЕКС МУЗЫКИ
// ═══════════════════════════════════════
// После «Разрешить» Яндекс возвращает человека на music.yandex.ru/#access_token=…
// Смотрим только домены Яндекс Музыки: такой же параметр бывает в адресах
// других сайтов, и чужой токен затирал настоящий.

const TOKEN_RE = /[#&?]access_token=([A-Za-z0-9_.\-]{20,})/;

chrome.tabs.onUpdated.addListener(async (tabId, { url }) => {
  // Именно новый адрес вкладки: в открытой странице старый токен остаётся в
  // адресе и иначе возвращался бы поверх нового.
  const token = url && url.match(TOKEN_RE)?.[1];
  if (!token || !/^music\.yandex\.[a-z]+$/.test(new URL(url).hostname)) return;
  const { yamToken } = await chrome.storage.local.get('yamToken');
  if (yamToken === token) return;
  await chrome.storage.local.set({ yamToken: token, yamTokenSource: 'oauth-redirect', yamTokenAt: Date.now() });
  setBadge('✓', '#4caf50');
  setTimeout(showJobBadge, 6000);
});

// ═══════════════════════════════════════
// СЛУЖЕБНОЕ
// ═══════════════════════════════════════

// Chrome останавливает service worker через 30 секунд без событий, и сетевой
// запрос событием не считается: закрыл попап — и альбом молча обрывался на
// первом же долгом треке. Пока идёт скачивание, раз в 20 секунд трогаем API.
let busyCount = 0;
let keepAliveTimer = null;

async function withKeepAlive(fn) {
  if (busyCount++ === 0) keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  try {
    return await fn();
  } finally {
    if (--busyCount === 0) clearInterval(keepAliveTimer);
  }
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeTextColor?.({ color: color === '#ffdb4d' ? '#0d0d1a' : '#ffffff' });
}

function resetBadge() {
  chrome.action.setBadgeText({ text: '' });
  globalThis.YMD.update.refreshBadge().catch(() => {});
}

// ═══════════════════════════════════════
// ЗАГРУЗКИ БРАУЗЕРА
// ═══════════════════════════════════════

// Слушатель onDeterminingFilename обязан называть свои загрузки ЯВНО. Chrome
// начинает выбирать имя раньше, чем к нему доходит filename из
// chrome.downloads.download, и без этого сохраняет «Без названия»
// (обсуждение #12), а Я.Браузер — «Загруженное» (issue #47).
const expectedNames = new Map();  // url → filename

function takeExpectedName(url) {
  const name = expectedNames.get(url) || '';
  expectedNames.delete(url);
  return name;
}

chrome.downloads.onDeterminingFilename?.addListener((item, suggest) => {
  // Чужие загрузки не трогаем. byExtensionId может быть ещё не заполнен
  // (та же гонка), поэтому свои узнаём по URL.
  if (item.byExtensionId && item.byExtensionId !== chrome.runtime.id) { suggest(); return; }
  const name = takeExpectedName(item.url) || takeExpectedName(item.finalUrl);
  if (name) suggest({ filename: name });
  else suggest();
});

async function startDownload(url, filename, saveAs) {
  expectedNames.set(url, filename);
  // Если событие так и не пришло, не копим записи вечно
  while (expectedNames.size > 30) expectedNames.delete(expectedNames.keys().next().value);
  try {
    return await chrome.downloads.download({ url, filename, saveAs: !!saveAs });
  } catch (e) {
    expectedNames.delete(url);
    throw e;
  }
}

const finishWaiters = new Map();  // downloadId → resolve
const blobUrls = new Map();       // downloadId → blob: URL, который пора освободить

function take(map, id) {
  const value = map.get(id);
  map.delete(id);
  return value;
}

function releaseBlobOf(id) {
  const url = take(blobUrls, id);
  if (url) releaseBlobUrl(url);
  return !!url;
}

// Один постоянный слушатель: он сработает, даже если service worker успели
// остановить, пока человек выбирал папку. Раньше память после этого не
// освобождалась до закрытия браузера.
chrome.downloads.onChanged.addListener(async ({ id, state, error }) => {
  if (state?.current !== 'complete' && state?.current !== 'interrupted') return;
  // Итог берём из самого события: другое расширение («чистый список загрузок»)
  // может стереть запись раньше, чем мы её прочитаем.
  const finish = take(finishWaiters, id);
  const released = releaseBlobOf(id);
  const [item] = await chrome.downloads.search({ id }).catch(() => []);
  finish?.(item || { state: state.current, error: error?.current });
  if (!item) return;
  if (!released && item.url.startsWith('blob:' + chrome.runtime.getURL(''))) releaseBlobUrl(item.url);
  // data: URL живёт в памяти браузера, пока запись есть в списке загрузок.
  // Файл при этом остаётся на месте.
  if (item.url.startsWith('data:') && item.byExtensionId === chrome.runtime.id) chrome.downloads.erase({ id });
});

// Незаконченную загрузку стёрли из списка — файла не будет
chrome.downloads.onErased.addListener((id) => {
  take(finishWaiters, id)?.({ state: 'interrupted', error: 'USER_CANCELED' });
  releaseBlobOf(id);
});

// Ждём, пока файл действительно окажется на диске: диск мог кончиться, запись
// могла быть запрещена, а раньше это считалось успехом. null — итог неизвестен.
function waitForDownload(id, ms) {
  return new Promise((resolve) => {
    const finish = (item) => {
      clearTimeout(timer);
      clearInterval(poll);
      finishWaiters.delete(id);
      if (item) releaseBlobOf(id);
      resolve(item || null);
    };
    const check = async () => {
      const [item] = await chrome.downloads.search({ id });
      if (item && item.state !== 'in_progress') finish(item);
    };
    const timer = setTimeout(finish, ms);
    // Если событие потеряется, альбом не должен стоять три минуты на готовом файле
    const poll = setInterval(check, 5000);
    finishWaiters.set(id, finish);
    check();
  });
}

// Вместо нашего имени — номер blob-ссылки, «Загруженное» или «Без названия»
function isNameLost(file, path, url) {
  const name = file.split(/[\\/]/).pop();
  if (!/\.(mp3|flac|m4a|aac|opus)$/i.test(name)) return true;
  const generic = name.startsWith(url.split('/').pop()) || /^(загруженн|без названия|download|unnamed|untitled)/i.test(name);
  return generic && !name.startsWith(path.split('/').pop().slice(0, 12));
}

function interruptedError(reason) {
  if (reason === 'USER_CANCELED') return fail('cancelled', 'Сохранение отменено в браузере или менеджером загрузок');
  if (reason === 'FILE_NO_SPACE') return fail('disk', 'На диске закончилось место');
  if (/^FILE_/.test(reason || '')) {
    return fail('disk', `Браузер не смог записать файл (${reason}). Проверьте папку загрузок и антивирус`);
  }
  return new Error(`Браузер прервал сохранение файла (${reason || 'неизвестная причина'})`);
}

// ═══════════════════════════════════════
// OFFSCREEN: blob: URL ДЛЯ СОХРАНЕНИЯ
// ═══════════════════════════════════════

let offscreenReady = null;

// Общий на всех: два одновременных скачивания иначе не дожидались загрузки
// документа, и одно из них падало.
function ensureOffscreen() {
  offscreenReady ??= createOffscreen().finally(() => { offscreenReady = null; });
  return offscreenReady;
}

async function createOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Создание blob: URL для сохранения аудиофайлов.',
    });
  } catch (e) {
    // «Only a single offscreen document may be created» — значит, уже есть
    if (!/single offscreen|already/i.test(e.message || '')) throw e;
  }
}

async function findOffscreenClient() {
  const url = chrome.runtime.getURL('offscreen.html');
  for (let i = 0; i < 30; i++) {
    const list = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
    const client = list.find(c => c.url === url);
    if (client) return client;
    await sleep(100);
  }
  throw new Error('служебная страница расширения не открылась');
}

// Передаёт байты без копирования: после вызова bytes пуст
async function makeBlobUrl(bytes, mime) {
  if (!chrome.offscreen) throw new Error('offscreen API недоступен');
  await ensureOffscreen();
  const client = await findOffscreenClient();
  const buffer = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;

  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error('служебная страница расширения не ответила'));
    }, 30000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      port1.close();
      if (late) { if (data?.url) releaseBlobUrl(data.url); return; }
      if (data?.ok) resolve(data.url);
      else reject(new Error(data?.error || 'не удалось создать blob'));
    };
    client.postMessage({ target: 'offscreen', action: 'makeBlobUrl', buffer, mime }, [buffer, port2]);
  });
}

function releaseBlobUrl(url) {
  chrome.runtime.sendMessage({ target: 'offscreen', action: 'revokeBlobUrl', url }).catch(() => {});
}

// ═══════════════════════════════════════
// ПОЛУЧЕНИЕ И СОХРАНЕНИЕ АУДИО
// ═══════════════════════════════════════

// Скачивает файл целиком. Таймаут — на простой, а не на всё сразу: большой
// FLAC на медленном интернете качается долго, но не должен висеть вечно, если
// сервер замолчал на середине.
async function fetchBytes(url, { idleMs = 30000, tries = 2, signal } = {}) {
  for (let attempt = 1; ; attempt++) {
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    let timer = setTimeout(stop, idleMs);
    let error;
    try {
      if (signal?.aborted) throw fail('stopped', 'Остановлено');
      signal?.addEventListener('abort', stop);
      // redirect: 'follow' — Яндекс отвечает 308 на часть треков и уводит на
      // другой CDN-узел. Без этого файл сохранялся пустым (обсуждение #51).
      const r = await fetch(url, { credentials: 'omit', redirect: 'follow', signal: ctrl.signal });
      if (!r.ok) {
        const temporary = r.status === 429 || r.status >= 500;
        throw fail(temporary ? 'temp' : 'http', `Сервер ответил ${r.status} при скачивании аудио`);
      }
      const parts = [];
      let size = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        size += value.length;
        clearTimeout(timer);
        timer = setTimeout(stop, idleMs);
      }
      const out = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { out.set(part, offset); offset += part.length; }
      return out;
    } catch (e) {
      if (signal?.aborted) error = fail('stopped', 'Остановлено');
      else if (e.code && typeof e.code === 'string') error = e;
      else if (ctrl.signal.aborted) error = fail('net', 'Сервер перестал отвечать во время скачивания');
      else error = fail('net', 'Соединение оборвалось во время скачивания');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
    if (!RETRY_CODES.has(error.code) || attempt >= tries) throw error;
    await sleep(globalThis.YMD.utils.retryDelay * 2);
  }
}

// HLS: плейлист со списком кусочков (SoundCloud). Склеиваем их в один файл.
async function fetchHls(url, opts) {
  const text = new TextDecoder().decode(await fetchBytes(url, opts));
  if (/#EXT-X-KEY:(?!METHOD=NONE)/.test(text)) throw fail('drm', 'Этот трек защищён от скачивания');
  if (/BYTERANGE/.test(text)) throw new Error('Неизвестный формат потока (BYTERANGE)');
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (!lines.length) throw new Error('Пустой список фрагментов аудио');
  if (/#EXT-X-STREAM-INF/.test(text)) return fetchHls(new URL(lines[0], url).href, opts);

  const init = text.match(/#EXT-X-MAP:.*?URI="([^"]+)"/)?.[1];
  const urls = [...(init ? [init] : []), ...lines].map(l => new URL(l, url).href);
  const parts = [];
  for (const u of urls) parts.push(await fetchBytes(u, { ...opts, tries: 3 }));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

async function decryptAesCtr(bytes, hexKey) {
  const raw = new Uint8Array(hexKey.match(/../g).map(h => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-CTR' }, false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: new Uint8Array(16), length: 32 }, key, bytes
  ));
}

// Настоящий контейнер по первым байтам: полю codec из API верить нельзя,
// Яндекс зовёт «flac» и FLAC внутри MP4.
function detectContainer(b) {
  if (!b || b.length < 12) return 'unknown';
  if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return 'flac';  // fLaC
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'm4a';   // ....ftyp
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'mp3';                    // ID3
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'mp3';                            // кадр MPEG
  return 'unknown';
}

const MIME = { mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4' };

function coverUriToHttps(uri, size) {
  return (uri.startsWith('http') ? uri : 'https://' + uri).replace('%%', size);
}

// Скачать, расшифровать, вшить теги и обложку, сохранить.
//
// opts:
//   url, hls   — ссылка на аудио; hls — это плейлист с кусочками
//   key        — hex-ключ AES-CTR, если файл зашифрован
//   filename   — путь внутри папки загрузок, расширение поправим по содержимому
//   flacNative — достать FLAC из MP4 в настоящий .flac
//   title, artist, album, albumArtist, year, genre, trackNum, trackTotal,
//   discNum, lyrics, coverUri — теги
//   saveAs     — спросить, куда сохранить
//   signal     — остановка по кнопке
async function downloadAndTag(opts) {
  const { signal } = opts;
  let bytes = opts.hls ? await fetchHls(opts.url, { signal }) : await fetchBytes(opts.url, { signal });

  // Лучше честная ошибка, чем молча сохранённый пустой файл
  if (bytes.length < 1024) {
    throw fail('empty', `Аудио скачалось пустым (${bytes.length} байт). Обновите страницу и попробуйте снова`);
  }
  if (opts.key) bytes = await decryptAesCtr(bytes, opts.key);

  let container = detectContainer(bytes);
  const debug = { codec: opts.codec || '', container, tagged: false };

  let cover = null;
  if (opts.coverUri && (container === 'mp3' || container === 'm4a')) {
    try {
      cover = await fetchBytes(coverUriToHttps(opts.coverUri, '600x600'), { signal });
      debug.coverBytes = cover.length;
    } catch (e) {
      if (e.code === 'stopped') throw e;
      debug.coverError = e.message;
    }
  }
  const tags = {
    title: opts.title, artist: opts.artist, album: opts.album, albumArtist: opts.albumArtist,
    year: opts.year, genre: opts.genre, trackNum: opts.trackNum, trackTotal: opts.trackTotal,
    discNum: opts.discNum, lyrics: opts.lyrics,
    cover, coverMime: cover && cover[0] === 0x89 ? 'image/png' : 'image/jpeg',
  };
  const hasTags = !!(cover || opts.title || opts.artist || opts.album || opts.lyrics);

  if (container === 'mp3' && hasTags) {
    try {
      bytes = globalThis.YMD_ID3.prependID3v2ToMP3(bytes, globalThis.YMD_ID3.buildID3v2(tags));
      debug.tagged = true;
    } catch (e) { debug.tagError = e.message; }
  }
  if (container === 'm4a' && opts.flacNative) {
    try {
      // Бросит ошибку, если внутри не FLAC (например, AAC) — тогда остаёмся на .m4a
      bytes = globalThis.YMD_FLACREMUX.remux(bytes, tags);
      container = 'flac';
      debug.remuxed = debug.tagged = true;
    } catch (e) { debug.remuxError = e.message; }
  }
  if (container === 'm4a' && hasTags) {
    try {
      bytes = globalThis.YMD_MP4.addCoverToMp4(bytes, tags);
      debug.tagged = true;
    } catch (e) { debug.tagError = e.message; }
  }
  if (debug.tagError || debug.coverError) console.warn('[YMD] теги:', debug.tagError, debug.coverError);
  if (signal?.aborted) throw fail('stopped', 'Остановлено');

  const path = globalThis.YMD.utils.safePath(opts.filename, container === 'unknown' ? '' : container);
  const size = bytes.length;
  const saved = await saveBytes(bytes, MIME[container] || 'application/octet-stream', path, opts.saveAs);
  Object.assign(debug, { via: saved.via, blobError: saved.blobError });

  if (saved.misnamed && !opts.retried) {
    // Я.Браузер когда-то сохранял blob: под именем «Загруженное» (issue #47).
    // Если это повторилось, в этом браузере дальше сохраняем через data: URL.
    await chrome.storage.local.set({ ymdDataUrls: true });
    await chrome.downloads.removeFile(saved.downloadId).catch(() => {});
    return downloadAndTag({ ...opts, retried: true });
  }
  return { ok: true, downloadId: saved.downloadId, size, filename: path.split('/').pop(), debug };
}

const DATA_URL_LIMIT = 64 * 1024 * 1024;

// Основной путь — blob: URL. data: URL — запасной: каждый такой файл оседает в
// памяти самого браузера, и на длинном плейлисте он падал (issue #80).
async function saveBytes(bytes, mime, path, saveAs) {
  const size = bytes.length;
  let url = '';
  let via = 'offscreen-blob';
  let blobError;
  const { ymdDataUrls } = await chrome.storage.local.get('ymdDataUrls');
  if (!ymdDataUrls) {
    try {
      url = await makeBlobUrl(bytes, mime);
    } catch (e) {
      blobError = e.message;
      // Байты уже переданы (длина стала 0) — сохранять нечего. Раньше здесь
      // получался пустой файл с отметкой «скачано».
      if (bytes.length !== size || size > DATA_URL_LIMIT) {
        throw new Error('Не удалось подготовить файл к сохранению: ' + e.message);
      }
    }
  }
  if (!url) {
    via = 'data-url';
    url = `data:${mime};base64,${bytesToBase64(bytes)}`;
  }

  let downloadId;
  try {
    downloadId = await startDownload(url, path, saveAs);
  } catch (e) {
    if (via === 'offscreen-blob') releaseBlobUrl(url);
    throw e;
  }
  if (via === 'offscreen-blob') blobUrls.set(downloadId, url);
  // В окне «Сохранить как» человек может думать сколько угодно
  if (saveAs) return { downloadId, via, blobError };

  const item = await waitForDownload(downloadId, 3 * 60 * 1000);
  if (item?.state === 'interrupted') throw interruptedError(item.error);
  const misnamed = via === 'offscreen-blob' && !!item?.filename && isNameLost(item.filename, path, url);
  return { downloadId, via, blobError, misnamed };
}

// Частями: String.fromCharCode.apply падает на больших массивах
function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// ═══════════════════════════════════════
// ОДИН ТРЕК
// ═══════════════════════════════════════

function getPrefs() {
  return chrome.storage.local.get(['saveAs', 'yamFlacNative', 'yamLyrics', 'batchFolders']);
}

// Кнопка «Остановить» срабатывает сразу, даже если сервер молчит и запрос висит
function untilStopped(promise, signal) {
  if (!signal) return promise;
  return Promise.race([promise, new Promise((_, reject) => {
    const stop = () => reject(fail('stopped', 'Остановлено'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  })]);
}

async function prepareTrack(service, track, prefs) {
  const source = await service.getAudioUrl(track);
  try { await service.enrichTrack?.(track); } catch (e) { console.warn('[YMD] метаданные:', e.message); }
  if (prefs.yamLyrics && service.fetchLyrics && !track.lyrics) track.lyrics = await service.fetchLyrics(track.trackId);
  return source;
}

// toPath — во что превратить имя файла (для альбома — папка и номер)
async function downloadTrack(service, track, prefs, { signal, saveAs, toPath } = {}) {
  const source = await untilStopped(prepareTrack(service, track, prefs), signal);
  const filename = service.getFilename(track);
  return downloadAndTag({
    ...source,
    filename: toPath ? toPath(filename) : filename,
    title: track.title, artist: track.artist, album: track.album, albumArtist: track.albumArtist,
    year: track.year, genre: track.genre, trackNum: track.trackNum, trackTotal: track.trackTotal,
    discNum: track.discNum, lyrics: track.lyrics, coverUri: track.coverUri,
    flacNative: prefs.yamFlacNative !== false,
    saveAs, signal,
  });
}

// Кнопки у треков и плавающая кнопка на странице
async function downloadPageTrack({ trackId, albumId }) {
  const service = globalThis.YMD.registry.get('yandex');
  try {
    const prefs = await getPrefs();
    const [track] = await service.listTracks({ type: 'track', trackId, albumId });
    const res = await downloadTrack(service, track, prefs, { saveAs: !!prefs.saveAs });
    const quality = track._codec === 'flac' ? 'FLAC' : `${String(track._codec || '').toUpperCase()} ${track._bitrate || ''}`.trim();
    return { success: true, filename: res.filename, quality };
  } catch (e) {
    console.warn('[YMD] трек не скачан:', e);
    return { success: false, error: e.message || String(e), code: e.code };
  }
}

// ═══════════════════════════════════════
// АЛЬБОМЫ, ПЛЕЙЛИСТЫ И ССЫЛКИ
// ═══════════════════════════════════════
// Одно скачивание за раз. Состояние видят попап (сразу при открытии) и кнопки
// на страницах, поэтому повторный клик не запускает всё заново.

let job = null;
let jobAbort = null;

// Браузер мог остановить расширение посреди альбома. В памяти следов нет, а
// для людей скачивание так и висело бы «в процессе».
const jobRestored = chrome.storage.session.get('ymdJob').then(({ ymdJob }) => {
  if (job || !ymdJob) return;
  job = isJobActive(ymdJob) ? { ...ymdJob, status: 'interrupted' } : ymdJob;
  if (job !== ymdJob) updateJob({});
});

// Раз в сутки смотрим, не вышла ли новая версия (сам браузер её не поставит).
// «NEW» не должен затирать на значке итог скачивания, которого ещё не видели.
jobRestored.then(() => globalThis.YMD.update.check())
  .then(() => { if (job && !job.seen) showJobBadge(); })
  .catch(() => {});

// Ход скачивания, потом итог — он останется, пока человек не откроет попап
function showJobBadge() {
  if (isJobActive(job)) {
    if (job.status === 'running' && job.total > 1) setBadge(String(job.current), '#ffdb4d');
  } else if (!job || job.seen || job.status === 'stopped') {
    resetBadge();
  } else {
    const ok = jobSummary(job).type !== 'error';
    setBadge(ok ? '✓' : '!', ok ? '#4caf50' : '#f44336');
  }
}

function updateJob(patch) {
  Object.assign(job, patch);
  const snapshot = { ...job, failed: job.failed.slice(0, 50), failedCount: job.failed.length };
  chrome.storage.session.set({ ymdJob: snapshot });
  const message = { action: 'ymdJob', job: snapshot };
  chrome.runtime.sendMessage(message).catch(() => {});
  chrome.tabs.query({ url: YANDEX_PAGES }).then((tabs) => {
    for (const tab of tabs) chrome.tabs.sendMessage(tab.id, message).catch(() => {});
  });

  showJobBadge();
  return snapshot;
}

function startJob(url) {
  if (isJobActive(job)) {
    const progress = job.total ? ` ${job.current}/${job.total}` : '';
    return { started: false, code: 'busy', error: `Уже идёт скачивание: ${job.label}${progress}. Дождитесь конца или остановите его` };
  }
  const detected = globalThis.YMD.registry.detectByUrl(url);
  if (!detected) {
    return { started: false, code: 'unsupported', error: globalThis.YMD.registry.explainUnsupported(url) };
  }
  jobAbort = new AbortController();
  job = {
    key: globalThis.YMD.registry.keyOf(detected),
    label: detected.service.displayName,
    status: 'listing', title: 'Получаю список треков…',
    current: 0, total: 0, downloaded: 0, downgraded: 0, failed: [],
  };
  updateJob({});
  const promise = withKeepAlive(() => runJob(detected, jobAbort.signal)).catch((e) => {
    console.warn('[YMD] скачивание остановлено:', e);
    updateJob(jobAbort.signal.aborted ? { status: 'stopped' } : { status: 'error', error: e.message, code: e.code });
  });
  return { started: true, job, promise };
}

// Причина, общая для всех треков: сеть, диск, аккаунт без Плюса, отменённые
// окна сохранения. Несколько таких сбоев подряд — дальше будет то же самое.
const SHARED_CODES = new Set(['net', 'temp', 'disk', 'preview', 'cancelled']);

async function runJob({ service, parsed }, signal) {
  const onProgress = (title) => { if (!signal.aborted) updateJob({ title }); };
  const tracks = await untilStopped(service.listTracks(parsed, { signal, onProgress }), signal);
  if (!tracks.length) throw fail('norights', tracks.skippedNote || 'Здесь нет треков, которые можно скачать');
  const prefs = await getPrefs();
  const isBatch = tracks.length > 1;
  const collection = tracks.collection;
  const nameOf = (t) => [t.artist, t.title].filter(Boolean).join(' - ') || 'Трек ' + (t.trackId || t.id);
  updateJob({
    status: 'running', total: tracks.length, skippedNote: tracks.skippedNote || '',
    label: (isBatch && collection?.title) || nameOf(tracks[0]),
  });

  let fatal = null;

  const run = async (items, repeat) => {
    const again = [];
    let streak = 0;  // сбоев подряд: без сети 500 треков «качались» бы часами
    for (const { track, index } of items) {
      if (fatal || signal.aborted) break;
      updateJob({ title: (repeat ? 'Ещё раз: ' : '') + nameOf(track), ...(repeat ? {} : { current: index + 1 }) });
      try {
        track._downgraded = false;
        const res = await downloadTrack(service, track, prefs, {
          signal,
          // Окно «Сохранить как» на каждый трек альбома никому не нужно
          saveAs: !!prefs.saveAs && !isBatch,
          toPath: isBatch && prefs.batchFolders !== false
            ? (name) => globalThis.YMD.utils.batchPath(name, track, index, tracks.length, collection)
            : null,
        });
        streak = 0;
        updateJob({
          downloaded: job.downloaded + 1, filename: res.filename,
          downgraded: job.downgraded + (track._downgraded ? 1 : 0),
        });
      } catch (e) {
        if (signal.aborted) break;
        console.warn('[YMD] трек не скачан:', nameOf(track), e);
        // «Нет прав на трек» — тоже ответ: значит, связь есть
        streak = SHARED_CODES.has(e.code) ? streak + 1 : 0;
        if (STOP_CODES.has(e.code) || streak >= 5) fatal = e;
        else if (!repeat && RETRY_CODES.has(e.code)) again.push({ track, index });
        else job.failed.push({ title: nameOf(track), error: e.message || String(e), code: e.code });
      }
      if (index < tracks.length - 1) await sleep(400);
    }
    return again;
  };

  // Второй круг — для треков, которым помешал временный сбой
  const again = await run(tracks.map((track, index) => ({ track, index })), false);
  if (!fatal) await run(again, true);

  if (signal.aborted) return updateJob({ status: 'stopped' });
  if (fatal && isBatch) return updateJob({ status: 'error', error: fatal.message, code: fatal.code });
  if (fatal) job.failed.push({ title: job.label, error: fatal.message, code: fatal.code });
  updateJob({ status: 'done', current: tracks.length });
}

// ═══════════════════════════════════════
// СООБЩЕНИЯ
// ═══════════════════════════════════════

// Активная вкладка с Яндекс Музыкой → её content.js
async function askActiveTab(action) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  // Без разрешения tabs адрес виден только у страниц Яндекс Музыки — остальные не нужны
  if (!/^https?:\/\/music\.yandex\.[a-z]+\//.test(tab?.url || '')) {
    return { success: false, code: 'unsupported', error: 'Откройте Яндекс Музыку' };
  }
  try {
    return await chrome.tabs.sendMessage(tab.id, { action });
  } catch {
    return { success: false, code: 'reload', error: 'Обновите страницу Яндекс Музыки (F5), чтобы появились кнопки' };
  }
}

const HANDLERS = {
  getCurrentTrack: () => askActiveTab('getPlayerInfo'),
  dlCurrentTrack: () => askActiveTab('dlCurrentTrack'),
  downloadPageTrack: (m) => withKeepAlive(() => downloadPageTrack(m)),

  detectUrl({ url }) {
    const d = globalThis.YMD.registry.detectByUrl(url);
    return d
      ? { success: true, displayName: d.service.displayName, type: d.parsed.type }
      : { success: false, error: globalThis.YMD.registry.explainUnsupported(url) };
  },

  startJob({ url }) {
    const { promise, ...res } = startJob(url);
    return res;
  },
  // Расширение могло только что проснуться и ещё не вспомнить, что качало
  async getJob() {
    await jobRestored;
    return job && { ...job, failedCount: job.failedCount ?? job.failed.length };
  },
  stopJob() { jobAbort?.abort(); return true; },
  // Итог увидели в попапе: больше не показываем
  async jobSeen() {
    await jobRestored;
    if (job && !isJobActive(job)) {
      job.seen = true;
      chrome.storage.session.set({ ymdJob: { ...job, failed: job.failed.slice(0, 50) } });
    }
    if (!isJobActive(job)) resetBadge();
    return true;
  },

  openTokenPage() { chrome.tabs.create({ url: globalThis.YMD.OAUTH_URL }); return true; },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = HANDLERS[message?.action];
  if (!handler) return;
  Promise.resolve(handler(message))
    .then(sendResponse, (e) => sendResponse({ success: false, error: e.message || String(e), code: e.code }));
  return true;
});
