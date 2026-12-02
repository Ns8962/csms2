import { crc32 } from 'node:zlib';

/**
 * A streaming ZIP writer for files that are already compressed (JPEG): entries are STORED, never deflated, so a
 * 500 KB image costs no CPU and the archive can be sent while it is being built. Nothing but the central directory
 * (about 100 bytes per entry) is kept in memory, and ZIP64 is written when the archive needs it (more than 65,534
 * entries, or a central directory that starts beyond 4 GB), so a whole clinic's images (hundreds of thousands of
 * files, hundreds of GB) is a valid archive.
 *
 * Every entry is at most 4 GB (an image is not): sizes are 32-bit, only the offsets and counts can need ZIP64.
 * Names are UTF-8 (general purpose flag bit 11). Backpressure is the sink's job: `write` may return a promise, and
 * the writer waits for it before it goes on.
 *
 * Format reference: PKWARE APPNOTE 6.3.x (local file header 4.3.7, data descriptor 4.3.9, central directory 4.3.12,
 * ZIP64 end of central directory 4.3.14 / locator 4.3.15, extended information extra field 4.5.3).
 */

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const MAX_ENTRY_SIZE = MAX32 - 1;
const CD_CHUNK = 1 << 20;

export type ZipSink = (chunk: Buffer) => void | Promise<void>;

export interface ZipLimits {
  /** An offset, size or count of this value or more needs ZIP64 (the format's own value is 0xFFFFFFFF). Lowered by tests only. */
  limit32?: number;
  /** An entry count of this value or more needs ZIP64 (the format's own value is 0xFFFF). Lowered by tests only. */
  limit16?: number;
}

/** MS-DOS date and time of an instant as it reads in Thai time (UTC+7); the format cannot hold a time zone. */
export function dosDateTime(at: Date): { time: number; date: number } {
  const t = new Date(at.getTime() + 7 * 3_600_000);
  const year = t.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1980) return { time: 0, date: (1 << 5) | 1 };
  if (year > 2107) return { time: 0, date: ((2107 - 1980) << 9) | (12 << 5) | 31 };
  return {
    time: (t.getUTCHours() << 11) | (t.getUTCMinutes() << 5) | (t.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((t.getUTCMonth() + 1) << 5) | t.getUTCDate(),
  };
}

interface Entry {
  name: Buffer;
  crc: number;
  size: number;
  offset: number;
  time: number;
  date: number;
  flags: number;
}

export class ZipWriter {
  private offset = 0;
  private count = 0;
  private finished = false;
  private readonly limit32: number;
  private readonly limit16: number;
  /** Serialised central directory records, in big chunks (one Buffer per entry would cost more than the record). */
  private readonly cd: Buffer[] = [];
  private cdCurrent: Buffer = Buffer.allocUnsafe(CD_CHUNK);
  private cdUsed = 0;
  private cdLength = 0;

  constructor(
    private readonly sink: ZipSink,
    limits: ZipLimits = {},
  ) {
    this.limit32 = limits.limit32 ?? MAX32;
    this.limit16 = limits.limit16 ?? MAX16;
  }

  /** Bytes sent to the sink so far. */
  get bytesWritten(): number {
    return this.offset;
  }

  get entries(): number {
    return this.count;
  }

  /** A file whose content is in memory: CRC and size are known, so its local header is complete. */
  async addBuffer(name: string, data: Buffer, mtime: Date): Promise<void> {
    this.assertOpen();
    if (data.length > MAX_ENTRY_SIZE) throw new Error('entry too large for this writer');
    const nameBuf = this.nameOf(name);
    const { time, date } = dosDateTime(mtime);
    const entry: Entry = { name: nameBuf, crc: crc32(data), size: data.length, offset: this.offset, time, date, flags: FLAG_UTF8 };
    await this.emit(this.localHeader(entry, true));
    if (data.length > 0) await this.emit(data);
    this.remember(entry);
  }

  /**
   * A file read in pieces: CRC and size are written after the data, in a data descriptor. `chunks` yields the content;
   * its total length must be at most 4 GB.
   */
  async addStream(name: string, mtime: Date, chunks: AsyncIterable<Buffer>): Promise<void> {
    this.assertOpen();
    const nameBuf = this.nameOf(name);
    const { time, date } = dosDateTime(mtime);
    const entry: Entry = { name: nameBuf, crc: 0, size: 0, offset: this.offset, time, date, flags: FLAG_UTF8 | FLAG_DESCRIPTOR };
    await this.emit(this.localHeader(entry, false));
    let crc = 0;
    let size = 0;
    for await (const chunk of chunks) {
      if (chunk.length === 0) continue;
      size += chunk.length;
      if (size > MAX_ENTRY_SIZE) throw new Error('entry too large for this writer');
      crc = crc32(chunk, crc);
      await this.emit(chunk);
    }
    entry.crc = crc;
    entry.size = size;
    const descriptor = Buffer.allocUnsafe(16);
    descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
    await this.emit(descriptor);
    this.remember(entry);
  }

  /** Writes the central directory and the end records. The archive is valid only after this. */
  async finish(): Promise<void> {
    this.assertOpen();
    this.finished = true;
    const cdOffset = this.offset;
    this.flushCdChunk();
    for (const chunk of this.cd) await this.emit(chunk);
    this.cd.length = 0;
    const cdSize = this.cdLength;

    const zip64 = this.count >= this.limit16 || cdSize >= this.limit32 || cdOffset >= this.limit32;
    if (zip64) {
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(SIG_ZIP64_EOCD, 0);
      rec.writeBigUInt64LE(44n, 4); // size of the rest of this record
      rec.writeUInt16LE(45, 12); // version made by
      rec.writeUInt16LE(45, 14); // version needed
      rec.writeUInt32LE(0, 16); // this disk
      rec.writeUInt32LE(0, 20); // disk with the central directory
      rec.writeBigUInt64LE(BigInt(this.count), 24);
      rec.writeBigUInt64LE(BigInt(this.count), 32);
      rec.writeBigUInt64LE(BigInt(cdSize), 40);
      rec.writeBigUInt64LE(BigInt(cdOffset), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(SIG_ZIP64_LOCATOR, 0);
      locator.writeUInt32LE(0, 4); // disk with the ZIP64 end record
      locator.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8); // where that record starts
      locator.writeUInt32LE(1, 16); // number of disks
      await this.emit(rec);
      await this.emit(locator);
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    const n16 = this.count >= this.limit16 ? MAX16 : this.count;
    eocd.writeUInt16LE(n16, 8);
    eocd.writeUInt16LE(n16, 10);
    eocd.writeUInt32LE(cdSize >= this.limit32 ? MAX32 : cdSize, 12);
    eocd.writeUInt32LE(cdOffset >= this.limit32 ? MAX32 : cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    await this.emit(eocd);
  }

  // ------------------------------------------------------------------ internals

  private assertOpen(): void {
    if (this.finished) throw new Error('zip already finished');
  }

  private nameOf(name: string): Buffer {
    const buf = Buffer.from(name, 'utf8');
    if (buf.length === 0 || buf.length > MAX16) throw new Error('bad entry name length');
    return buf;
  }

  private async emit(chunk: Buffer): Promise<void> {
    this.offset += chunk.length;
    await this.sink(chunk);
  }

  private localHeader(entry: Entry, complete: boolean): Buffer {
    const out = Buffer.allocUnsafe(30 + entry.name.length);
    out.writeUInt32LE(SIG_LOCAL, 0);
    out.writeUInt16LE(20, 4); // version needed
    out.writeUInt16LE(entry.flags, 6);
    out.writeUInt16LE(0, 8); // method: stored
    out.writeUInt16LE(entry.time, 10);
    out.writeUInt16LE(entry.date, 12);
    out.writeUInt32LE(complete ? entry.crc : 0, 14);
    out.writeUInt32LE(complete ? entry.size : 0, 18);
    out.writeUInt32LE(complete ? entry.size : 0, 22);
    out.writeUInt16LE(entry.name.length, 26);
    out.writeUInt16LE(0, 28); // no extra field
    entry.name.copy(out, 30);
    return out;
  }

  /** Appends the entry's central directory record (with ZIP64 offset when it needs one). */
  private remember(entry: Entry): void {
    const needsOffset64 = entry.offset >= this.limit32;
    const extraLen = needsOffset64 ? 12 : 0;
    const length = 46 + entry.name.length + extraLen;
    if (this.cdUsed + length > CD_CHUNK) this.flushCdChunk();
    const out = length > CD_CHUNK ? Buffer.allocUnsafe(length) : this.cdCurrent;
    const at = length > CD_CHUNK ? 0 : this.cdUsed;
    out.writeUInt32LE(SIG_CENTRAL, at);
    out.writeUInt16LE(45, at + 4); // version made by (MS-DOS, 4.5)
    out.writeUInt16LE(needsOffset64 ? 45 : 20, at + 6); // version needed
    out.writeUInt16LE(entry.flags, at + 8);
    out.writeUInt16LE(0, at + 10); // method: stored
    out.writeUInt16LE(entry.time, at + 12);
    out.writeUInt16LE(entry.date, at + 14);
    out.writeUInt32LE(entry.crc, at + 16);
    out.writeUInt32LE(entry.size, at + 20);
    out.writeUInt32LE(entry.size, at + 24);
    out.writeUInt16LE(entry.name.length, at + 28);
    out.writeUInt16LE(extraLen, at + 30);
    out.writeUInt16LE(0, at + 32); // comment
    out.writeUInt16LE(0, at + 34); // disk number start
    out.writeUInt16LE(0, at + 36); // internal attributes
    out.writeUInt32LE(0, at + 38); // external attributes
    out.writeUInt32LE(needsOffset64 ? MAX32 : entry.offset, at + 42);
    entry.name.copy(out, at + 46);
    if (needsOffset64) {
      const x = at + 46 + entry.name.length;
      out.writeUInt16LE(0x0001, x); // ZIP64 extended information
      out.writeUInt16LE(8, x + 2);
      out.writeBigUInt64LE(BigInt(entry.offset), x + 4);
    }
    this.count++;
    this.cdLength += length;
    if (length > CD_CHUNK) this.cd.push(out);
    else this.cdUsed += length;
  }

  private flushCdChunk(): void {
    if (this.cdUsed > 0) {
      this.cd.push(this.cdCurrent.subarray(0, this.cdUsed));
      this.cdCurrent = Buffer.allocUnsafe(CD_CHUNK);
      this.cdUsed = 0;
    }
  }
}
