import { crc32 } from '../../src/templates/zip-reader';

/**
 * Builds template packages for tests.
 *
 * A tiny, writer-only ZIP implementation: stored (uncompressed) entries, no ZIP64, one disk. That is
 * enough to exercise the validator and the upload route, and it keeps the tests independent of the
 * `zip`/`archiver` toolchains — a test that proves "our reader rejects traversal" must not depend on
 * a library that would refuse to *write* the traversal in the first place.
 *
 * The reader is deliberately strict, so this writer has to be exactly correct rather than merely
 * close: sizes and offsets are patched in as the archive is assembled.
 */

export interface PackageEntry {
  /** The name as it will appear in the central directory — not sanitised, on purpose. */
  readonly name: string;
  readonly content: string | Buffer;
  /** Defaults to a regular file; `0o120777` makes a symlink entry. */
  readonly unixMode?: number;
}

const CRC_TABLE_READY = true;

export function buildZip(entries: readonly PackageEntry[]): Buffer {
  // A fixed timestamp keeps two builds of the same package byte-identical, which matters because the
  // tests assert a stable checksum.
  const dosTime = 0x0000;
  const dosDate = 0x0021; // 1980-01-01

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const body = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8');
    const checksum = CRC_TABLE_READY ? crc32(body) : 0;
    const unixMode = entry.unixMode ?? 0o100644;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: unix, 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    // Unix mode lives in the high 16 bits of the external attributes field, which is how the reader
    // (and every unzip implementation) decides whether an entry is a symlink.
    central.writeUInt32LE(((unixMode << 16) >>> 0) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + body.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
}

/** A manifest that passes every check, parameterised so a test can break exactly one thing. */
export function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    packageSchemaVersion: 1,
    templateSlug: 'lead-router',
    version: '1.0.0',
    name: 'Lead router',
    summary: 'Routes inbound leads to the right owner based on region and score.',
    category: 'sales',
    tags: ['crm', 'lead-routing'],
    activepieces: {
      minVersion: '0.95.0',
      requiredPieces: ['@activepieces/piece-webhook', '@activepieces/piece-slack'],
    },
    setupInstructions: ['Connect your CRM account.', 'Choose a destination channel.'],
    workflowFile: 'workflow.json',
    ...overrides,
  };
}

/** A workflow payload shaped like an Activepieces flow export, as far as this build can know it. */
export function workflow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    displayName: 'Lead router',
    trigger: { name: 'trigger', type: 'WEBHOOK', settings: {} },
    actions: [
      {
        name: 'route',
        type: 'PIECE',
        settings: {
          pieceName: '@activepieces/piece-slack',
          pieceVersion: '~0.3.0',
          actionName: 'send_channel_message',
          input: { channel: '{{setup.channel}}', text: 'New lead' },
        },
      },
    ],
    ...overrides,
  };
}

export interface PackageOptions {
  readonly manifestOverrides?: Record<string, unknown>;
  readonly workflowOverrides?: Record<string, unknown>;
  readonly extraEntries?: readonly PackageEntry[];
  /** Replaces the workflow file's content entirely (for a broken-JSON case). */
  readonly workflowContent?: string;
  readonly omitManifest?: boolean;
  readonly omitWorkflow?: boolean;
}

/** A complete, valid package: manifest plus workflow, nothing else. */
export function templatePackage(options: PackageOptions = {}): Buffer {
  const entries: PackageEntry[] = [];
  if (options.omitManifest !== true) {
    entries.push({
      name: 'manifest.json',
      content: JSON.stringify(manifest(options.manifestOverrides)),
    });
  }
  if (options.omitWorkflow !== true) {
    entries.push({
      name: 'workflow.json',
      content: options.workflowContent ?? JSON.stringify(workflow(options.workflowOverrides)),
    });
  }
  entries.push(...(options.extraEntries ?? []));
  return buildZip(entries);
}
