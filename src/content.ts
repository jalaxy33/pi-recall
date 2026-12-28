import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

export const CHUNK_BYTES = 64 * 1024;
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const RECORD_HEADER_BYTES = 4;

export interface ChunkPiece {
  raw: Buffer;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
}

export interface SegmentHeader {
  version: 1;
  ref?: ChunkLocation;
  recordId: string;
  sessionId: string;
  chunkIndex: number;
  chunkCount: number;
  toolCallId: string;
  toolName: string;
  kind: string;
  mime: string;
  searchable: boolean;
  createdAt: string;
  sourcePath?: string;
  recordChars: number;
  recordLines: number;
  recordBytes: number;
  recordSha256: string;
  chunkSha256: string;
  codec: "zstd" | "raw";
  rawSize: number;
  storedSize: number;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
}

export interface ChunkLocation {
  segmentId: string;
  offset: number;
  storedSize: number;
  rawSize: number;
  codec: "zstd" | "raw";
}

export interface ScannedChunk extends ChunkLocation {
  header: SegmentHeader;
}

function compareVersion(a: string, b: string): number {
  const pa = a.split(".").map((part) => Number(part.replace(/[^0-9].*$/, "")) || 0);
  const pb = b.split(".").map((part) => Number(part.replace(/[^0-9].*$/, "")) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const delta = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

export function assertNodeRuntime(): void {
  const version = process.versions.node ?? "0.0.0";
  if (compareVersion(version, "22.19.0") < 0) {
    throw new Error(`pi-recall requires Node.js >= 22.19.0 (current ${version})`);
  }
  if (typeof zstdCompressSync !== "function" || typeof zstdDecompressSync !== "function") {
    throw new Error("pi-recall requires node:zlib zstd support (Node.js >= 22.15.0)");
  }
}

function countNewlines(buf: Buffer, start = 0, end = buf.length): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (buf[i] === 0x0a) count++;
  }
  return count;
}

function lineCountForText(buf: Buffer): number {
  if (buf.length === 0) return 0;
  const newlines = countNewlines(buf);
  return newlines + (buf[buf.length - 1] === 0x0a ? 0 : 1);
}

function pushChunk(out: ChunkPiece[], buf: Buffer, start: number, end: number, startLine: number): void {
  if (end <= start) return;
  const raw = Buffer.from(buf.subarray(start, end));
  const newlines = countNewlines(raw);
  const endsWithNewline = raw.length > 0 && raw[raw.length - 1] === 0x0a;
  const endLine = startLine + Math.max(0, newlines - (endsWithNewline ? 1 : 0));
  out.push({ raw, startByte: start, endByte: end, startLine, endLine });
}

export function chunkText(buf: Buffer, maxBytes = CHUNK_BYTES): ChunkPiece[] {
  const out: ChunkPiece[] = [];
  if (buf.length === 0) return out;
  let chunkStart = 0;
  let chunkStartLine = 1;
  let currentLine = 1;
  let pos = 0;

  while (pos < buf.length) {
    const newline = buf.indexOf(0x0a, pos);
    const segEnd = newline >= 0 ? newline + 1 : buf.length;
    const lineLen = segEnd - pos;

    if (lineLen > maxBytes) {
      if (pos > chunkStart) {
        pushChunk(out, buf, chunkStart, pos, chunkStartLine);
        chunkStart = pos;
        chunkStartLine = currentLine;
      }
      let cur = pos;
      while (segEnd - cur > maxBytes) {
        let cut = cur + maxBytes;
        // Back up to a UTF-8 character boundary when possible.
        while (cut > cur && cut < buf.length && (buf[cut] & 0xc0) === 0x80) cut--;
        if (cut === cur) cut = Math.min(segEnd, cur + maxBytes);
        pushChunk(out, buf, cur, cut, currentLine);
        cur = cut;
      }
      chunkStart = cur;
      chunkStartLine = currentLine;
      pos = segEnd;
      if (newline >= 0) currentLine++;
      continue;
    }

    if (pos > chunkStart && segEnd - chunkStart > maxBytes) {
      pushChunk(out, buf, chunkStart, pos, chunkStartLine);
      chunkStart = pos;
      chunkStartLine = currentLine;
    }
    pos = segEnd;
    if (newline >= 0) currentLine++;
  }

  if (chunkStart < buf.length) {
    pushChunk(out, buf, chunkStart, buf.length, chunkStartLine);
  }
  return out;
}

export function chunkBinary(buf: Buffer, maxBytes = CHUNK_BYTES): ChunkPiece[] {
  const out: ChunkPiece[] = [];
  for (let start = 0; start < buf.length; start += maxBytes) {
    const end = Math.min(buf.length, start + maxBytes);
    out.push({
      raw: Buffer.from(buf.subarray(start, end)),
      startByte: start,
      endByte: end,
      startLine: 0,
      endLine: 0,
    });
  }
  return out;
}

export function encodeChunk(raw: Buffer): { codec: "zstd" | "raw"; data: Buffer } {
  const compressed = zstdCompressSync(raw);
  if (compressed.length < raw.length) {
    return { codec: "zstd", data: Buffer.from(compressed) };
  }
  return { codec: "raw", data: raw };
}

export function decodeChunk(
  data: Buffer,
  codec: "zstd" | "raw",
  ..._rest: unknown[]
): Buffer {
  if (codec === "zstd") return Buffer.from(zstdDecompressSync(data));
  if (codec === "raw") return Buffer.from(data);
  throw new Error(`Unsupported chunk codec: ${String(codec)}`);
}

export interface FileAnalysis {
  bytes: number;
  chars: number;
  lines: number;
  sha256: string;
  chunkCount: number;
}

function makeTextPiece(
  raw: Buffer,
  startByte: number,
  startLine: number,
): ChunkPiece {
  const newlines = countNewlines(raw);
  const endsWithNewline = raw.length > 0 && raw[raw.length - 1] === 0x0a;
  return {
    raw,
    startByte,
    endByte: startByte + raw.length,
    startLine,
    endLine: startLine + Math.max(0, newlines - (endsWithNewline ? 1 : 0)),
  };
}

export function* streamFileChunks(
  filePath: string,
  options: { text?: boolean; maxBytes?: number } = {},
): Generator<ChunkPiece> {
  const text = options.text ?? true;
  const maxBytes = options.maxBytes ?? CHUNK_BYTES;
  const fd = openSync(filePath, "r");
  try {
    if (!text) {
      let offset = 0;
      while (true) {
        const buf = Buffer.alloc(maxBytes);
        const n = readSync(fd, buf, 0, maxBytes, null);
        if (n <= 0) break;
        const raw = Buffer.from(buf.subarray(0, n));
        yield { raw, startByte: offset, endByte: offset + n, startLine: 0, endLine: 0 };
        offset += n;
      }
      return;
    }

    const readSize = Math.max(maxBytes, 256 * 1024);
    let buffer = Buffer.alloc(0);
    let fileOffset = 0;
    let currentLine = 1;

    const drain = function* (final: boolean): Generator<ChunkPiece> {
      while (buffer.length > maxBytes || (final && buffer.length > 0)) {
        let cut: number;
        if (final && buffer.length <= maxBytes) {
          cut = buffer.length;
        } else {
          const nl = buffer.lastIndexOf(0x0a, Math.min(maxBytes - 1, buffer.length - 1));
          if (nl >= 0) {
            cut = nl + 1;
          } else {
            cut = Math.min(maxBytes, buffer.length);
            while (cut > 0 && cut < buffer.length && (buffer[cut] & 0xc0) === 0x80) cut--;
            if (cut === 0) cut = Math.min(maxBytes, buffer.length);
          }
        }
        const raw = Buffer.from(buffer.subarray(0, cut));
        buffer = buffer.subarray(cut);
        const piece = makeTextPiece(raw, fileOffset, currentLine);
        fileOffset += cut;
        currentLine += countNewlines(raw);
        yield piece;
      }
    };

    while (true) {
      const chunk = Buffer.allocUnsafe(readSize);
      const n = readSync(fd, chunk, 0, readSize, null);
      if (n <= 0) break;
      buffer = buffer.length === 0 ? Buffer.from(chunk.subarray(0, n)) : Buffer.concat([buffer, chunk.subarray(0, n)]);
      yield* drain(false);
    }
    yield* drain(true);
  } finally {
    closeSync(fd);
  }
}

export function analyzeFileContent(
  filePath: string,
  options: { text?: boolean; maxBytes?: number } = {},
): FileAnalysis {
  const text = options.text ?? true;
  const hash = createHash("sha256");
  let bytes = 0;
  let chars = 0;
  let newlines = 0;
  let lastByte = -1;
  let chunkCount = 0;
  for (const piece of streamFileChunks(filePath, options)) {
    chunkCount++;
    bytes += piece.raw.length;
    if (piece.raw.length > 0) lastByte = piece.raw[piece.raw.length - 1];
    hash.update(piece.raw);
    if (text) {
      chars += piece.raw.toString("utf8").length;
      newlines += countNewlines(piece.raw);
    }
  }
  return {
    bytes,
    chars: text ? chars : bytes,
    lines: text ? (bytes === 0 ? 0 : newlines + (lastByte === 0x0a ? 0 : 1)) : 0,
    sha256: hash.digest("hex"),
    chunkCount,
  };
}

function segmentFileName(segmentId: string): string {
  return `${segmentId}.pack`;
}

export class ContentStore {
  readonly segmentsDir: string;
  private writer: { fd: number; segmentId: string; path: string; offset: number } | undefined;
  private readonly readers = new Map<string, number>();

  readonly readOnly: boolean;

  constructor(sessionDir: string, options: { readOnly?: boolean } = {}) {
    assertNodeRuntime();
    this.readOnly = Boolean(options.readOnly);
    if (!this.readOnly) {
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(sessionDir, 0o700);
      } catch {
        // mode is best-effort on platforms with restricted semantics (e.g. Windows)
      }
    }
    this.segmentsDir = join(sessionDir, "content", "segments");
    if (!this.readOnly) {
      mkdirSync(this.segmentsDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(join(sessionDir, "content"), 0o700);
        chmodSync(this.segmentsDir, 0o700);
      } catch {
        // best-effort
      }
    }
  }

  private nextSegmentNumber(): number {
    let max = 0;
    for (const name of readdirSync(this.segmentsDir)) {
      const match = /^(\d+)\.pack$/.exec(name);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return max + 1;
  }

  private openWriter(forceNew = false): { fd: number; segmentId: string; path: string; offset: number } {
    if (this.writer && !forceNew) return this.writer;
    if (this.writer) {
      try {
        fsyncSync(this.writer.fd);
        closeSync(this.writer.fd);
      } catch {
        // ignore close errors on rotation
      }
    }
    const number = this.nextSegmentNumber();
    const segmentId = String(number).padStart(6, "0");
    const path = join(this.segmentsDir, segmentFileName(segmentId));
    const fd = openSync(path, "wx", 0o600);
    this.writer = { fd, segmentId, path, offset: 0 };
    return this.writer;
  }

  private writeHeaderPacket(fullHeader: SegmentHeader, data?: Buffer): {
    segmentId: string;
    offset: number;
    storedSize: number;
  } {
    const headerBuf = Buffer.from(JSON.stringify(fullHeader), "utf8");
    const record = Buffer.alloc(RECORD_HEADER_BYTES);
    record.writeUInt32LE(headerBuf.length, 0);
    const payload = data ?? Buffer.alloc(0);
    const total = RECORD_HEADER_BYTES + headerBuf.length + payload.length;
    let writer = this.openWriter();
    if (writer.offset > 0 && writer.offset + total > MAX_SEGMENT_BYTES) {
      writer = this.openWriter(true);
    }
    const offset = writer.offset + RECORD_HEADER_BYTES + headerBuf.length;
    const packet = Buffer.concat([record, headerBuf, payload]);
    let written = 0;
    while (written < packet.length) {
      written += writeSync(writer.fd, packet, written, packet.length - written, writer.offset + written);
    }
    writer.offset += packet.length;
    return { segmentId: writer.segmentId, offset, storedSize: payload.length };
  }

  appendChunk(header: Omit<SegmentHeader, "version" | "storedSize" | "ref">, data: Buffer): ChunkLocation {
    if (this.readOnly) throw new Error("ContentStore is read-only");
    const fullHeader: SegmentHeader = { ...header, version: 1, storedSize: data.length };
    const location = this.writeHeaderPacket(fullHeader, data);
    return {
      segmentId: location.segmentId,
      offset: location.offset,
      storedSize: location.storedSize,
      rawSize: header.rawSize,
      codec: header.codec,
    };
  }

  appendChunkReference(header: Omit<SegmentHeader, "version" | "storedSize" | "ref">, ref: ChunkLocation): ChunkLocation {
    if (this.readOnly) throw new Error("ContentStore is read-only");
    const fullHeader: SegmentHeader = { ...header, version: 1, storedSize: 0, ref };
    this.writeHeaderPacket(fullHeader);
    return { ...ref };
  }

  sync(): void {
    if (this.writer) fsyncSync(this.writer.fd);
  }

  readChunk(location: ChunkLocation): Buffer {
    const path = join(this.segmentsDir, segmentFileName(location.segmentId));
    let fd = this.readers.get(location.segmentId);
    if (fd === undefined) {
      fd = openSync(path, "r");
      this.readers.set(location.segmentId, fd);
    }
    const data = Buffer.alloc(location.storedSize);
    let read = 0;
    while (read < data.length) {
      const n = readSync(fd, data, read, data.length - read, location.offset + read);
      if (n <= 0) throw new Error(`Unexpected EOF reading segment ${location.segmentId}`);
      read += n;
    }
    const decoded = decodeChunk(data, location.codec);
    if (decoded.length !== location.rawSize) {
      throw new Error(
        `Chunk size mismatch in segment ${location.segmentId} at ${location.offset}: ` +
          `expected ${location.rawSize}, got ${decoded.length}`,
      );
    }
    return decoded;
  }

  scanSegments(): ScannedChunk[] {
    this.sync();
    const out: ScannedChunk[] = [];
    const names = readdirSync(this.segmentsDir)
      .filter((name) => /^\d+\.pack$/.test(name))
      .sort();
    for (const name of names) {
      const segmentId = name.replace(/\.pack$/, "");
      const path = join(this.segmentsDir, name);
      const size = statSync(path).size;
      const fd = openSync(path, "r");
      try {
        let pos = 0;
        const lenBuf = Buffer.alloc(RECORD_HEADER_BYTES);
        while (pos + RECORD_HEADER_BYTES <= size) {
          const n = readSync(fd, lenBuf, 0, RECORD_HEADER_BYTES, pos);
          if (n !== RECORD_HEADER_BYTES) break;
          const headerLen = lenBuf.readUInt32LE(0);
          if (headerLen <= 0 || pos + RECORD_HEADER_BYTES + headerLen > size) break;
          const headerBuf = Buffer.alloc(headerLen);
          readSync(fd, headerBuf, 0, headerLen, pos + RECORD_HEADER_BYTES);
          const header = JSON.parse(headerBuf.toString("utf8")) as SegmentHeader;
          const offset = pos + RECORD_HEADER_BYTES + headerLen;
          if (offset + header.storedSize > size) break;
          if (header.ref) {
            out.push({
              segmentId: header.ref.segmentId,
              offset: header.ref.offset,
              storedSize: header.ref.storedSize,
              rawSize: header.ref.rawSize,
              codec: header.ref.codec,
              header,
            });
            pos = offset;
          } else {
            out.push({
              segmentId,
              offset,
              storedSize: header.storedSize,
              rawSize: header.rawSize,
              codec: header.codec,
              header,
            });
            pos = offset + header.storedSize;
          }
        }
      } finally {
        closeSync(fd);
      }
    }
    return out;
  }

  close(): void {
    if (this.writer) {
      try {
        fsyncSync(this.writer.fd);
        closeSync(this.writer.fd);
      } catch {
        // best-effort close
      }
      this.writer = undefined;
    }
    for (const fd of this.readers.values()) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    this.readers.clear();
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function textStats(buf: Buffer): { chars: number; lines: number } {
  const text = buf.toString("utf8");
  return { chars: text.length, lines: lineCountForText(buf) };
}
