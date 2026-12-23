// Yandex Music adapter — api.music.yandex.net
//
// Доступ — по OAuth-токену из chrome.storage.local.yamToken. Он попадает туда
// сам, когда человек нажимает «Получить доступ» и разрешает его на странице
// Яндекса (см. background.js), или вручную через попап.
//
// Без токена доступны списки треков и бесплатные эпизоды подкастов, а музыка —
// только 30-секундными отрывками.
(function () {
  const { fail, fetchRetry } = globalThis.YMD.utils;

  const API_BASE = 'https://api.music.yandex.net';
  const SIGN_SALT = 'XGRlBW9FXlekgbPrRHuSiA';
  const DOMAINS = [
    'music.yandex.ru', 'music.yandex.com', 'music.yandex.kz',
    'music.yandex.by', 'music.yandex.ua', 'music.yandex.uz', 'music.yandex.kg',
  ];

  function parseUrl(url) {
    let u; try { u = new URL(url); } catch { return null; }
    if (!DOMAINS.some(d => u.hostname === d || u.hostname.endsWith('.' + d))) return null;
    const p = u.pathname;
    let m = p.match(/\/album\/(\d+)\/track\/(\d+)/);
    if (m) return { type: 'track', albumId: m[1], trackId: m[2] };
    m = p.match(/\/track\/(\d+)/);
    if (m) return { type: 'track', albumId: null, trackId: m[1] };
    m = p.match(/\/album\/(\d+)/);
    if (m) return { type: 'album', albumId: m[1] };
    // Подкасты: шоу = альбом, эпизод = трек (у Яндекса та же модель данных)
    m = p.match(/\/podcast\/(\d+)\/episode\/(\d+)/);
    if (m) return { type: 'track', albumId: m[1], trackId: m[2] };
    m = p.match(/\/podcast\/(\d+)/);
    if (m) return { type: 'album', albumId: m[1] };
    m = p.match(/\/users\/([^/]+)\/playlists\/(\d+)/);
    if (m) return { type: 'playlist', owner: m[1], kinds: m[2] };
    // Новый формат: /playlists/{uuid}. UUID может быть голый ИЛИ с префиксом
    // (например `lk.d09349ea-...` — Ласкавая/Лк, личные плейлисты юзера и т.п.).
    // API эндпоинт /playlist/{uuid} принимает полный идентификатор с префиксом.
    m = p.match(/\/playlists\/((?:[a-z]{1,4}\.)?[a-f0-9-]{32,40})/i);
    if (m) return { type: 'playlist', uuid: m[1] };
    // Все треки исполнителя — с любой вкладки его страницы
    m = p.match(/^\/artist\/(\d+)/);
    if (m) return { type: 'artist', artistId: m[1] };
    if (/^\/chart(\/|$)/.test(p)) return { type: 'chart' };
    return null;
  }

  async function getToken() {
    return new Promise(resolve => {
      try {
        chrome.storage.local.get('yamToken', d => resolve((d && d.yamToken) || ''));
      } catch { resolve(''); }
    });
  }

  async function getQualityPref() {
    return new Promise(resolve => {
      try {
        chrome.storage.local.get('yamQuality', d => resolve((d && d.yamQuality) || 'auto'));
      } catch { resolve('auto'); }
    });
  }

  function extForCodec(codec) {
    switch ((codec || '').toLowerCase()) {
      case 'flac':
      case 'flac-mp4': return 'flac';
      case 'aac':
      case 'he-aac':
      case 'aac-mp4':
      case 'he-aac-mp4': return 'm4a';  // AAC-в-MP4 → .m4a (правильное расширение)
      case 'opus': return 'opus';
      case 'mp3':
      default: return 'mp3';
    }
  }

  // HMAC-ключ для V2 (/get-file-info) — DEFAULT_SIGN_KEY из yandex-music-api
  const V2_HMAC_KEY = 'p93jhgh689SBReK6ghtw62';
  // Codecs включают flac-mp4 и he-aac-mp4 — это разные контейнеры/кодировки
  const V2_CODECS = 'flac,flac-mp4,mp3,aac,he-aac,aac-mp4,he-aac-mp4';
  const V2_TRANSPORTS = 'encraw';  // encrypted raw — нужна AES-CTR расшифровка

  function bytesToBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  // Подпись для /get-file-info: base64(HMAC-SHA256(KEY, values_joined_without_commas))[:-1]
  // Формат строгий — codecs передаются с запятыми в URL, но в сообщении подписи
  // запятые удаляются (особенность Yandex API).
  async function makeV2Sign(ts, trackId) {
    const codecsNoSep = V2_CODECS.replace(/,/g, '');
    const msg = `${ts}${trackId}lossless${codecsNoSep}${V2_TRANSPORTS}`;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw', enc.encode(V2_HMAC_KEY),
      { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
    const b64 = bytesToBase64(new Uint8Array(sig));
    return b64.slice(0, -1);  // Yandex срезает последний символ (характерная особенность API)
  }

  async function getFileInfoV2(trackId, token) {
    const ts = Math.floor(Date.now() / 1000);
    const sign = await makeV2Sign(ts, trackId);
    const url = `${API_BASE}/get-file-info?ts=${ts}&trackId=${trackId}` +
      `&quality=lossless` +
      `&codecs=${encodeURIComponent(V2_CODECS)}` +
      `&transports=${V2_TRANSPORTS}` +
      `&sign=${encodeURIComponent(sign)}`;
    const resp = await fetchRetry(url, { headers: authHeaders(token) });
    if (!resp.ok) throw await apiError(resp, token, '/get-file-info');
    const data = await readJson(resp);
    const info = (data.result && data.result.downloadInfo) || data.downloadInfo || data.result || data;
    return info;
  }

  function normCodec(s) { return String(s || '').toLowerCase(); }
  function isFlac(item) {
    const c = normCodec(item.codec);
    return c === 'flac' || c === 'flacflac' || c === 'los' || c === 'lossless';
  }
  function isMp3(item) { return normCodec(item.codec) === 'mp3'; }

  function pickStream(dlInfo, quality) {
    const byBitrateDesc = (a, b) => (b.bitrateInKbps || 0) - (a.bitrateInKbps || 0);

    if (quality === 'auto' || !quality) {
      // FLAC → MP3 320 → лучшее
      const flac = dlInfo.find(isFlac);
      if (flac) return flac;
      const mp3_320 = dlInfo.find(i => isMp3(i) && i.bitrateInKbps === 320);
      if (mp3_320) return mp3_320;
      return [...dlInfo].sort(byBitrateDesc)[0];
    }
    if (quality === 'mp3-320') {
      const exact = dlInfo.find(i => isMp3(i) && i.bitrateInKbps === 320);
      if (exact) return exact;
      const mp3s = dlInfo.filter(isMp3).sort(byBitrateDesc);
      if (mp3s.length) return mp3s[0];
      return [...dlInfo].sort(byBitrateDesc)[0];
    }
    return [...dlInfo].sort(byBitrateDesc)[0];
  }

  function authHeaders(token) {
    // X-Yandex-Music-Client мимикает мобильное приложение — открывает FLAC
    // в /download-info для Plus-подписчиков (web-плеер сам по себе FLAC не отдаёт).
    const h = {
      'Accept': 'application/json',
      'X-Yandex-Music-Client': 'YandexMusicAndroid/24023621',
    };
    if (token) h['Authorization'] = 'OAuth ' + token;
    return h;
  }

  function isCaptcha(resp, body) {
    return !!resp.headers.get('x-yandex-captcha') || /^\s*<(!doctype|html)/i.test(body);
  }

  function blocked() {
    return fail('blocked', 'Яндекс временно ограничил запросы. Подождите 10–15 минут и попробуйте снова');
  }

  // Капча может прийти и с кодом 200
  async function readJson(resp) {
    const body = await resp.text().catch(() => {
      throw fail('net', 'Соединение с Яндексом оборвалось. Попробуйте ещё раз');
    });
    try { return JSON.parse(body); } catch { /* не JSON */ }
    console.warn('[YMD] неожиданный ответ:', body.slice(0, 300));
    throw isCaptcha(resp, body) ? blocked() : fail('temp', 'Яндекс прислал непонятный ответ, попробуйте через минуту');
  }

  // Ответ с ошибкой → понятный текст и code (см. lib/core.js). Технические
  // подробности остаются в консоли.
  async function apiError(resp, token, path) {
    const body = await resp.text().catch(() => '');
    console.warn(`[YMD] ${path}: HTTP ${resp.status}`, body.slice(0, 300));
    if (resp.status === 401 && token) {
      // Запоминаем сам токен, а не флажок: с новым токеном пометка перестанет действовать
      chrome.storage.local.set({ yamTokenBad: token });
      return fail('auth', 'Доступ к Яндекс Музыке истёк. Получите его заново: значок расширения → «Получить доступ»');
    }
    if (resp.status === 401) return needToken();
    if (resp.status === 451) {
      return fail('geo', 'Яндекс Музыка недоступна из вашей страны. Если включён VPN, выключите его');
    }
    if (isCaptcha(resp, body)) return blocked();
    if (resp.status === 429 || resp.status >= 500) {
      return fail('temp', 'Яндекс временно не отвечает, попробуйте через минуту');
    }
    if (/no-rights/i.test(body)) return fail('norights', 'Этот трек недоступен на Яндекс Музыке');
    if (resp.status === 404) return fail('norights', 'Не найдено на Яндекс Музыке: удалено или закрыто владельцем');
    const e = new Error(`Яндекс ответил ошибкой ${resp.status} (${path}) ${body.replace(/\s+/g, ' ').slice(0, 120)}`.trim());
    e.status = resp.status;
    return e;
  }

  function needToken() {
    return fail('token', 'Нужен доступ к Яндекс Музыке: значок расширения → «Получить доступ» → «Разрешить»');
  }

  function onlyPreview() {
    return fail('preview', 'Яндекс отдаёт этому аккаунту только 30-секундный отрывок. Скорее всего, нужна подписка Плюс');
  }

  async function apiGet(path, token) {
    const resp = await fetchRetry(API_BASE + path, { headers: authHeaders(token) });
    if (!resp.ok) throw await apiError(resp, token, path.split('?')[0]);
    const data = await readJson(resp);
    return data.result !== undefined ? data.result : data;
  }

  // «Remix», «Live», «Deluxe» — без них разные треки и альбомы получали одно имя
  function fullTitle({ title, version }) {
    return version && !(title || '').includes(version) ? `${title} (${version})` : (title || '');
  }

  function shapeTrack(t, defaultAlbumId) {
    // Трек бывает в нескольких альбомах — берём тот, с которого его качают
    const albums = t.albums || [];
    const album = albums.find(a => String(a.id) === String(defaultAlbumId)) || albums[0] || {};
    const pos = album.trackPosition || {};
    return {
      trackId: String(t.id || t.realId || ''),
      albumId: String(album.id || defaultAlbumId || ''),
      title: fullTitle(t),
      // У подкаст-эпизодов artists пустой — подставляем название шоу
      artist: (t.artists || []).map(a => a.name).filter(Boolean).join(', ') || album.title || '',
      album: album.title || '',
      albumArtist: (album.artists || []).map(a => a.name).filter(Boolean).join(', '),
      year: album.year || '',
      genre: album.genre || '',
      trackNum: pos.index || 0,        // номер трека в альбоме
      trackTotal: album.trackCount || 0,
      discNum: pos.volume || 0,        // номер диска
      coverUri: t.coverUri || album.coverUri || '',
    };
  }

  async function fetchAlbumTracks(albumId, token) {
    const data = await apiGet(`/albums/${albumId}/with-tracks`, token);
    const volumes = data.volumes || [];
    const out = [];
    volumes.forEach((vol, v) => vol.forEach((t, i) => {
      const tr = shapeTrack(t, albumId);
      if (!tr.trackId) return;
      tr.trackNum = tr.trackNum || i + 1;
      tr.discNum = tr.discNum || v + 1;
      out.push(tr);
    }));
    out.collection = {
      type: 'album',
      title: fullTitle(data),
      artist: (data.artists || []).map(a => a.name).filter(Boolean).join(', '),
      discs: volumes.length,
    };
    return out;
  }

  function playlistToTracks(pl) {
    const out = (pl.tracks || []).map(entry => shapeTrack(entry.track || entry)).filter(t => t.trackId);
    out.collection = { type: 'playlist', title: pl.title || 'Плейлист' };
    return out;
  }

  async function fetchArtistTracks(artistId, token, { signal, onProgress } = {}) {
    const out = [];
    let total = 0;
    for (let page = 0; page === 0 || out.length < total; page++) {
      if (signal?.aborted) throw fail('stopped', 'Остановлено');
      const data = await apiGet(`/artists/${artistId}/tracks?page=${page}&page-size=100`, token);
      const tracks = data.tracks || [];
      if (!tracks.length) break;
      total = data.pager?.total || 0;
      out.push(...tracks.map(t => shapeTrack(t)).filter(t => t.trackId));
      onProgress?.(`Читаю список треков: ${out.length}/${total}`);
    }
    const info = await apiGet(`/artists/${artistId}`, token).catch(() => null);
    out.collection = { type: 'artist', title: info?.artist?.name || info?.name || out[0]?.artist || 'Исполнитель' };
    return out;
  }

  async function fetchChart(token) {
    const data = await apiGet('/landing3/chart', token);
    const tracks = playlistToTracks(data.chart || data);
    tracks.collection = { type: 'playlist', title: 'Чарт Яндекс Музыки' };
    return tracks;
  }

  async function fetchSingleTrack(trackId, albumId, token) {
    // Только GET: POST из расширения несёт Origin: chrome-extension://…,
    // и Яндекс отвечает на такие запросы 403 (обсуждение #62).
    const list = await apiGet(`/tracks/${encodeURIComponent(trackId)}`, token);
    const t = (list || [])[0];
    if (t) return shapeTrack(t, albumId);
    return { trackId: String(trackId), albumId: albumId || '', title: '', artist: '' };
  }

  // Текст песни (несинхронный) — /supplement отдаёт анонимно
  async function fetchLyrics(trackId) {
    try {
      const data = await apiGet(`/tracks/${trackId}/supplement`, await getToken());
      const lyr = data?.lyrics;
      if (!lyr) return '';
      return lyr.fullLyrics || lyr.lyrics || '';
    } catch (e) { console.warn('[YMD] lyrics fetch failed:', e.message); return ''; }
  }

  // В больших плейлистах часть треков приходит одним id, без названия
  async function enrichTrack(track) {
    if (track.title && track.artist) return track;
    const full = await fetchSingleTrack(track.trackId, track.albumId, await getToken());
    for (const [k, v] of Object.entries(full)) if (!track[k]) track[k] = v;
    return track;
  }

  async function listTracks(parsed, ctx) {
    const token = await getToken();
    switch (parsed.type) {
      case 'track': return [await fetchSingleTrack(parsed.trackId, parsed.albumId, token)];
      case 'album': return fetchAlbumTracks(parsed.albumId, token);
      case 'playlist':
        return playlistToTracks(await apiGet(
          parsed.uuid ? `/playlist/${parsed.uuid}` : `/users/${parsed.owner}/playlists/${parsed.kinds}`, token));
      case 'artist': return fetchArtistTracks(parsed.artistId, token, ctx);
      case 'chart': return fetchChart(token);
      default: return [];
    }
  }

  // FLAC через /get-file-info (encraw). Возвращает null, если FLAC у трека нет.
  async function getFlac(track, token) {
    const v2 = await getFileInfoV2(track.trackId, token);
    if (String(v2.quality || '').toLowerCase() === 'preview') throw onlyPreview();
    const codec = normCodec(v2.codec);
    if (!v2.urls?.[0] || !v2.key || (codec !== 'flac' && codec !== 'flac-mp4')) return null;
    track._codec = 'flac';
    track._bitrate = v2.bitrate;
    return { url: v2.urls[0], key: v2.key, codec: 'flac' };
  }

  async function getAudioUrl(track) {
    const quality = await getQualityPref();
    const token = await getToken();

    if (quality === 'flac' && !token) throw needToken();

    if (token && quality !== 'mp3-320') {
      try {
        const flac = await getFlac(track, token);
        if (flac) return flac;
        if (quality === 'flac') {
          throw fail('nolossless', 'У этого трека нет FLAC. Выберите в расширении качество «Авто» или «MP3 320»');
        }
      } catch (e) {
        // Истёкший токен или чужая страна — с MP3 будет то же самое
        if (globalThis.YMD.utils.STOP_CODES.has(e.code)) throw e;
        if (quality === 'flac') {
          throw e.status === 403
            ? fail('nolossless', 'Яндекс не отдаёт FLAC этому аккаунту: нужна подписка Плюс')
            : e;
        }
        console.warn('[YMD] FLAC не получен, беру MP3:', e.message);
        // Временный сбой, а не отсутствие FLAC: об этом скажем в итоге
        if (globalThis.YMD.utils.RETRY_CODES.has(e.code)) track._downgraded = true;
      }
    }

    // MP3 — /tracks/X/download-info. Бесплатные эпизоды подкастов отдаёт и без токена.
    const list = await apiGet(`/tracks/${track.trackId}/download-info`, token);
    if (!Array.isArray(list) || !list.length) throw new Error('Яндекс не вернул ссылок на аудио');
    // preview — 30-секундный отрывок. Раньше он сохранялся как полный трек.
    const full = list.filter(i => !i.preview);
    if (!full.length) throw token ? onlyPreview() : needToken();
    const pick = pickStream(full, quality);
    track._codec = pick.codec;
    track._bitrate = pick.bitrateInKbps;
    return { url: await resolveDownloadInfoUrl(pick.downloadInfoUrl), codec: pick.codec };
  }

  async function resolveDownloadInfoUrl(downloadInfoUrl) {
    const sep = downloadInfoUrl.includes('?') ? '&' : '?';
    const resp = await fetchRetry(downloadInfoUrl + sep + 'format=json');
    if (!resp.ok) throw await apiError(resp, '', '/download-info');
    const txt = await resp.text();
    let host, path, ts, s;
    try {
      ({ host, path, ts, s } = JSON.parse(txt));
    } catch {
      const tag = (name) => txt.match(new RegExp(`<${name}>(.*?)</${name}>`))?.[1];
      [host, path, ts, s] = ['host', 'path', 'ts', 's'].map(tag);
    }
    if (!host || !path || s == null || ts == null) throw new Error('Яндекс не вернул ссылку на аудио');
    const sign = globalThis.YMD_MD5(SIGN_SALT + path.substring(1) + s);
    return `https://${host}/get-mp3/${sign}/${ts}${path}`;
  }

  globalThis.YMD.registry.register({
    name: 'yandex',
    displayName: 'Яндекс Музыка',
    domains: DOMAINS,
    parseUrl,
    listTracks,
    getAudioUrl,
    enrichTrack,
    fetchLyrics,
    getFilename(track) {
      const ext = extForCodec(track._codec);
      return track.title ? globalThis.YMD.utils.makeFilename(track.artist, track.title, ext) : `track_${track.trackId}.${ext}`;
    },
  });
})();
