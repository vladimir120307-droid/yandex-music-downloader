// Bandcamp adapter — публичные mp3-128 из data-tralbum на странице
(function () {
  const { fail, fetchRetry, sleep } = globalThis.YMD.utils;

  function parseUrl(url) {
    let u; try { u = new URL(url); } catch { return null; }
    if (!u.hostname.endsWith('.bandcamp.com')) return null;
    const p = u.pathname;
    if (p.startsWith('/track/')) return { type: 'track', url: u.origin + p };
    if (p.startsWith('/album/')) return { type: 'album', url: u.origin + p };
    // www.bandcamp.com — сам сайт, а не страница исполнителя
    if ((p === '/' || p === '/music') && u.hostname !== 'www.bandcamp.com') return { type: 'discography', url: u.origin + '/music' };
    return null;
  }

  function decodeHtmlEntities(s) {
    return String(s)
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function extractTralbum(html) {
    // Формат 1: <... data-tralbum="{...}" ...>
    const m1 = html.match(/data-tralbum="([^"]+)"/);
    if (m1) {
      try { return JSON.parse(decodeHtmlEntities(m1[1])); } catch { /* пробуем второй */ }
    }
    // Формат 2: var TralbumData = {...};
    const m2 = html.match(/var\s+TralbumData\s*=\s*(\{[\s\S]*?\});\s*\n/);
    if (m2) {
      try { return JSON.parse(m2[1]); } catch { /* не вышло */ }
    }
    return null;
  }

  // У страницы одного трека название альбома есть только в JSON-LD
  function extractAlbumName(html) {
    const m = html.match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/);
    try { return JSON.parse(m[1]).inAlbum?.name || ''; } catch { return ''; }
  }

  function normalizeUrl(u) {
    if (!u) return null;
    if (u.startsWith('//')) return 'https:' + u;
    return u.startsWith('http') ? u : null;
  }

  async function fetchPage(url) {
    const resp = await fetchRetry(url, { credentials: 'omit' });
    if (resp.status === 404) throw fail('norights', 'Bandcamp: страница не найдена');
    if (resp.status === 429 || resp.status >= 500) throw fail('temp', 'Bandcamp временно не отвечает, попробуйте через минуту');
    if (!resp.ok) throw new Error(`Bandcamp: HTTP ${resp.status}`);
    return await resp.text();
  }

  function pageToTracks(html) {
    const data = extractTralbum(html);
    if (!data) throw new Error('Bandcamp: данные трека не найдены на странице');
    const albumArtist = data.artist || data.current?.artist || '';
    const isAlbum = data.item_type !== 'track';
    const album = isAlbum ? (data.current?.title || '') : extractAlbumName(html);
    const all = data.trackinfo || [];
    const tracks = [];
    for (const t of all) {
      const file = t.file || {};
      const audioUrl = normalizeUrl(file['mp3-128'] || file['mp3-v0'] || file['mp3-320']);
      if (!audioUrl) continue;
      // В сборниках исполнитель у каждого трека свой, а название начинается с него же
      const artist = t.artist || albumArtist;
      let title = t.title || `Track ${t.track_num}`;
      if (t.artist && title.startsWith(t.artist + ' - ')) title = title.slice(t.artist.length + 3);
      tracks.push({
        id: String(t.track_id || t.id || t.track_num),
        title,
        artist,
        album,
        albumArtist,
        year: (String(data.current?.release_date || data.album_release_date || '').match(/\b(?:19|20)\d\d\b/) || [''])[0],
        trackNum: t.track_num || 0,
        trackTotal: isAlbum ? all.length : 0,
        coverUri: data.art_id ? `https://f4.bcbits.com/img/a${data.art_id}_10.jpg` : '',
        audioUrl,
      });
    }
    tracks.collection = { type: 'album', artist: albumArtist, title: album };
    const closed = all.length - tracks.length;
    if (closed) tracks.skippedNote = `Без прослушивания на Bandcamp, скачать нельзя: ${closed}.`;
    return tracks;
  }

  // Ссылки на релизы лежат в двух местах: первые 16 в разметке, остальные —
  // в data-client-items. У лейблов они ведут на поддомены исполнителей и
  // заканчиваются на ?label=….
  function releaseLinks(html, pageUrl) {
    const raw = [...html.matchAll(/href="([^"#?]*\/(?:album|track)\/[^"#?]+)(?:\?label=[^"]*)?"/g)].map(m => decodeHtmlEntities(m[1]));
    const items = html.match(/data-client-items="([^"]+)"/);
    if (items) {
      try { raw.push(...JSON.parse(decodeHtmlEntities(items[1])).map(i => i.page_url).filter(Boolean)); } catch {}
    }
    const links = new Set();
    let foreign = 0;
    for (const href of raw) {
      let u; try { u = new URL(href, pageUrl); } catch { continue; }
      if (!/^\/(album|track)\//.test(u.pathname)) continue;
      // Свои домены исполнителей: доступа к ним у расширения нет
      if (!u.hostname.endsWith('.bandcamp.com')) { foreign++; continue; }
      links.add(u.origin + u.pathname);
    }
    return { links: [...links], foreign };
  }

  async function listDiscography(parsed, { signal, onProgress } = {}) {
    const html = await fetchPage(parsed.url);
    const { links, foreign } = releaseLinks(html, parsed.url);
    const all = [];
    let failed = foreign;
    for (const [i, link] of links.entries()) {
      if (signal?.aborted) throw fail('stopped', 'Остановлено');
      onProgress?.(`Читаю релизы: ${i + 1}/${links.length}`);
      try { all.push(...pageToTracks(await fetchPage(link))); } catch (e) {
        failed++;
        console.warn('[YMD] релиз не открылся:', link, e.message);
      }
      await sleep(300);
    }
    all.collection = { type: 'releases', title: new URL(parsed.url).hostname.split('.')[0] };
    if (failed) all.skippedNote = `Релизов не открылось: ${failed}.`;
    return all;
  }

  async function listTracks(parsed, ctx) {
    if (parsed.type === 'discography') return listDiscography(parsed, ctx);
    return pageToTracks(await fetchPage(parsed.url));
  }

  globalThis.YMD.registry.register({
    name: 'bandcamp',
    displayName: 'Bandcamp',
    domains: ['bandcamp.com'],
    parseUrl,
    listTracks,
    async getAudioUrl(track) { return { url: track.audioUrl, codec: 'mp3' }; },
    getFilename(track) {
      return globalThis.YMD.utils.makeFilename(track.artist, track.title, 'mp3');
    },
  });
})();
