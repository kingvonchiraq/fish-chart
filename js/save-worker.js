/* Saves a map file on the device in pieces, so an interrupted download carries on where it stopped.
   The first piece is written last: until then the file has no valid header and the app ignores it. */
importScripts('parts.js');
const C = 8 << 20, wait = t => new Promise(r => setTimeout(r, t));
onmessage = async e => {
  const { url, file, name, part, meta } = e.data; let h;
  try {
    let total, tag, read;
    if (file) { total = file.size; tag = null; read = (a, b) => file.slice(a, b).arrayBuffer(); }
    else {
      /* pieces are a whole number of 8 MB blocks, so one read never spans two */
      const get = async (a, b) => { const i = meta ? Math.floor(a / meta.piece) : 0, o = meta ? i * meta.piece : 0, r = await fetch(meta ? `${partUrl(url, i)}?v=${meta.v}` : url, { headers: { Range: `bytes=${a - o}-${b - o - 1}` }, cache: 'no-store' }); if (r.status !== 206) throw Error('Could not reach the map file.'); return r; };
      if (meta) { total = meta.size; tag = meta.v; }
      else { const r = await get(0, 1); total = +r.headers.get('content-range').split('/')[1]; tag = total + '|' + r.headers.get('last-modified'); }
      read = async (a, b) => { for (let i = 0; ; i++) try { const d = await (await get(a, b)).arrayBuffer(); if (d.byteLength !== b - a) throw Error('The copy was cut short.'); return d; } catch (x) { if (i === 5) throw Error('The connection dropped. Tap Save again to carry on from here.'); await wait(1000 * 2 ** i); } };
    }
    h = await (await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true })).createSyncAccessHandle();
    const put = (d, at) => { if (h.write(new Uint8Array(d), { at }) !== d.byteLength) throw new DOMException('', 'QuotaExceededError'); };
    let at = C;
    if (tag && part === tag && h.getSize() > C) at = Math.max(C, Math.floor(h.getSize() / C) * C);
    else { h.truncate(0); h.flush(); }
    postMessage({ tag, n: at - C, total });
    for (; at < total; at += C) { put(await read(at, Math.min(total, at + C)), at); h.flush(); postMessage({ n: at, total }); }
    put(await read(0, Math.min(C, total)), 0); h.flush(); if (h.getSize() !== total) throw Error('The copy was cut short. Try again.');
    h.close(); postMessage({ done: 1 });
  } catch (x) { try { h?.close(); } catch { } postMessage({ err: x.message || 'Saving failed.', quota: x.name === 'QuotaExceededError' }); }
};
