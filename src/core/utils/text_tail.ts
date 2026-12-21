const CHUNK_BYTES = 64 * 1024;

/** A UTF-8 suffix. Only decoding the result needs a contiguous copy. */
export class TextTail {
  private readonly chunks: Buffer[] = [];
  private start = 0;
  private free = 0;
  private bytes = 0;

  append(text: string): number {
    const data = Buffer.from(text);
    let offset = 0;
    while (offset < data.length) {
      if (!this.free) {
        this.chunks.push(Buffer.allocUnsafe(CHUNK_BYTES));
        this.free = CHUNK_BYTES;
      }
      const written = data.copy(this.chunks.at(-1)!, CHUNK_BYTES - this.free, offset);
      this.free -= written;
      offset += written;
    }
    this.bytes += data.length;
    return data.length;
  }

  trim(maxBytes: number): void {
    if (this.bytes > maxBytes) this.discard(this.bytes - maxBytes);
  }

  discard(count: number): number {
    const removed = Math.min(this.bytes, count);
    this.start += removed;
    if (this.start >= CHUNK_BYTES) {
      this.chunks.splice(0, Math.floor(this.start / CHUNK_BYTES));
      this.start %= CHUNK_BYTES;
    }
    this.bytes -= removed;
    return removed;
  }

  get text(): string {
    if (!this.bytes) return "";
    const chunks = this.chunks.slice();
    chunks[chunks.length - 1] = chunks.at(-1)!.subarray(0, CHUNK_BYTES - this.free);
    chunks[0] = chunks[0]!.subarray(this.start);
    const data = Buffer.concat(chunks, this.bytes);
    let offset = 0;
    // A byte limit can split the oldest remaining code point.
    while (offset < data.length && (data[offset]! & 0xc0) === 0x80) offset++;
    return data.toString("utf8", offset);
  }
}
