import { inflateRawSync } from 'node:zlib';

/**
 * A strict, dependency-free reader for the template package archive.
 *
 * Why this exists rather than a library
 * -------------------------------------
 * A template package is the only artefact in this system that arrives as an opaque binary from a
 * privileged user and is then stored, versioned, and (eventually) fed to a vendor engine. The
 * properties that matter are: nothing is extracted to disk, nothing is decompressed beyond a
 * declared budget, symlinks and traversal are refused rather than sanitised, and a malformed archive
 * produces a typed finding instead of an exception from a parser written for a different threat
 * model. A small reader that does exactly those four things is easier to audit than a general
 * archive library, and it removes a dependency from the upload path.
 *
 * What it deliberately does not do
 * --------------------------------
 *  - It does not extract to the filesystem. Entries are read into memory one at a time, bounded by
 *    their declared size, and only the handful the validator needs are ever decompressed.
 *  - It does not support ZIP64, multi-disk archives, encryption, or compression methods other than
 *    stored (0) and deflate (8). Each of those is refused with a named reason.
 *  - It does not "sanitise" a hostile path into a safe one. A name that escapes the package is an
 *    error, because a silently renamed file is a silently changed package.
 */

/** Stable reasons a package archive can be refused. Used as machine-readable finding codes. */
export type ZipRefusalCode =
  | 'archive_empty'
  | 'archive_truncated'
  | 'archive_not_zip'
  | 'archive_multi_disk'
  | 'archive_zip64_unsupported'
  | 'archive_too_many_entries'
  | 'archive_entry_limit_exceeded'
  | 'archive_uncompressed_limit_exceeded'
  | 'archive_entry_too_large'
  | 'archive_entry_count_mismatch'
  | 'entry_name_invalid'
  | 'entry_name_absolute'
  | 'entry_name_traversal'
  | 'entry_name_duplicate'
  | 'entry_symlink'
  | 'entry_special_file'
  | 'entry_encrypted'
  | 'entry_compression_unsupported'
  | 'entry_corrupt'
  | 'entry_checksum_mismatch';

export class ZipRefusalError extends Error {
  readonly code: ZipRefusalCode;
  /** The offending entry name, when the refusal is about one. Never includes entry content. */
  readonly entry: string | null;

  constructor(code: ZipRefusalCode, message: string, entry: string | null = null) {
    super(message);
    this.name = 'ZipRefusalError';
    this.code = code;
    this.entry = entry;
  }
}

/** One central-directory entry, as read and already validated. */
export interface ZipEntry {
  /** Normalised name exactly as stored, e.g. `manifest.json` or `assets/logo.png`. */
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly crc32: number;
  /** Offset of the local file header, used when reading the entry back. */
  readonly localHeaderOffset: number;
}

export interface ZipLimits {
  readonly maxEntries: number;
  readonly maxUncompressedBytes: number;
  readonly maxEntryBytes: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const UNIX_MODE_SHIFT = 16;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
/** A single segment: no separators, no control characters, no Windows device names. */
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;
// Built from code points rather than written as a literal range: a regex containing raw control
// characters is unreadable in a diff and trips lint rules that exist for good reasons.
const CONTROL_CHARACTER_PATTERN = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  'u',
);

/** True when every code unit is 7-bit, i.e. the name really is ASCII. */
function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/** CRC-32 (IEEE 802.3), table-driven. Small enough to keep, and it catches a corrupted entry. */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function requireNonNegativeInteger(value: number, field: string, code: ZipRefusalCode): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new ZipRefusalError(code, `archive declares an invalid ${field}`);
  }
  return value;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const earliest = Math.max(0, buffer.length - EOCD_MIN_BYTES - MAX_COMMENT_BYTES);
  for (let offset = buffer.length - EOCD_MIN_BYTES; offset >= earliest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      // The comment must end exactly at the buffer end, otherwise this is a signature that merely
      // occurs inside entry data.
      if (offset + EOCD_MIN_BYTES + commentLength === buffer.length) {
        return offset;
      }
    }
  }
  throw new ZipRefusalError('archive_not_zip', 'the upload is not a valid ZIP archive');
}

/**
 * Whether a path segment set is safe to represent inside a package.
 *
 * Rejection, not sanitisation: a name is either a plain relative path of ordinary segments or the
 * package is refused.
 */
function assertSafeName(name: string, flags: number): string {
  if (name.length === 0 || name.length > 512) {
    throw new ZipRefusalError(
      'entry_name_invalid',
      'archive contains an entry with an invalid name',
    );
  }
  if (CONTROL_CHARACTER_PATTERN.test(name)) {
    throw new ZipRefusalError(
      'entry_name_invalid',
      'archive contains an entry name with control characters',
    );
  }
  if (name.includes('\\')) {
    throw new ZipRefusalError(
      'entry_name_invalid',
      'archive contains a backslash in an entry name; packages use forward slashes only',
      name,
    );
  }
  if (name.startsWith('/') || /^[A-Za-z]:/u.test(name)) {
    throw new ZipRefusalError(
      'entry_name_absolute',
      'archive contains an absolute entry path',
      name,
    );
  }
  const segments = name.split('/');
  for (const segment of segments) {
    if (segment === '' && name.endsWith('/')) {
      // A trailing empty segment is the directory marker, handled by the caller.
      continue;
    }
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ZipRefusalError(
        'entry_name_traversal',
        'archive contains a traversal sequence',
        name,
      );
    }
    if (!SEGMENT_PATTERN.test(segment)) {
      throw new ZipRefusalError(
        'entry_name_invalid',
        'archive contains an entry name with unsupported characters',
        name,
      );
    }
  }
  // The UTF-8 flag is advisory in some writers; a decoded name is what we act on, so a declared
  // ASCII name that is not ASCII is a sign of a hand-built archive and is refused.
  if ((flags & FLAG_UTF8) === 0 && !isAscii(name)) {
    throw new ZipRefusalError(
      'entry_name_invalid',
      'archive contains an undecodable entry name',
      name,
    );
  }
  return name;
}

/**
 * Reads the archive's central directory and returns its entries, refusing anything outside the
 * limits. No entry content is decompressed here.
 */
export function readZipDirectory(buffer: Buffer, limits: ZipLimits): readonly ZipEntry[] {
  if (buffer.length === 0) {
    throw new ZipRefusalError('archive_empty', 'the uploaded file is empty');
  }
  if (buffer.length < EOCD_MIN_BYTES) {
    throw new ZipRefusalError('archive_truncated', 'the upload is too small to be a ZIP archive');
  }

  const eocd = findEndOfCentralDirectory(buffer);
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = requireNonNegativeInteger(
    buffer.readUInt32LE(eocd + 12),
    'directory size',
    'archive_truncated',
  );
  const centralOffset = requireNonNegativeInteger(
    buffer.readUInt32LE(eocd + 16),
    'directory offset',
    'archive_truncated',
  );

  if (diskNumber !== 0 || centralDisk !== 0) {
    throw new ZipRefusalError('archive_multi_disk', 'multi-disk archives are not supported');
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new ZipRefusalError(
      'archive_zip64_unsupported',
      'ZIP64 archives are not supported; a template package is far below the classic limits',
    );
  }
  if (entriesOnDisk !== totalEntries) {
    throw new ZipRefusalError(
      'archive_entry_count_mismatch',
      'the archive declares inconsistent entry counts',
    );
  }
  if (totalEntries > limits.maxEntries) {
    throw new ZipRefusalError(
      'archive_too_many_entries',
      `the archive declares ${totalEntries} entries; the limit is ${limits.maxEntries}`,
    );
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new ZipRefusalError(
      'archive_truncated',
      'the archive central directory is outside the file',
    );
  }

  const entries: ZipEntry[] = [];
  const seenNames = new Set<string>();
  let totalUncompressed = 0;
  let cursor = centralOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buffer.length) {
      throw new ZipRefusalError(
        'archive_truncated',
        'the archive central directory ended unexpectedly',
      );
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipRefusalError('archive_not_zip', 'the archive central directory is malformed');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLength > buffer.length) {
      throw new ZipRefusalError(
        'archive_truncated',
        'the archive central directory ended mid-entry',
      );
    }
    const name = assertSafeName(
      buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength),
      flags,
    );

    if ((flags & FLAG_ENCRYPTED) !== 0) {
      throw new ZipRefusalError('entry_encrypted', 'encrypted entries are not supported', name);
    }
    if (method !== METHOD_STORED && method !== METHOD_DEFLATE) {
      throw new ZipRefusalError(
        'entry_compression_unsupported',
        'the archive uses a compression method templates may not use',
        name,
      );
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new ZipRefusalError(
        'archive_zip64_unsupported',
        'ZIP64 entries are not supported',
        name,
      );
    }

    const unixMode = (externalAttributes >>> UNIX_MODE_SHIFT) & 0xffff;
    const fileType = unixMode & S_IFMT;
    if (fileType === S_IFLNK) {
      throw new ZipRefusalError('entry_symlink', 'the archive contains a symbolic link', name);
    }
    if (fileType !== 0 && fileType !== S_IFREG && fileType !== S_IFDIR) {
      throw new ZipRefusalError('entry_special_file', 'the archive contains a special file', name);
    }

    // Directory markers carry no content and are not entries themselves.
    if (name.endsWith('/')) {
      cursor += 46 + nameLength + extraLength + commentLength;
      continue;
    }

    if (seenNames.has(name.toLowerCase())) {
      throw new ZipRefusalError(
        'entry_name_duplicate',
        'the archive contains two entries with the same name',
        name,
      );
    }
    seenNames.add(name.toLowerCase());

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > limits.maxUncompressedBytes) {
      throw new ZipRefusalError(
        'archive_uncompressed_limit_exceeded',
        `the archive would expand to more than ${limits.maxUncompressedBytes} bytes`,
      );
    }
    if (uncompressedSize > limits.maxEntryBytes) {
      throw new ZipRefusalError(
        'archive_entry_too_large',
        'the archive contains an entry larger than the per-entry limit',
        name,
      );
    }
    if (localHeaderOffset + 30 > buffer.length) {
      throw new ZipRefusalError('archive_truncated', 'an entry points outside the file', name);
    }

    entries.push({
      name,
      compressionMethod: method,
      compressedSize,
      uncompressedSize,
      crc32: crc,
      localHeaderOffset,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  if (cursor > centralOffset + centralSize) {
    throw new ZipRefusalError(
      'archive_entry_count_mismatch',
      'the archive central directory overran its declared size',
    );
  }
  return entries;
}

/**
 * Reads one entry's bytes.
 *
 * The declared uncompressed size is passed to the inflater as a hard output cap, so a compressed
 * entry that lies about its size fails inside zlib rather than exhausting memory. The declared CRC is
 * checked, so a package that was corrupted in transit is refused instead of stored.
 */
export function readZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  const header = entry.localHeaderOffset;
  if (buffer.readUInt32LE(header) !== LOCAL_SIGNATURE) {
    throw new ZipRefusalError('entry_corrupt', 'an entry local header is malformed', entry.name);
  }
  const nameLength = buffer.readUInt16LE(header + 26);
  const extraLength = buffer.readUInt16LE(header + 28);
  const dataStart = header + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new ZipRefusalError(
      'entry_corrupt',
      'an entry body extends past the end of the file',
      entry.name,
    );
  }
  const raw = buffer.subarray(dataStart, dataEnd);

  let content: Buffer;
  if (entry.compressionMethod === METHOD_STORED) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new ZipRefusalError(
        'entry_corrupt',
        'a stored entry declares two different sizes',
        entry.name,
      );
    }
    content = Buffer.from(raw);
  } else {
    try {
      content = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } catch {
      throw new ZipRefusalError('entry_corrupt', 'an entry could not be decompressed', entry.name);
    }
  }

  if (content.byteLength !== entry.uncompressedSize) {
    throw new ZipRefusalError(
      'entry_corrupt',
      'an entry decompressed to an unexpected size',
      entry.name,
    );
  }
  if (crc32(content) !== entry.crc32) {
    throw new ZipRefusalError(
      'entry_checksum_mismatch',
      'an entry failed its CRC check',
      entry.name,
    );
  }
  return content;
}

/** Finds an entry by exact name. */
export function findEntry(entries: readonly ZipEntry[], name: string): ZipEntry | undefined {
  return entries.find((entry) => entry.name === name);
}
