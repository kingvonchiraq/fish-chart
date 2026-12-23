/* Reads one big map file that is hosted as several smaller ones. meta: { size, piece, v } */
self.partUrl = (base, i) => `${base}-${String(i).padStart(2, '0')}.bin`;
self.PartSource = class {
  constructor(base, meta) { this.base = base; this.m = meta; }
  getKey() { return this.base + this.m.v; }
  async getBytes(at, len, signal) {
    const end = Math.min(this.m.size, at + len), P = this.m.piece, out = new Uint8Array(end - at), jobs = [];
    for (let a = at; a < end;) {
      const i = Math.floor(a / P), b = Math.min(end, (i + 1) * P), from = a;
      jobs.push(fetch(`${self.partUrl(this.base, i)}?v=${this.m.v}`, { signal, headers: { Range: `bytes=${a - i * P}-${b - i * P - 1}` } }).then(async r => {
        if (r.status !== 206) throw Error('Could not reach the map file.');
        const d = new Uint8Array(await r.arrayBuffer()); if (d.length !== b - from) throw Error('The map file was cut short.'); out.set(d, from - at);
      })); a = b;
    }
    await Promise.all(jobs); return { data: out.buffer };
  }
};
