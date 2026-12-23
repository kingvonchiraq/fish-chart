/* Reads one big map file that is hosted as several smaller ones. meta: { size, piece, v } */
self.partUrl = (base, i) => `${base}-${String(i).padStart(2, '0')}.bin`;
self.PartSource = class {
  constructor(base, meta) { this.base = base; this.m = meta; }
  getKey() { return this.base + this.m.v; }
  /* web hosts sometimes answer with an error or a short reply: try again, skipping the browser's saved copy */
  async piece(i, a, b, signal) {
    for (let n = 0; ; n++) {
      try {
        const r = await fetch(`${self.partUrl(this.base, i)}?v=${this.m.v}`, { signal, cache: n ? 'reload' : 'default', headers: { Range: `bytes=${a}-${b - 1}` } });
        if (r.status !== 206) throw Error('Could not reach the map file.');
        const d = new Uint8Array(await r.arrayBuffer()); if (d.length !== b - a) throw Error('The map file was cut short.'); return d;
      } catch (e) { if (signal?.aborted || n === 4) throw e; await new Promise(k => setTimeout(k, 300 * 2 ** n * (1 + Math.random()))); }
    }
  }
  async getBytes(at, len, signal) {
    const end = Math.min(this.m.size, at + len), P = this.m.piece, out = new Uint8Array(end - at), jobs = [];
    for (let a = at; a < end;) {
      const i = Math.floor(a / P), b = Math.min(end, (i + 1) * P), from = a;
      jobs.push(this.piece(i, a - i * P, b - i * P, signal).then(d => out.set(d, from - at))); a = b;
    }
    await Promise.all(jobs); return { data: out.buffer };
  }
};
