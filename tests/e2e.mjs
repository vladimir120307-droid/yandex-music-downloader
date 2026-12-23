// Проверка расширения в настоящем Chrome: без него регрессии вроде «Без названия»
// (обсуждение #12) и 403 на треке по ссылке (#62) доходили до людей незамеченными.
//
//   node tests/e2e.mjs          — всё
//   node tests/e2e.mjs ci       — с подменёнными ответами сервисов (так запускается в
//                                 GitHub Actions: раннерам Яндекс отвечает 451)
//   node tests/e2e.mjs live     — настоящие Яндекс Музыка, SoundCloud и Bandcamp,
//                                 нужен российский IP, токен не нужен
//   node tests/e2e.mjs ci токен — только тесты, в названии которых есть «токен»
//
// Обычный Chrome с версии 137 не принимает --load-extension, поэтому расширение
// загружается через CDP (Extensions.loadUnpacked) в чистый временный профиль.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GROUP = process.argv[2] || 'all';
const FILTER = process.argv[3] || '';
const PARALLEL = Number(process.env.E2E_PARALLEL) || 3;
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));

// На чём проверяем живой API
const TRACK_ID = '152453654';
const ALBUM_ID = '42555963';
const FREE_EPISODE = 'https://music.yandex.ru/album/24159854/track/132697663';  // без Плюса и токена

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const found = candidates.find((c) => c && fs.existsSync(c));
  if (!found) throw new Error('Chrome не найден, укажите путь в CHROME_BIN');
  return found;
}

class Browser {
  constructor() {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'ymd-e2e-'));
    this.downloads = path.join(this.root, 'downloads');
    this.seq = 0;
    this.pending = new Map();
    this.pages = new Map();  // sessionId → HTML подменённой страницы
  }

  async start() {
    const profile = path.join(this.root, 'profile');
    fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
    fs.mkdirSync(this.downloads);
    fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
      download: { default_directory: this.downloads, prompt_for_download: false, directory_upgrade: true },
    }));
    this.proc = spawn(findChrome(), [
      `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--headless=new',
      ...(process.env.CI ? ['--no-sandbox'] : []),
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

    let buf = '';
    this.proc.stdio[4].on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.method === 'Fetch.requestPaused') this.fulfill(msg);
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });

    const { id } = await this.send('Extensions.loadUnpacked', { path: EXT_DIR });
    this.extId = id;
    await this.attachWorker();
  }

  async attachWorker() {
    this.worker = null;
    for (let i = 0; i < 50 && !this.worker; i++) {
      const { targetInfos } = await this.send('Target.getTargets');
      const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${this.extId}/`));
      if (!sw) { await sleep(200); continue; }
      this.workerTarget = sw.targetId;
      this.worker = (await this.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;
    }
    if (!this.worker) throw new Error('service worker расширения не запустился');
    // Цель появляется раньше, чем выполнится background.js
    await this.waitFor(`typeof HANDLERS === 'object'`);
  }

  // Как после 30 секунд простоя: браузер остановил расширение
  async stopWorker() {
    await this.send('Target.closeTarget', { targetId: this.workerTarget });
    await sleep(500);
  }

  // Настоящий щелчок мышью; count = 2 — двойной
  async click(selector, sessionId, count = 1) {
    const [x, y] = await this.eval(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`, sessionId);
    for (let i = 1; i <= count; i++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: i }, sessionId);
      }
      if (i < count) await sleep(150);
    }
  }

  async waitFor(expression, sessionId, ms = 15000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const value = await this.eval(`(() => { try { return ${expression}; } catch { return false; } })()`, sessionId);
      if (value) return value;
    }
    throw new Error('не дождались: ' + expression);
  }

  // Страница с нужным адресом, но нашим содержимым: сайт не нужен, а
  // расширение видит её как настоящую
  async openPage(url, html) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.pages.set(sessionId, html);
    await this.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
    await this.send('Page.navigate', { url }, sessionId);
    return { targetId, sessionId };
  }

  fulfill({ params, sessionId }) {
    const isPage = params.resourceType === 'Document';
    this.send('Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: isPage ? 200 : 204,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      body: isPage ? Buffer.from(this.pages.get(sessionId)).toString('base64') : '',
    }, sessionId).catch(() => {});
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.proc.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }

  async eval(expression, sessionId = this.worker) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  async openPopup() {
    const { targetId } = await this.send('Target.createTarget', { url: `chrome-extension://${this.extId}/popup.html` });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await sleep(800);
    return { targetId, sessionId };
  }

  downloadedFiles() {
    if (!fs.existsSync(this.downloads)) return [];
    return fs.readdirSync(this.downloads, { recursive: true })
      .filter((f) => fs.statSync(path.join(this.downloads, f)).isFile())
      // Незавершённые загрузки: .crdownload, а на Linux ещё .com.google.Chrome.XXXXXX
      .filter((f) => !/\.(crdownload|tmp)$/.test(f) && !path.basename(f).startsWith('.'))
      .map((f) => f.split(path.sep).join('/'))
      .sort();
  }

  async waitForFiles(count) {
    for (let i = 0; i < 80 && this.downloadedFiles().length < count; i++) await sleep(250);
    return this.downloadedFiles();
  }

  async stop() {
    this.proc?.kill();
    await sleep(500);
    try { fs.rmSync(this.root, { recursive: true, force: true }); } catch {}
  }
}

// Несколько мегабайт «MP3»: заголовок кадра MPEG и нули. Номер делает data: URL уникальным.
const FAKE_MP3 = `(n) => {
  const b = new Uint8Array(3 * 1024 * 1024);
  for (let o = 0; o < b.length; o += 418) { b[o] = 0xFF; b[o+1] = 0xFB; b[o+2] = 0x90; b[o+3] = 0x64; }
  b[100] = n;
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return 'data:audio/mpeg;base64,' + btoa(s);
}`;

function assertEqual(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: ожидалось ${e}, получено ${a}`);
}

// Подменяет сервисы внутри service worker. tracks: id → что не так с треком:
// 'busy' — один раз ответит 429, 'gone' — нет прав, 'preview' — только отрывок,
// 'slow' — отдаётся секунду, 'broken' — всегда 503, 'hang' — сервер молчит,
// 'captcha' — страница с капчей и кодом 200.
function mockYandex({ tracks, status = 200 }) {
  globalThis.calls = [];
  YMD.utils.retryDelay = 5;
  const json = (o, code = 200) => new Response(JSON.stringify(o), { status: code });
  const seen = {};
  const shape = (id) => ({
    id, title: 'Песня ' + id, artists: [{ name: 'Артист' }],
    albums: [
      { id: 5, title: 'Сборник', trackPosition: { index: 99, volume: 1 } },
      { id: 77, title: 'Альбом', artists: [{ name: 'Группа' }], trackPosition: { index: Number(id), volume: 1 }, trackCount: 5 },
    ],
  });
  globalThis.fetch = async (input) => {
    const url = String(input);
    globalThis.calls.push(url);
    if (status !== 200) return json({ error: 'Unauthorized' }, status);
    if (url.includes('/albums/77/')) {
      return json({ result: { title: 'Альбом', artists: [{ name: 'Группа' }], volumes: [Object.keys(tracks).map(shape)] } });
    }
    let id = url.match(/\/tracks\/(\d+)$/)?.[1];
    if (id) return json({ result: [shape(id)] });
    id = url.match(/\/tracks\/(\d+)\/download-info/)?.[1];
    if (id) {
      seen[id] = (seen[id] || 0) + 1;
      if (tracks[id] === 'broken' || (tracks[id] === 'busy' && seen[id] === 1)) return json({}, tracks[id] === 'busy' ? 429 : 503);
      if (tracks[id] === 'hang') return new Promise(() => {});
      if (tracks[id] === 'captcha') return new Response('<!doctype html><title>Вы не робот?</title>');
      if (tracks[id] === 'gone') return json({ result: { name: 'no-rights' } }, 403);
      return json({ result: [{ codec: 'mp3', bitrateInKbps: 320, preview: tracks[id] === 'preview', downloadInfoUrl: 'https://info.test/' + id }] });
    }
    id = url.match(/info\.test\/(\d+)/)?.[1];
    if (id) return json({ host: 'audio.test', path: '/' + id, ts: 'ts', s: 's' });
    id = url.match(/audio\.test\/.*\/(\d+)$/)?.[1];
    if (!id) throw new TypeError('нет такого адреса: ' + url);
    if (tracks[id] === 'slow') await new Promise((r) => setTimeout(r, 1000));
    const b = new Uint8Array(100 * 1024);
    for (let o = 0; o < b.length; o += 418) b.set([0xFF, 0xFB, 0x90, 0x64], o);
    return new Response(b);
  };
  return chrome.storage.local.set({ yamToken: 'token-for-tests-0123456789', yamQuality: 'mp3-320' });
}

const setupMock = (b, options) => b.eval(`(${mockYandex})(${JSON.stringify(options)}).then(() => true)`);
const ALBUM_URL = 'https://music.yandex.ru/album/77';
const getJob = (b) => b.eval(`HANDLERS.getJob()`);
const jobText = (b) => b.eval(`HANDLERS.getJob().then((j) => jobSummary(j).text)`);
const noBlobsLeft = (b) => b.eval(`(async () => { for (let i = 0; i < 50; i++) {
  const { count } = await chrome.runtime.sendMessage({ target: 'offscreen', action: 'getBlobCount' });
  if (!count) return true;
  await sleep(100);
} throw new Error('blob: URL не освобождён'); })()`);
// Проверка обновлений на старте могла ещё не закончиться, и её ответ затёр бы наш
const updateChecked = (b) => b.eval(`(async () => { while (!(await chrome.storage.local.get('ymdUpdate')).ymdUpdate) await sleep(50); return true; })()`);
const range = (n, value) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, value]));
const waitJobEnd = (b, ms) => b.waitFor(`job && !isJobActive(job)`, undefined, ms);

const ALBUM_PAGE = `<!doctype html><body class="ym-light-theme"><main>
  <div class="PageHeaderBase_root"><h1>Альбом</h1></div>
  ${[1, 2, 3, 4, 5].map((n) => `<div class="CommonTrack_root"><a href="/album/77/track/${n}">Песня ${n}</a>
    <div class="CommonControlsBar_root"></div></div>`).join('')}
  </main><div class="PlayerBarDesktop_root"><a class="Meta_title" href="/album/77/track/2">Песня 2</a><span class="Meta_artist">Артист</span></div></body>`;

const CI_TESTS = {
  async 'один трек сохраняется под своим именем (#12)'(b) {
    await b.eval(`downloadAndTag({ url: (${FAKE_MP3})(0), codec: 'mp3', filename: 'Артист - Песня.mp3', title: 'Песня', artist: 'Артист' })`);
    assertEqual(await b.waitForFiles(1), ['Артист - Песня.mp3'], 'файлы');
  },

  async 'параллельная загрузка альбома не путает имена'(b) {
    const via = await b.eval(`const mk = ${FAKE_MP3}; Promise.all([1, 2, 3].map((n) => downloadAndTag({
      url: mk(n), codec: 'mp3', filename: 'Альбом/0' + n + ' - Песня ' + n + '.mp3', title: 'Песня ' + n, artist: 'Артист' }))).then((all) => all.map((r) => r.debug.via))`);
    // Первые скачивания приходят, когда offscreen-документа ещё нет
    assertEqual(via, ['offscreen-blob', 'offscreen-blob', 'offscreen-blob'], 'способ сохранения');
    assertEqual(await b.waitForFiles(3), ['Альбом/01 - Песня 1.mp3', 'Альбом/02 - Песня 2.mp3', 'Альбом/03 - Песня 3.mp3'], 'файлы');
  },

  async 'файл сохраняется через blob и не остаётся в памяти (#80)'(b) {
    const res = await b.eval(`(async () => {
      const bytes = new Uint8Array(16 * 1024 * 1024);
      bytes.set([0x66, 0x4c, 0x61, 0x43]);  // fLaC
      const realFetch = fetch;
      globalThis.fetch = async (url, o) => String(url) === 'https://audio.test/big' ? new Response(bytes) : realFetch(url, o);
      const r = await downloadAndTag({ url: 'https://audio.test/big', filename: 'Lossless - Трек.flac' });
      return { via: r.debug.via, size: r.size };
    })()`);
    assertEqual(res, { via: 'offscreen-blob', size: 16 * 1024 * 1024 }, 'результат');
    // downloadAndTag дождался записи на диск, ждать файл не нужно
    assertEqual(b.downloadedFiles(), ['Lossless - Трек.flac'], 'файлы');
    assertEqual(fs.statSync(path.join(b.downloads, 'Lossless - Трек.flac')).size, 16 * 1024 * 1024, 'размер на диске');
    await noBlobsLeft(b);
  },

  async 'другое расширение чистит список загрузок — альбом не виснет, память свободна'(b) {
    await setupMock(b, { tracks: range(5, 'ok') });
    // Запись стирают раньше, чем мы успеваем её прочитать
    await b.eval(`(() => {
      const search = chrome.downloads.search.bind(chrome.downloads);
      chrome.downloads.search = async (q) => { await sleep(100); return search(q); };
      chrome.downloads.onChanged.addListener(({ id, state }) => { if (state?.current === 'complete') chrome.downloads.erase({ id }); });
      return startJob('${ALBUM_URL}').started; })()`);
    await waitJobEnd(b, 20000);
    assertEqual((await getJob(b)).downloaded, 5, await jobText(b));
    assertEqual(b.downloadedFiles().length, 5, 'файлов');
    await noBlobsLeft(b);
  },

  async 'потерянное событие о конце загрузки не останавливает альбом'(b) {
    await setupMock(b, { tracks: range(2, 'ok') });
    await b.eval(`(() => { finishWaiters.set = () => {}; return startJob('${ALBUM_URL}').started; })()`);
    await waitJobEnd(b, 20000);
    assertEqual([(await getJob(b)).downloaded, b.downloadedFiles().length], [2, 2], 'итог');
    await noBlobsLeft(b);
  },

  async 'стёртая недокачанная загрузка — это отмена, а не успех'(b) {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Length': 1e6 }); res.write(Buffer.alloc(1000)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const code = await b.eval(`(async () => {
        const id = await startDownload('http://127.0.0.1:${server.address().port}/x.mp3', 'x.mp3');
        setTimeout(() => chrome.downloads.erase({ id }), 500);
        const item = await waitForDownload(id, 10000);
        return item?.state === 'interrupted' ? interruptedError(item.error).code : JSON.stringify(item);
      })()`);
      assertEqual(code, 'cancelled', 'итог');
    } finally { server.closeAllConnections(); server.close(); }
  },

  async 'сбой при подготовке файла — ошибка, а не пустой файл'(b) {
    // Байты уже ушли в offscreen, а он ответил ошибкой
    const msg = await b.eval(`(() => {
      findOffscreenClient = async () => ({ postMessage(m, transfer) {
        structuredClone(m, { transfer: [transfer[0]] });
        transfer[1].postMessage({ ok: false, error: 'нет памяти' });
      } });
      return downloadAndTag({ url: (${FAKE_MP3})(0), filename: 'x.mp3' }).then(() => 'сохранилось', (e) => e.message);
    })()`);
    if (!msg.includes('нет памяти')) throw new Error('ожидалась ошибка, получено: ' + msg);
    assertEqual(b.downloadedFiles(), [], 'файлы');
  },

  async 'браузер потерял имя blob-файла — сохраняем заново другим способом (#47)'(b) {
    // Расширение файла браузер может дописать сам, по типу содержимого
    const lost = await b.eval(`['C:/Загруженное', 'C:/Загруженное (2).mp3', 'C:/1b2c.mp3', 'C:/Артист - Песня.mp3', 'C:/Артист - Песня (1).mp3', 'C:/Download - Песня.mp3']
      .map((f) => isNameLost(f, f.includes('Download') ? 'Папка/Download - Песня.mp3' : 'Папка/Артист - Песня.mp3', 'blob:chrome-extension://abc/1b2c'))`);
    assertEqual(lost, [true, true, true, false, false, false], 'имя потеряно');
    const res = await b.eval(`(async () => {
      const real = waitForDownload;
      waitForDownload = async (id, ms) => ({ ...await real(id, ms), filename: 'C:/Загруженное.mp3' });
      const r = await downloadAndTag({ url: (${FAKE_MP3})(0), filename: 'Артист - Песня.mp3' });
      const { ymdDataUrls } = await chrome.storage.local.get('ymdDataUrls');
      await sleep(500);
      // Запись о data: URL держит весь файл в памяти браузера — её быть не должно
      const heavy = (await chrome.downloads.search({})).filter((d) => d.url.startsWith('data:')).length;
      return { via: r.debug.via, ymdDataUrls, heavy };
    })()`);
    assertEqual(res, { via: 'data-url', ymdDataUrls: true, heavy: 0 }, 'результат');
    assertEqual(b.downloadedFiles(), ['Артист - Песня.mp3'], 'файлы');
  },

  async 'имена, которые Chrome отвергает, исправляются'(b) {
    const names = await b.eval(`(async () => {
      const cases = [['.38 Special', 'Hold On'], ['...And You Will Know Us', 'A'], ['', '~Intro~'], ['', 'con'],
        ['А\u200dБ', 'В\u00adГ'], ['AC/DC', 'What?'], ['Артист, '.repeat(40), 'Название']];
      const out = [];
      for (const [i, [artist, title]] of cases.entries()) {
        const r = await downloadAndTag({ url: (${FAKE_MP3})(i), filename: '.Папка./' + YMD.utils.makeFilename(artist, title, 'mp3') });
        out.push(r.filename);
      }
      return out;
    })()`);
    assertEqual(names.slice(0, 6), ['38 Special - Hold On.mp3', 'And You Will Know Us - A.mp3', 'Intro.mp3', '_con.mp3', 'АБ - ВГ.mp3', 'AC_DC - What_.mp3'], 'имена');
    if (!/ и др\. - Название\.mp3$/.test(names[6]) || names[6].length > 125) throw new Error('длинный список артистов: ' + names[6]);
    assertEqual(b.downloadedFiles(), names.map((n) => 'Папка/' + n).sort(), 'файлы');
  },

  async 'альбом: папка, номера, повторы и честный итог'(b) {
    await setupMock(b, { tracks: { 1: 'ok', 2: 'busy', 3: 'gone', 4: 'preview', 5: 'ok' } });
    await b.eval(`startJob('Послушай: music.yandex.ru/album/77?utm=1').started`);
    await waitJobEnd(b);
    assertEqual(b.downloadedFiles(), [1, 2, 5].map((n) => `Группа - Альбом/0${n} - Артист - Песня ${n}.mp3`), 'файлы');
    const text = await jobText(b);
    for (const part of ['Скачано 3/5', 'Недоступны для скачивания: Артист - Песня 3', 'Не получилось: Артист - Песня 4', 'отрывок']) {
      if (!text.includes(part)) throw new Error(`в итоге нет «${part}»: ${text}`);
    }
    assertEqual(await b.eval(`chrome.action.getBadgeText({})`), '!', 'значок');
  },

  async 'истёкший токен останавливает альбом сразу, с понятным текстом'(b) {
    await setupMock(b, { tracks: {}, status: 401 });
    await b.eval(`startJob('${ALBUM_URL}').started`);
    await waitJobEnd(b);
    assertEqual(await b.eval(`calls.filter((u) => u.includes('api.music.yandex')).length`), 1, 'запросов');
    if (!(await jobText(b)).includes('истёк')) throw new Error(await jobText(b));
    const { sessionId } = await b.openPopup();
    const ui = () => b.eval(`[document.getElementById('token-status').textContent, document.getElementById('token-section').open,
      !!document.querySelector('.status-report')]`, sessionId);
    assertEqual(await ui(), ['⚠ Доступ к Яндекс Музыке истёк', true, false], 'попап');
    await b.eval(`chrome.storage.local.set({ yamToken: 'new-token-for-tests-0123456789' }).then(() => sleep(300)).then(() => true)`);
    assertEqual((await ui())[0], '✓ Доступ к Яндекс Музыке есть', 'с новым токеном');
  },

  async 'сеть пропала — альбом не пытается бесконечно'(b) {
    await setupMock(b, { tracks: range(30, 'broken') });
    await b.eval(`startJob('${ALBUM_URL}').started`);
    await waitJobEnd(b);
    const job = await getJob(b);
    assertEqual([job.status, job.code, job.current], ['error', 'temp', 5], 'итог');
  },

  async 'недоступные треки подряд не обрывают альбом'(b) {
    // Четыре без прав, потом разовый сбой: остальные всё равно качаем
    await setupMock(b, { tracks: { 1: 'gone', 2: 'gone', 3: 'gone', 4: 'gone', 5: 'broken', 6: 'ok', 7: 'ok' } });
    await b.eval(`startJob('${ALBUM_URL}').started`);
    await waitJobEnd(b);
    let job = await getJob(b);
    assertEqual([job.status, job.downloaded, job.failed.length], ['done', 2, 5], 'Яндекс');

    // На SoundCloud отрывок — свойство трека, а не аккаунта
    await b.eval(`(() => { const s = YMD.registry.get('soundcloud');
      s.listTracks = async () => Array.from({ length: 6 }, (_, i) => ({ id: i, title: 'T' + i, artist: 'A', transcodings: [{ snipped: true }] }));
      return startJob('https://soundcloud.com/a/sets/b').started; })()`);
    await waitJobEnd(b);
    job = await getJob(b);
    assertEqual([job.status, job.current, job.failed.map((f) => f.code)], ['done', 6, Array(6).fill('snippet')], 'SoundCloud');
  },

  async 'капча вместо ответа останавливает альбом сразу'(b) {
    await setupMock(b, { tracks: range(5, 'captcha') });
    await b.eval(`startJob('${ALBUM_URL}').started`);
    await waitJobEnd(b);
    const job = await getJob(b);
    assertEqual([job.status, job.code], ['error', 'blocked'], 'итог');
    assertEqual(await b.eval(`calls.filter((u) => u.includes('/download-info')).length`), 1, 'запросов');
  },

  async 'остановка срабатывает, даже если сервер молчит'(b) {
    await setupMock(b, { tracks: range(5, 'hang') });
    await b.eval(`startJob('${ALBUM_URL}').started`);
    await b.waitFor(`calls.some((u) => u.includes('/download-info'))`);
    await b.eval(`HANDLERS.stopJob()`);
    await waitJobEnd(b, 1000);
    assertEqual((await getJob(b)).status, 'stopped', 'состояние');
    // Список треков тоже может зависнуть
    await b.eval(`(() => { globalThis.fetch = () => new Promise(() => {}); return startJob('${ALBUM_URL}').started; })()`);
    await b.eval(`HANDLERS.stopJob()`);
    await waitJobEnd(b, 1000);
    assertEqual((await getJob(b)).status, 'stopped', 'состояние при чтении списка');
  },

  async 'итог скачивания переживает сон расширения'(b) {
    await updateChecked(b);
    await setupMock(b, { tracks: { 1: 'ok', 2: 'gone' } });
    await b.eval(`chrome.storage.local.set({ ymdUpdate: { checkedAt: Date.now(), version: '99.1.2', url: 'https://example.com/new.zip' } }).then(() => startJob('${ALBUM_URL}').started)`);
    await waitJobEnd(b);
    await b.stopWorker();
    await b.openPage(ALBUM_URL, ALBUM_PAGE);  // страница будит расширение
    await b.attachWorker();
    await sleep(700);
    assertEqual(await b.eval(`chrome.action.getBadgeText({})`), '!', 'значок (есть новая версия, но итог важнее)');
    await b.stopWorker();
    const { sessionId } = await b.openPopup();
    await b.waitFor(`document.getElementById('status').textContent.startsWith('Скачано 1/2')`, sessionId);
    await b.attachWorker();
    assertEqual(await b.eval(`sleep(300).then(() => chrome.action.getBadgeText({}))`), 'NEW', 'значок после просмотра итога');
  },

  async 'попап помнит скачивание, не даёт запустить второе и умеет остановить'(b) {
    await setupMock(b, { tracks: { 1: 'slow', 2: 'slow', 3: 'slow', 4: 'slow', 5: 'slow' } });
    let popup = await b.openPopup();
    await b.eval(`document.getElementById('url-input').value = '${ALBUM_URL}'; document.getElementById('paste-btn').click(); true`, popup.sessionId);
    await b.waitFor(`job && job.current === 2`);
    await b.send('Target.closeTarget', { targetId: popup.targetId });
    popup = await b.openPopup();
    const [visible, disabled, text] = await b.eval(`[document.getElementById('paste-progress').style.display,
      document.getElementById('paste-btn').disabled, document.getElementById('progress-text').textContent]`, popup.sessionId);
    assertEqual([visible, disabled], ['block', true], 'попап после открытия');
    if (!/^[23]\/5 · /.test(text)) throw new Error('прогресс: ' + text);
    assertEqual(await b.eval(`startJob('${ALBUM_URL}').code`), 'busy', 'второй запуск');
    await b.eval(`document.getElementById('stop-btn').click(); true`, popup.sessionId);
    await waitJobEnd(b);
    await sleep(300);
    const status = await b.eval(`document.getElementById('status').textContent`, popup.sessionId);
    if (!/^Остановлено\. Скачано [123] из 5/.test(status)) throw new Error('после остановки: ' + status);
    // Итог показан один раз
    await b.send('Target.closeTarget', { targetId: popup.targetId });
    popup = await b.openPopup();
    assertEqual(await b.eval(`document.getElementById('status').textContent`, popup.sessionId), '', 'итог при втором открытии');
  },

  async 'прерванное скачивание не висит вечно'(b) {
    // Браузер остановил service worker посреди альбома, при открытии попапа он запустится заново
    await b.eval(`chrome.storage.session.set({ ymdJob: { key: 'k', label: 'Альбом', status: 'running', current: 3, total: 9, downloaded: 2, failed: [] } }).then(() => true)`);
    await b.stopWorker();
    const { sessionId } = await b.openPopup();
    await b.waitFor(`document.getElementById('status').textContent.startsWith('Скачивание прервалось: скачано 2 из 9')`, sessionId);
    assertEqual(await b.eval(`document.getElementById('paste-btn').disabled`, sessionId), false, 'кнопка заблокирована');
  },

  async 'закрытый попап не обрывает долгий трек'(b) {
    // Отладчик сам держит service worker живым, поэтому на время скачивания отключаемся
    await setupMock(b, { tracks: { 1: 'ok' } });
    await b.eval(`(() => { const mocked = fetch;
      globalThis.fetch = async (url, o) => { if (String(url).includes('audio.test')) await new Promise((r) => {
        const port = new MessageChannel(); const end = Date.now() + 45000;
        port.port1.onmessage = () => { Date.now() < end ? setTimeout(() => port.port2.postMessage(0), 1000) : r(); }; port.port2.postMessage(0); });
        return mocked(url, o); };
      fetchBytes = ((real) => (url, opts) => real(url, { ...opts, idleMs: 60000 }))(fetchBytes);
      startJob('${ALBUM_URL}'); return true; })()`);
    await b.send('Target.detachFromTarget', { sessionId: b.worker });
    await sleep(48000);
    assertEqual(await b.waitForFiles(1), ['Артист - Песня 1.mp3'], 'файлы');
  },

  async 'кнопки на странице: трек, альбом, перезагрузка вкладки'(b) {
    await setupMock(b, { tracks: { 1: 'slow', 2: 'slow', 3: 'slow', 4: 'slow', 5: 'slow' } });
    const { sessionId } = await b.openPage(ALBUM_URL, ALBUM_PAGE);
    await b.waitFor(`document.querySelectorAll('.CommonControlsBar_root .ymd-dl-btn').length === 5`, sessionId);
    assertEqual(await b.eval(`getComputedStyle(document.querySelector('.ymd-dl-btn')).color`, sessionId), 'rgba(0, 0, 0, 0.5)', 'цвет в светлой теме');
    assertEqual(await b.eval(`document.querySelector('.ymd-page-btn').parentElement.className`, sessionId), 'PageHeaderBase_root', 'место кнопки альбома');

    // Плавающая кнопка: двойное нажатие — один файл
    await b.eval(`document.getElementById('ymd-fab').click(); document.getElementById('ymd-fab').click(); true`, sessionId);
    await b.waitFor(`document.getElementById('ymd-notif')?.textContent.includes('✓ Артист - Песня 2.mp3')`, sessionId);
    assertEqual(b.downloadedFiles(), ['Артист - Песня 2.mp3'], 'после плавающей кнопки');

    await b.eval(`document.querySelector('.ymd-page-btn').click(); true`, sessionId);
    const button = `document.querySelector('.ymd-page-btn').textContent.trim()`;
    await b.waitFor(`${button} === 'Остановить · 2/5'`, sessionId);
    // F5 посреди альбома: скачивание идёт дальше, кнопка помнит о нём
    await b.send('Page.reload', {}, sessionId);
    await b.waitFor(`/^Остановить · [345]\\/5$/.test(${button})`, sessionId);
    await waitJobEnd(b);
    await b.waitFor(`${button} === 'Скачать альбом' && document.getElementById('ymd-notif').textContent === '✓ Скачано 5/5'`, sessionId);
    assertEqual(b.downloadedFiles().filter((f) => f.startsWith('Группа - Альбом/')).length, 5, 'треков альбома');
  },

  async 'двойной щелчок по «Скачать альбом» не отменяет скачивание'(b) {
    await setupMock(b, { tracks: range(3, 'ok') });
    const { sessionId } = await b.openPage(ALBUM_URL, ALBUM_PAGE);
    await b.waitFor(`document.querySelector('.ymd-page-btn')`, sessionId);
    await b.click('.ymd-page-btn', sessionId, 2);
    await b.waitFor(`job`);
    await waitJobEnd(b);
    assertEqual([(await getJob(b)).status, b.downloadedFiles().length], ['done', 3], 'итог');
    // Уведомление не закрывает плавающую кнопку и прячется по щелчку
    const overlap = await b.eval(`(() => { const n = document.getElementById('ymd-notif'); n.textContent = 'длинный текст '.repeat(40); n.style.display = 'block';
      const f = document.getElementById('ymd-fab').getBoundingClientRect(); return document.elementFromPoint(f.x + 24, f.y + 24)?.closest('button')?.id; })()`, sessionId);
    assertEqual(overlap, 'ymd-fab', 'над плавающей кнопкой');
    await b.click('#ymd-notif', sessionId);
    assertEqual(await b.eval(`document.getElementById('ymd-notif').style.display`, sessionId), 'none', 'уведомление после щелчка');
  },

  async 'скрипт, подключённый дважды, качает один раз'(b) {
    await setupMock(b, { tracks: { 2: 'ok' } });
    const { sessionId } = await b.openPage(ALBUM_URL, ALBUM_PAGE);
    await b.waitFor(`document.getElementById('ymd-fab')`, sessionId);
    await b.eval(`(async () => { const [tab] = await chrome.tabs.query({ url: YANDEX_PAGES });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: chrome.runtime.getManifest().content_scripts[0].js });
      await chrome.tabs.sendMessage(tab.id, { action: 'dlCurrentTrack' }); return sleep(1500).then(() => true); })()`);
    assertEqual(b.downloadedFiles(), ['Артист - Песня 2.mp3'], 'файлы');
  },

  async 'папки альбомов: название важнее списка артистов'(b) {
    const five = 'Герберт фон Караян, Антонио Вивальди, Антонин Дворжак, Бела Барток, Шарль Гуно';
    const path = (type, title, artist) => b.eval(`YMD.utils.safePath(YMD.utils.batchPath('A - T.mp3', { trackNum: 1 }, 0, 9, ${JSON.stringify({ type, title, artist })}), 'mp3')`);
    const [a, c] = [await path('album', 'Симфония № 5', five), await path('album', 'Симфония № 9', five)];
    if (!/^Герберт фон Караян, .* и др\. - Симфония № 5\/01 - A - T\.mp3$/.test(a) || a === c) throw new Error(a + ' и ' + c);
    assertEqual(await path('album', '', 'Артист'), 'Артист/01 - A - T.mp3', 'без названия альбома');
    assertEqual(await path('playlist', 'Name.local'), 'Name_local/01 - A - T.mp3', 'окончание, которое Chrome отвергает');
    assertEqual(await path('playlist', 'Vol. 2'), 'Vol. 2/01 - A - T.mp3', 'обычная точка');
  },

  async 'Bandcamp: у лейбла находим все релизы'(b) {
    const opened = await b.eval(`(async () => { const pages = [];
      const items = JSON.stringify([{ page_url: '/album/third' }]).replace(/"/g, '&quot;');
      globalThis.fetch = async (url) => { if (url.endsWith('/music')) return new Response(
        '<a href="https://burial.bandcamp.com/album/first?label=1&amp;tab=music"></a><a href="/track/second"></a><a href="/album/x?action=buy"></a><ol data-client-items="' + items + '">');
        if (url.includes('bandcamp.com')) pages.push(url);
        return new Response('', { status: 404 }); };
      YMD.utils.sleep = () => Promise.resolve();
      const t = await YMD.registry.get('bandcamp').listTracks({ type: 'discography', url: 'https://label.bandcamp.com/music' });
      return [...pages, t.skippedNote]; })()`);
    assertEqual(opened, ['https://burial.bandcamp.com/album/first', 'https://label.bandcamp.com/track/second', 'https://label.bandcamp.com/album/third', 'Релизов не открылось: 3.'], 'открытые страницы');
  },

  async 'токен берём только с Яндекс Музыки'(b) {
    const token = () => b.eval(`chrome.storage.local.get('yamToken').then((d) => d.yamToken || '')`);
    await b.openPage('https://example.org/callback#access_token=foreign-token-0123456789&x=1', '<h1>чужой сайт</h1>');
    await b.openPage('https://music.yandex.example.org/#access_token=foreign-token-0123456789', '<h1>чужой сайт</h1>');
    await sleep(700);
    assertEqual(await token(), '', 'токен чужого сайта');
    const { sessionId } = await b.openPage('https://music.yandex.ru/#access_token=yandex-token-0123456789&token_type=bearer', ALBUM_PAGE);
    await b.waitFor(`document.getElementById('ymd-notif')?.textContent.includes('Доступ к Яндекс Музыке получен')`, sessionId);
    assertEqual(await token(), 'yandex-token-0123456789', 'токен Яндекса');
    // Вкладка со старым токеном в адресе не затирает новый
    await b.eval(`chrome.storage.local.set({ yamToken: 'newer-token-0123456789' }).then(() => true)`);
    await b.eval(`document.title = 'другой трек'; true`, sessionId);
    await sleep(500);
    assertEqual(await token(), 'newer-token-0123456789', 'токен после смены заголовка');
  },

  async 'без токена страница предлагает получить доступ'(b) {
    await setupMock(b, { tracks: { 2: 'preview' } });
    await b.eval(`chrome.storage.local.remove('yamToken').then(() => true)`);
    const { sessionId } = await b.openPage(ALBUM_URL, ALBUM_PAGE);
    await b.waitFor(`document.getElementById('ymd-fab')`, sessionId);
    await b.eval(`document.getElementById('ymd-fab').click(); true`, sessionId);
    await b.waitFor(`document.querySelector('#ymd-notif .ymd-notif-btn')?.textContent === 'Получить доступ'`, sessionId);
    assertEqual(b.downloadedFiles(), [], 'файлы');
  },

  async 'какие ссылки понимаем'(b) {
    const cases = {
      'music.yandex.ru/album/1/track/2': 'yandex:track', 'https://music.yandex.uz/album/1': 'yandex:album',
      'https://music.yandex.kg/users/me/playlists/3': 'yandex:playlist', 'https://music.yandex.ru/artist/41114/tracks': 'yandex:artist',
      'https://music.yandex.ru/chart': 'yandex:chart', 'Глянь https://soundcloud.com/forss/flickermood?si=1 огонь': 'soundcloud:track',
      'https://soundcloud.com/forss/sets/soulhack': 'soundcloud:playlist', 'https://on.soundcloud.com/AbCdE12345': 'soundcloud:track',
      'https://kinggizzard.bandcamp.com': 'bandcamp:discography', 'https://soundcloud.com/forss/likes': '',
      'https://music.yandex.ru/home': '', 'https://bandcamp.com.evil.org/album/x': '', 'https://example.com/album/1': '', 'просто текст': '',
    };
    for (const [url, expected] of Object.entries(cases)) {
      assertEqual(await b.eval(`(() => { const d = YMD.registry.detectByUrl(${JSON.stringify(url)}); return d ? d.service.name + ':' + d.parsed.type : ''; })()`), expected, url);
    }
    const hint = await b.eval(`HANDLERS.detectUrl({ url: 'https://music.yandex.ru/home' }).error`);
    if (!hint.includes('Нужна ссылка на трек')) throw new Error(hint);
  },

  async 'почти пустой ответ сервера — ошибка, а не битый файл'(b) {
    const msg = await b.eval(`downloadAndTag({ url: 'data:audio/mpeg;base64,AAAA', codec: 'mp3', filename: 'x.mp3' }).then(() => 'сохранилось', (e) => e.message)`);
    if (!msg.includes('пустым')) throw new Error('ожидалась ошибка про пустой файл, получено: ' + msg);
    assertEqual(b.downloadedFiles(), [], 'файлы');
  },

  async 'сравнение версий'(b) {
    const cases = [
      ['3.14.0', '3.13.2', true], ['3.13.2', '3.14.0', false], ['3.14.0', '3.14.0', false],
      ['3.10.0', '3.9.2', true], ['v4.0.0', '3.99.99', true], ['3.14', '3.14.0', false],
      // Четвёртое число — пересборка десктопа, расширение не дёргаем
      ['3.14.0.1', '3.14.0', false], ['3.14.1.0', '3.14.0', true],
    ];
    for (const [latest, current, expected] of cases) {
      assertEqual(await b.eval(`YMD.update.isNewer(${JSON.stringify(latest)}, ${JSON.stringify(current)})`), expected, `${latest} новее ${current}`);
    }
  },

  async 'попап показывает настоящую версию и уведомление о новой'(b) {
    const setUpdate = (version) => b.eval(`chrome.storage.local.set({ ymdUpdate: { checkedAt: Date.now(), version: '${version}', url: 'https://example.com/new.zip' } }).then(() => YMD.update.refreshBadge()).then(() => true)`);
    const read = (s) => b.eval(`JSON.stringify({
      display: document.getElementById('update-banner').style.display,
      version: document.getElementById('update-version').textContent,
      link: document.getElementById('update-link').href,
      footer: document.getElementById('footer-version').textContent })`, s).then(JSON.parse);
    const badge = () => b.eval(`chrome.action.getBadgeText({})`);

    // Новой версии нет — баннер скрыт
    await updateChecked(b);
    await setUpdate(MANIFEST.version);
    let popup = await b.openPopup();
    let st = await read(popup.sessionId);
    assertEqual(st.display, 'none', 'баннер без обновления');
    assertEqual(st.footer, 'v' + MANIFEST.version, 'версия в футере');
    await b.send('Target.closeTarget', { targetId: popup.targetId });

    // Вышла новая — баннер и значок
    await setUpdate('99.1.2');
    assertEqual(await badge(), 'NEW', 'значок');
    popup = await b.openPopup();
    st = await read(popup.sessionId);
    assertEqual([st.display, st.version, st.link], ['block', '99.1.2', 'https://example.com/new.zip'], 'баннер');

    // «Не напоминать» — до следующей версии
    await b.eval(`document.getElementById('update-dismiss').click(); new Promise((r) => setTimeout(() => r(true), 300))`, popup.sessionId);
    assertEqual(await badge(), '', 'значок после «не напоминать»');
    await b.send('Target.closeTarget', { targetId: popup.targetId });
    popup = await b.openPopup();
    assertEqual((await read(popup.sessionId)).display, 'none', 'баннер после «не напоминать»');
    await b.send('Target.closeTarget', { targetId: popup.targetId });

    await setUpdate('99.1.3');
    assertEqual(await badge(), 'NEW', 'значок для следующей версии');
  },

  async 'сообщить об ошибке предлагаем, только если это поломка'(b) {
    const { sessionId } = await b.openPopup();
    const report = () => b.eval(`document.getElementById('status').querySelector('a')?.href || ''`, sessionId);
    const show = (job) => b.eval(`chrome.runtime.sendMessage({ action: 'ymdJob', job: ${JSON.stringify({ failed: [], downloaded: 0, total: 0, ...job })} }).catch(() => {}).then(() => sleep(200)).then(() => true)`);

    await show({ status: 'error', error: 'Яндекс ответил ошибкой 403' });
    const url = new URL(await report());
    assertEqual(url.pathname, '/vladimir120307-droid/yandex-music-downloader/issues/new', 'адрес формы');
    assertEqual(url.searchParams.get('version'), 'v' + MANIFEST.version, 'версия в форме');
    assertEqual(url.searchParams.get('console'), 'Яндекс ответил ошибкой 403', 'ошибка в форме');

    await show({ status: 'error', code: 'geo', error: 'Недоступна из вашей страны' });
    assertEqual(await report(), '', 'ссылка, когда дело не в поломке');

    await b.eval(`document.getElementById('url-input').value = ''; document.getElementById('paste-btn').click(); true`, sessionId);
    assertEqual(await report(), '', 'ссылка при пустом поле');
  },

  async 'попап помещается в свою ширину'(b) {
    const { sessionId } = await b.openPopup();
    await b.send('Emulation.setDeviceMetricsOverride', { width: 340, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId);
    const wide = await b.eval(`(() => {
      document.getElementById('status').textContent = 'x'.repeat(300);
      document.getElementById('status').style.display = 'block';
      return [document.documentElement.scrollWidth, ...[...document.querySelectorAll('.setting-row > :last-child')].map((e) => Math.round(e.getBoundingClientRect().right))].filter((x) => x > 340);
    })()`, sessionId);
    assertEqual(wide, [], 'вылезает за край');
  },

  async 'GitHub отдаёт данные для проверки обновлений'(b) {
    const u = await b.eval(`YMD.update.check(true).then(() => chrome.storage.local.get('ymdUpdate')).then((d) => d.ymdUpdate)`);
    // Лимит анонимных запросов к GitHub на общих IP раннеров быстро кончается: это не поломка
    if (!u.version) return 'пропущено: GitHub не ответил (лимит запросов)';
    if (!/^\d+\.\d+\.\d+$/.test(u.version)) throw new Error('странная версия: ' + u.version);
    if (!/^https:\/\/github\.com\/.+\.zip$/.test(u.url)) throw new Error('странная ссылка: ' + u.url);
  },
};

const LIVE_TESTS = {
  async 'трек по ссылке /album/X/track/Y (#62)'(b) {
    const n = await b.eval(`(async () => { const s = YMD.registry.get('yandex');
      const t = await s.listTracks(s.parseUrl('https://music.yandex.ru/album/${ALBUM_ID}/track/${TRACK_ID}'));
      if (!t[0].title || !t[0].artist) throw new Error('пустые метаданные: ' + JSON.stringify(t[0]));
      return t.length; })()`);
    assertEqual(n, 1, 'треков');
  },

  async 'трек по ссылке /track/Y'(b) {
    const n = await b.eval(`(async () => { const s = YMD.registry.get('yandex');
      return (await s.listTracks(s.parseUrl('https://music.yandex.ru/track/${TRACK_ID}'))).length; })()`);
    assertEqual(n, 1, 'треков');
  },

  async 'альбом'(b) {
    const n = await b.eval(`(async () => { const s = YMD.registry.get('yandex');
      return (await s.listTracks(s.parseUrl('https://music.yandex.ru/album/${ALBUM_ID}'))).length; })()`);
    if (!n) throw new Error('в альбоме нет треков');
  },

  async 'все треки исполнителя и чарт'(b) {
    const res = await b.eval(`(async () => { const s = YMD.registry.get('yandex'); const out = [];
      for (const url of ['https://music.yandex.ru/artist/41114', 'https://music.yandex.ru/chart']) {
        const t = await s.listTracks(s.parseUrl(url));
        out.push([t.length > 50, new Set(t.map((x) => x.trackId)).size === t.length, !!t.collection.title, t.every((x) => x.title)]);
      } return out; })()`);
    assertEqual(res, [[true, true, true, true], [true, true, true, true]], 'списки');
  },

  async 'скачивание по ссылке (обсуждение #12, «Скачано 0/64»)'(b) {
    // Бесплатный эпизод подкаста: полный MP3 отдают без аккаунта
    await b.eval(`startJob('${FREE_EPISODE}').started`);
    await waitJobEnd(b, 80000);
    const job = await getJob(b);
    assertEqual([job.status, job.downloaded], ['done', 1], `итог (${await jobText(b)})`);
    if (!/\.mp3$/.test(b.downloadedFiles()[0] || '')) throw new Error('файл не сохранился: ' + JSON.stringify(b.downloadedFiles()));
  },

  async 'отрывок не выдаётся за полный трек'(b) {
    await b.eval(`startJob('https://music.yandex.ru/album/${ALBUM_ID}/track/${TRACK_ID}').started`);
    await waitJobEnd(b);
    assertEqual((await getJob(b)).failed.map((f) => f.code), ['token'], 'причина');
    assertEqual(b.downloadedFiles(), [], 'файлы');
  },

  async 'SoundCloud: полный трек с тегами'(b) {
    await b.eval(`startJob('https://soundcloud.com/forss/flickermood').started`);
    await waitJobEnd(b, 80000);
    assertEqual((await getJob(b)).downloaded, 1, await jobText(b));
    const [file] = b.downloadedFiles();
    const size = fs.statSync(path.join(b.downloads, file)).size;
    if (!/\.m4a$/.test(file) || size < 3e6) throw new Error(`${file}: ${size} байт`);
  },

  async 'Bandcamp: трек с тегами, дискография целиком'(b) {
    await b.eval(`startJob('https://kinggizzard.bandcamp.com/track/phantom-island').started`);
    await waitJobEnd(b, 80000);
    assertEqual((await getJob(b)).downloaded, 1, await jobText(b));
    const head = fs.readFileSync(path.join(b.downloads, b.downloadedFiles()[0])).subarray(0, 3).toString();
    assertEqual(head, 'ID3', 'теги');
    // Страницы самих релизов не открываем, чтобы не нагружать сайт
    const opened = await b.eval(`(async () => { const real = fetch; const pages = new Set();
      YMD.utils.sleep = () => Promise.resolve();
      globalThis.fetch = (url, o) => { if (!/\\/(album|track)\\//.test(url)) return real(url, o); pages.add(url); return Promise.resolve(new Response('', { status: 404 })); };
      const s = YMD.registry.get('bandcamp');
      await s.listTracks(s.parseUrl('https://kinggizzard.bandcamp.com'), {});
      return pages.size; })()`);
    if (opened < 25) throw new Error('найдено релизов: ' + opened);
  },

  async 'ссылка на аудио: download-info отвечает как раньше'(b) {
    const fields = await b.eval(`(async () => {
      const r = await fetch('https://api.music.yandex.net/tracks/${TRACK_ID}/download-info', {
        headers: { Accept: 'application/json', 'X-Yandex-Music-Client': 'YandexMusicAndroid/24023621' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const list = (await r.json()).result;
      if (!list.length) throw new Error('пустой список');
      return Object.keys(list[0]).filter((k) => ['codec', 'bitrateInKbps', 'downloadInfoUrl'].includes(k)).sort();
    })()`);
    assertEqual(fields, ['bitrateInKbps', 'codec', 'downloadInfoUrl'], 'поля');
  },
};

async function run() {
  const all = { ...(GROUP !== 'live' ? CI_TESTS : {}), ...(GROUP !== 'ci' ? LIVE_TESTS : {}) };
  const tests = Object.fromEntries(Object.entries(all).filter(([name]) => name.includes(FILTER)));
  const queue = Object.entries(tests);
  let failed = 0;

  // Свой браузер на каждый тест: папка загрузок и хранилище не должны
  // пересекаться. Поэтому же их можно гонять по нескольку сразу.
  const runOne = async (name, fn) => {
    const browser = new Browser();
    let timer;
    try {
      await browser.start();
      const note = await Promise.race([
        fn(browser),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('таймаут 90 с')), 90000); }),
      ]);
      console.log(`ok    ${name}${note ? ` (${note})` : ''}`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${name}\n      ${e.message}`);
    } finally {
      clearTimeout(timer);
      await browser.stop();
    }
  };
  const worker = async () => {
    while (queue.length) await runOne(...queue.shift());
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));

  console.log(`\n${Object.keys(tests).length - failed} из ${Object.keys(tests).length} прошло`);
  process.exit(failed ? 1 : 0);
}

run();
