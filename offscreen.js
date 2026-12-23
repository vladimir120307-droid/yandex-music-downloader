// Offscreen document — создаёт blob: URL для скачивания файлов.
// В service worker нет URL.createObjectURL, а большой data: URL остаётся в
// памяти самого браузера и на длинных плейлистах роняет его (issue #80).
//
// Байты приходят через client.postMessage с Transferable ArrayBuffer (без
// копирования и без JSON-сериализации chrome.runtime.sendMessage).

const blobUrls = new Set();

navigator.serviceWorker.addEventListener('message', (event) => {
  const msg = event.data;
  const port = event.ports?.[0];
  if (msg?.target !== 'offscreen' || msg.action !== 'makeBlobUrl') return;
  try {
    const url = URL.createObjectURL(new Blob([msg.buffer], { type: msg.mime || 'application/octet-stream' }));
    blobUrls.add(url);
    port?.postMessage({ ok: true, url });
  } catch (e) {
    port?.postMessage({ ok: false, error: e.message || String(e) });
  }
});
navigator.serviceWorker.startMessages();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;

  // Освобождаем по самому URL: background мог перезапуститься и забыть всё остальное
  if (msg.action === 'revokeBlobUrl') {
    URL.revokeObjectURL(msg.url);
    blobUrls.delete(msg.url);
    sendResponse({ ok: true });
  }

  if (msg.action === 'getBlobCount') sendResponse({ count: blobUrls.size });
});
