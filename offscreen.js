// Offscreen document — создаёт blob: URL для скачивания файлов.
// MV3 service worker не имеет URL.createObjectURL, а передача больших файлов
// через data: URL в chrome.downloads.download грузит Browser Process и может
// ронять Chrome по памяти.
//
// Байты приходят через client.postMessage с Transferable ArrayBuffer (без
// копирования и без JSON-сериализации chrome.runtime.sendMessage).

const blobUrls = new Map();  // id → url (чтобы потом revoke)

function makeBlobUrl(id, buffer, mime) {
  const blob = new Blob([buffer], { type: mime || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  blobUrls.set(id, url);
  return url;
}

function revokeBlob(id) {
  const url = blobUrls.get(id);
  if (url) {
    try { URL.revokeObjectURL(url); } catch {}
    blobUrls.delete(id);
  }
}

if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    const msg = event.data;
    const port = event.ports && event.ports[0];
    if (!msg || msg.target !== 'offscreen') return;

    if (msg.action === 'makeBlobUrl') {
      try {
        const url = makeBlobUrl(msg.id, msg.buffer, msg.mime);
        if (port) port.postMessage({ ok: true, url });
      } catch (e) {
        if (port) port.postMessage({ ok: false, error: e.message || String(e) });
      }
      return;
    }

    if (msg.action === 'revokeBlobUrl') {
      revokeBlob(msg.id);
      if (port) port.postMessage({ ok: true });
    }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;

  if (msg.action === 'revokeBlobUrl') {
    revokeBlob(msg.id);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === 'getBlobCount') {
    sendResponse({ count: blobUrls.size });
    return true;
  }
});
