'use strict';
/*
 * zip-writer.js — tiny streaming ZIP writer (no dependencies).
 * Writes straight to disk as files arrive, so even a 1 GB download never sits in memory.
 */
const fs = require('fs');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function dosDateTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}
const NO_COMPRESS = /\.(png|jpe?g|gif|webp|avif|woff2?|mp4|webm|mp3|m4a|zip|gz|7z|rar|pdf)$/i;

class ZipWriter {
  constructor(filePath) {
    this.out = fs.createWriteStream(filePath);
    this.offset = 0;
    this.entries = [];
    this.chain = Promise.resolve();
    this.error = null;
    this.out.on('error', (e) => { this.error = e; });
  }

  _write(buf) {
    return new Promise((resolve, reject) => {
      if (this.error) return reject(this.error);
      const onErr = (e) => reject(e);
      this.out.once('error', onErr);
      const ok = this.out.write(buf);
      this.offset += buf.length;
      if (ok) { this.out.removeListener('error', onErr); resolve(); }
      else this.out.once('drain', () => { this.out.removeListener('error', onErr); resolve(); });
    });
  }

  addFile(name, data) {
    const p = this.chain.then(() => this._add(name, data));
    this.chain = p.catch(() => {});
    return p;
  }

  async _add(name, data) {
    if (this.entries.length >= 65000) throw new Error('Too many files for one zip.');
    if (this.offset > 0xF0000000) throw new Error('The zip would pass 4 GB. Lower the size limit.');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    let method = 0; let body = data;
    if (data.length > 128 && !NO_COMPRESS.test(name)) {
      const d = zlib.deflateRawSync(data, { level: 6 });
      if (d.length < data.length) { method = 8; body = d; }
    }
    const { time, date } = dosDateTime(new Date());
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(method, 8);
    h.writeUInt16LE(time, 10); h.writeUInt16LE(date, 12); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(body.length, 18); h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(0, 28);
    const offset = this.offset;
    await this._write(h); await this._write(nameBuf); await this._write(Buffer.from(body.buffer, body.byteOffset, body.length));
    this.entries.push({ nameBuf, crc, method, csize: body.length, usize: data.length, time, date, offset });
  }

  async finish() {
    await this.chain;
    const cdStart = this.offset;
    for (const e of this.entries) {
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
      c.writeUInt16LE(e.method, 10); c.writeUInt16LE(e.time, 12); c.writeUInt16LE(e.date, 14); c.writeUInt32LE(e.crc, 16);
      c.writeUInt32LE(e.csize, 20); c.writeUInt32LE(e.usize, 24); c.writeUInt16LE(e.nameBuf.length, 28);
      c.writeUInt32LE(e.offset, 42);
      await this._write(c); await this._write(e.nameBuf);
    }
    const cdSize = this.offset - cdStart;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(this.entries.length, 8); end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(cdStart, 16);
    await this._write(end);
    await new Promise((resolve, reject) => { this.out.once('error', reject); this.out.end(resolve); });
  }
}

module.exports = { ZipWriter };
