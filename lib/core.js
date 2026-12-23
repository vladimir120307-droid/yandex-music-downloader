// Core — реестр сервисов и общие утилиты.
// Подключается в background, на странице Яндекс Музыки и в попапе.
(function () {
  const services = {};

  globalThis.YMD = globalThis.YMD || {};

  // Страница Яндекса, где человек разрешает доступ и получает токен
  globalThis.YMD.OAUTH_URL = 'https://oauth.yandex.ru/authorize?response_type=token&client_id=23cabbbdc6cd418abb4b39c32c41195d';

  // ═══ ССЫЛКИ ═══

  // Ссылка внутри любого текста: «Послушай: music.yandex.ru/album/1»
  const LINK_RE = /(?:https?:\/\/)?(?:[\w-]+\.)*(?:yandex\.[a-z]+(?:\.[a-z]+)?|bandcamp\.com|soundcloud\.com)(?![\w.-])(?:[\/?#][^\s<>"']*)?/i;

  function extractUrl(text) {
    const s = String(text || '').trim();
    const link = s.match(LINK_RE)?.[0] || s;
    return /^https?:\/\//i.test(link) ? link : 'https://' + link;
  }

  globalThis.YMD.registry = {
    register(svc) {
      if (!svc || !svc.name) throw new Error('Service must have a name');
      services[svc.name] = svc;
    },
    get(name) { return services[name] || null; },
    all() { return Object.values(services); },

    // Какой сервис и что именно: трек, альбом, плейлист…
    detectByUrl(input) {
      const url = extractUrl(input);
      for (const svc of Object.values(services)) {
        try {
          const parsed = svc.parseUrl?.(url);
          if (parsed) return { service: svc, parsed };
        } catch { /* пробуем следующий */ }
      }
      return null;
    },

    detectByHost(hostname) {
      for (const svc of Object.values(services)) {
        const domains = svc.domains || [];
        if (domains.some(d => hostname === d || hostname.endsWith('.' + d))) return svc;
      }
      return null;
    },

    // Почему ссылка не подошла: чужой сайт или страница без треков
    explainUnsupported(input) {
      let host = '';
      try { host = new URL(extractUrl(input)).hostname; } catch {}
      const svc = host && this.detectByHost(host);
      return svc
        ? `Эту страницу (${svc.displayName}) скачать нельзя. Нужна ссылка на трек, альбом или плейлист`
        : 'Сервис не распознан. Подходят ссылки Яндекс Музыки, Bandcamp и SoundCloud';
    },

    // Одинаков для одной и той же страницы, по нему кнопка узнаёт «своё» скачивание
    keyOf({ service, parsed }) {
      return service.name + ':' + Object.keys(parsed).sort().map(k => parsed[k]).join(':');
    },
  };

  // ═══ ОШИБКИ ═══

  // code решает, что делать дальше: повторить, остановить весь альбом или
  // предложить человеку сообщить о поломке.
  function fail(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  // Со всеми следующими треками будет то же самое — нет смысла продолжать
  const STOP_CODES = new Set(['auth', 'token', 'geo', 'blocked']);
  // Может пройти со второй попытки
  const RETRY_CODES = new Set(['net', 'temp']);
  // Это не поломка расширения, форму «Сообщить об ошибке» не показываем
  const USER_CODES = new Set([
    ...STOP_CODES, ...RETRY_CODES,
    'preview', 'snippet', 'norights', 'nolossless', 'drm', 'unsupported', 'cancelled', 'disk', 'busy', 'reload',
  ]);

  // ═══ ИМЕНА ФАЙЛОВ ═══
  // Chrome отвергает («Invalid filename») имена с точкой или «~» в начале, с
  // невидимыми символами и зарезервированные в Windows. Такой трек раньше
  // нельзя было скачать вообще.

  const RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|clock\$|conin\$|conout\$)(\.|$)/i;

  function cleanChars(s) {
    return String(s ?? '')
      .replace(/\s+/g, ' ')
      .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Noncharacter_Code_Point}]/gu, '')
      .replace(/[<>:"/\\|?*]/g, '_');
  }

  function cleanSegment(s) {
    const t = cleanChars(s).replace(/^[.~\s]+/, '').replace(/[.~\s]+$/, '');
    return RESERVED_RE.test(t) ? '_' + t : t;
  }

  const lengthOf = (s) => Array.from(s).length;
  // Режем по символам, а не по половинкам эмодзи
  const cut = (s, max) => Array.from(s).slice(0, max).join('').trim();

  // В папках Chrome отвергает ещё и окончания, особые для Windows
  function cleanFolder(s) {
    return cleanSegment(cut(cleanChars(s), FOLDER_MAX)).replace(/\.(?=(?:local|lnk|scf|\{[^.]*)$)/i, '_');
  }

  const STEM_MAX = 117;
  const FOLDER_MAX = 80;

  // «Артист - Название». Если вместе не влезает, сокращаем список артистов:
  // без названия файл бесполезен, а разные альбомы попадали бы в одну папку.
  function joinArtistTitle(artist, title, max = STEM_MAX) {
    let a = cleanChars(artist).trim();
    let t = cleanChars(title).trim();
    if (!t) return '';
    if (!a) return cut(t, max);
    if (lengthOf(a) + 3 + lengthOf(t) > max) {
      const room = Math.max(Math.round(max * 0.4), max - 3 - lengthOf(t));
      if (lengthOf(a) > room) {
        const short = cut(a, room - 6);
        const comma = short.lastIndexOf(', ');
        a = (comma > 0 ? short.slice(0, comma) : short) + ' и др.';
      }
      t = cut(t, max - 3 - lengthOf(a));
    }
    return `${a} - ${t}`;
  }

  globalThis.YMD.utils = {
    extractUrl,
    fail,
    STOP_CODES,
    RETRY_CODES,
    USER_CODES,
    cleanSegment,

    sleep(ms) { return new Promise(r => setTimeout(r, ms)); },

    makeFilename(artist, title, ext) {
      const e = (ext || 'mp3').replace(/^\./, '');
      return `${cleanSegment(joinArtistTitle(artist, title)) || 'track'}.${e}`;
    },

    // Последняя проверка перед chrome.downloads: каждый кусок пути по отдельности
    safePath(path, ext) {
      const parts = String(path || '').replace(/\\/g, '/').split('/').filter(p => p.trim());
      let base = parts.pop() || '';
      let e = ext || '';
      const dot = base.lastIndexOf('.');
      if (dot > 0) {
        e = e || base.slice(dot + 1);
        base = base.slice(0, dot);
      }
      const folders = parts.map(cleanFolder).filter(Boolean);
      const stem = cleanSegment(cut(cleanSegment(base), 125)) || 'track';
      return [...folders, `${stem}.${cleanSegment(e) || 'mp3'}`].join('/');
    },

    // Путь файла из альбома или плейлиста: своя папка и номер по порядку.
    // collection: {type: 'album'|'playlist'|'artist'|'releases', title, artist, discs}
    // ('releases' — дискография: у каждого трека свой альбом)
    batchPath(filename, track, index, total, collection) {
      const c = collection || {};
      const pad = (n, width) => String(n).padStart(width, '0');
      if (c.type === 'album' || c.type === 'releases') {
        const [artist, album] = c.type === 'album' ? [c.artist, c.title] : [track.albumArtist || track.artist, track.album];
        const folder = cleanFolder(joinArtistTitle(artist, album, FOLDER_MAX) || artist);
        const num = track.trackNum || (c.type === 'album' ? index + 1 : 0);
        const disc = c.discs > 1 && track.discNum ? `${track.discNum}-` : '';
        const prefix = num ? `${disc}${pad(num, Math.max(2, String(track.trackTotal || 0).length))} - ` : '';
        return (folder ? folder + '/' : '') + prefix + filename;
      }
      const folder = cleanFolder(c.title);
      // «Все треки исполнителя» идут по популярности, номер там ничего не значит
      const prefix = c.type === 'artist' ? '' : `${pad(index + 1, Math.max(2, String(total).length))} - `;
      return (folder ? folder + '/' : '') + prefix + filename;
    },

    // Пауза между повторами, в тестах уменьшается
    retryDelay: 1000,

    // fetch с таймаутом и повторами: разовый 429, 5xx или обрыв сети раньше
    // навсегда терял трек. Остальные 4xx не повторяем, ответ отдаём как есть.
    async fetchRetry(url, opts, { tries = 4, timeout = 60000, signal } = {}) {
      const u = globalThis.YMD.utils;
      for (let attempt = 1; ; attempt++) {
        if (signal?.aborted) throw fail('stopped', 'Остановлено');
        let resp = null;
        try {
          resp = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
        } catch (e) {
          console.warn('[YMD] запрос не прошёл:', String(url).split('?')[0], e.message);
        }
        if (resp && resp.status !== 429 && resp.status < 500) return resp;
        if (attempt >= tries) {
          if (resp) return resp;
          throw fail('net', 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз');
        }
        const asked = parseInt(resp?.headers.get('Retry-After'), 10) * 1000 || 0;
        await u.sleep(Math.min(asked || u.retryDelay * 2 ** (attempt - 1), 30000));
      }
    },

    isJobActive(job) {
      return !!job && ['listing', 'running'].includes(job.status);
    },

    // Итог скачивания словами: одинаково в попапе и на странице.
    // report — предлагать ли форму «Сообщить об ошибке».
    jobSummary(job) {
      const failed = job.failed || [];
      const failedCount = job.failedCount ?? failed.length;
      const total = job.total || 0;
      const notes = [];
      if (job.downgraded) notes.push(`В MP3 вместо FLAC: ${job.downgraded}, Яндекс временно не отдал FLAC.`);
      if (job.skippedNote) notes.push(job.skippedNote);
      const tail = notes.length ? ' ' + notes.join(' ') : '';
      const report = (codes) => codes.some(c => !USER_CODES.has(c));

      if (job.status === 'stopped') {
        return { type: 'info', report: false, text: `Остановлено. Скачано ${job.downloaded} из ${total}.${tail}` };
      }
      if (job.status === 'interrupted') {
        return {
          type: 'error', report: false,
          text: `Скачивание прервалось: скачано ${job.downloaded} из ${total}. Запустите его ещё раз`,
        };
      }
      if (job.status === 'error') {
        const head = job.downloaded ? `Скачано ${job.downloaded}/${total}. ` : '';
        return { type: 'error', report: report([job.code]), text: head + (job.error || 'Не получилось скачать') + tail };
      }
      if (!failedCount) {
        const what = total === 1 && job.filename ? job.filename : `Скачано ${job.downloaded}/${total}`;
        return { type: notes.length ? 'info' : 'success', report: false, text: `✓ ${what}${tail ? '.' + tail : ''}` };
      }

      if (total === 1) return { type: 'error', report: report([failed[0]?.code]), text: failed[0]?.error || 'Не получилось скачать' };
      const names = (list) => {
        const shown = list.slice(0, 3).map(f => f.title).join(', ');
        return list.length > 3 ? `${shown} и ещё ${list.length - 3}` : shown;
      };
      const gone = failed.filter(f => f.code === 'norights');
      const broken = failed.filter(f => f.code !== 'norights');
      const parts = [`Скачано ${job.downloaded}/${total}.`];
      if (gone.length) parts.push(`Недоступны для скачивания: ${names(gone)}.`);
      if (broken.length) parts.push(`Не получилось: ${names(broken)}. Причина: ${broken[broken.length - 1].error}`);
      return { type: 'error', report: report(broken.map(f => f.code)), text: parts.join(' ') + tail };
    },
  };
})();
