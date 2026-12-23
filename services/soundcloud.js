// SoundCloud adapter — публичный api-v2, client_id берём из скриптов сайта
(function () {
  const { fail, fetchRetry } = globalThis.YMD.utils;

  let cachedClientId = null;
  let cachedClientIdAt = 0;
  const CLIENT_ID_TTL = 24 * 60 * 60 * 1000;

  async function getClientId() {
    if (cachedClientId && Date.now() - cachedClientIdAt < CLIENT_ID_TTL) return cachedClientId;
    const html = await (await fetchRetry('https://soundcloud.com/', { credentials: 'omit' })).text();
    const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)]
      .map(m => m[1]);
    if (!scripts.length) throw new Error('SoundCloud: bundle scripts не найдены');
    // Обычно client_id лежит в последнем скрипте
    for (let i = scripts.length - 1; i >= 0; i--) {
      try {
        const js = await (await fetchRetry(scripts[i], { credentials: 'omit' }, { tries: 2 })).text();
        const m = js.match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{20,})"/);
        if (m) { cachedClientId = m[1]; cachedClientIdAt = Date.now(); return cachedClientId; }
      } catch { /* следующий скрипт */ }
    }
    throw new Error('SoundCloud: client_id не извлечён');
  }

  const RESERVED_ROOTS = new Set(['discover', 'search', 'stations', 'feed', 'you', 'upload', 'pages', 'imprint']);
  // Разделы профиля, а не названия треков
  const PROFILE_TABS = new Set(['likes', 'sets', 'tracks', 'albums', 'reposts', 'popular-tracks', 'followers', 'following', 'comments']);

  function parseUrl(url) {
    let u; try { u = new URL(url); } catch { return null; }
    const parts = u.pathname.split('/').filter(Boolean);
    // Короткая ссылка из приложения: куда она ведёт, узнаём в listTracks
    if (u.hostname === 'on.soundcloud.com' && parts.length === 1) return { type: 'track', url: u.origin + u.pathname };
    if (u.hostname !== 'soundcloud.com' && !u.hostname.endsWith('.soundcloud.com')) return null;
    if (parts.length < 2 || RESERVED_ROOTS.has(parts[0])) return null;
    const clean = 'https://soundcloud.com' + u.pathname.replace(/\/$/, '');
    if (parts[1] === 'sets' && parts[2]) return { type: 'playlist', url: clean };
    if (PROFILE_TABS.has(parts[1])) return null;
    return { type: 'track', url: clean };
  }

  async function apiGet(path) {
    const sep = path.includes('?') ? '&' : '?';
    const request = async () =>
      fetchRetry(`https://api-v2.soundcloud.com${path}${sep}client_id=${await getClientId()}`, { credentials: 'omit' });
    let resp = await request();
    if (resp.status === 401 || resp.status === 403) {
      // client_id мог смениться — обновляем один раз
      cachedClientId = null;
      resp = await request();
    }
    if (resp.status === 404) throw fail('norights', 'SoundCloud: страница не найдена или закрыта автором');
    if (resp.status === 429 || resp.status >= 500) throw fail('temp', 'SoundCloud временно не отвечает, попробуйте через минуту');
    if (!resp.ok) throw new Error(`SoundCloud API: ${resp.status}`);
    return await resp.json();
  }

  function shapeTrack(t) {
    return {
      id: t.id,
      title: t.title || '',
      artist: t.user?.username || '',
      album: t.publisher_metadata?.album_title || '',
      genre: t.genre || '',
      year: String(t.release_date || t.created_at || '').slice(0, 4),
      coverUri: String(t.artwork_url || t.user?.avatar_url || '').replace('-large.', '-t500x500.'),
      transcodings: t.media?.transcodings || [],
    };
  }

  async function resolveShortUrl(url) {
    if (!url.startsWith('https://on.soundcloud.com/')) return url;
    const resp = await fetchRetry(url, { credentials: 'omit' });
    const target = parseUrl(resp.url);
    if (!target || target.url === url) {
      throw fail('unsupported', 'Эта ссылка ведёт не на трек и не на плейлист SoundCloud');
    }
    return target.url;
  }

  async function listTracks(parsed) {
    const data = await apiGet(`/resolve?url=${encodeURIComponent(await resolveShortUrl(parsed.url))}`);
    if (data.kind === 'track') return [shapeTrack(data)];
    if (data.kind === 'playlist' || data.kind === 'system_playlist') {
      const partials = data.tracks || [];
      // У части треков приходит только id — остальное дозапрашиваем пачками
      const known = new Map(partials.filter(t => t.media && t.title).map(t => [t.id, t]));
      const missing = partials.filter(t => !known.has(t.id)).map(t => t.id);
      for (let i = 0; i < missing.length; i += 25) {
        const chunk = await apiGet(`/tracks?ids=${missing.slice(i, i + 25).join(',')}`);
        for (const t of chunk) known.set(t.id, t);
      }
      // Порядок — как в плейлисте, а не как ответил сервер
      const tracks = partials.map(t => known.get(t.id)).filter(Boolean).map(shapeTrack);
      tracks.collection = { type: 'playlist', title: data.title || 'SoundCloud' };
      const lost = partials.length - tracks.length;
      if (lost) tracks.skippedNote = `Недоступны на SoundCloud: ${lost}.`;
      return tracks;
    }
    if (data.kind === 'user') throw fail('unsupported', 'Это страница автора. Нужна ссылка на трек или плейлист');
    throw new Error('SoundCloud: неизвестный тип ' + data.kind);
  }

  async function getAudioUrl(track) {
    const all = track.transcodings || [];
    if (!all.length) throw fail('norights', 'SoundCloud не отдаёт этот трек');
    // snipped — 30-секундный отрывок, за полный трек его не выдаём. Это свойство
    // трека, а не аккаунта: соседние в плейлисте могут быть полными.
    const full = all.filter(t => !t.snipped);
    if (!full.length) throw fail('snippet', 'SoundCloud отдаёт только 30-секундный отрывок этого трека');

    const isMp3 = (t) => /^audio\/mpeg/.test(t.format?.mime_type || '');
    const isMp4 = (t) => /^audio\/mp4/.test(t.format?.mime_type || '');
    const hls = full.filter(t => t.format?.protocol === 'hls');
    const pick = full.find(t => t.format?.protocol === 'progressive') ||
      hls.find(t => isMp4(t) && /160/.test(t.preset || '')) || hls.find(isMp4) || hls.find(isMp3);
    // Остаются только зашифрованные потоки (cbc-/ctr-encrypted-hls)
    if (!pick) throw fail('drm', 'Этот трек защищён от скачивания самим SoundCloud');

    const sep = pick.url.includes('?') ? '&' : '?';
    const resp = await fetchRetry(`${pick.url}${sep}client_id=${await getClientId()}`, { credentials: 'omit' });
    if (!resp.ok) throw new Error(`SoundCloud stream: ${resp.status}`);
    const { url } = await resp.json();
    if (!url) throw new Error('SoundCloud не вернул ссылку на аудио');
    track._codec = isMp4(pick) ? 'aac' : 'mp3';
    return { url, codec: track._codec, hls: pick.format.protocol === 'hls' };
  }

  globalThis.YMD.registry.register({
    name: 'soundcloud',
    displayName: 'SoundCloud',
    domains: ['soundcloud.com'],
    parseUrl,
    listTracks,
    getAudioUrl,
    getFilename(track) {
      return globalThis.YMD.utils.makeFilename(track.artist, track.title, track._codec === 'aac' ? 'm4a' : 'mp3');
    },
  });
})();
