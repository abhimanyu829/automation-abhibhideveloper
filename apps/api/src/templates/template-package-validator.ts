import { createHash } from 'node:crypto';
import type {
  TemplateValidationFinding,
  TemplateValidationStatus,
  TemplateWorkflowFormatStatus,
} from '@saas/contracts';
import {
  ALLOWED_PACKAGE_EXTENSIONS,
  ASSET_EXTENSIONS,
  FORBIDDEN_PACKAGE_EXTENSIONS,
  MANIFEST_FILE_NAME,
  templateManifestSchema,
  type TemplateManifest,
} from './template-manifest';
import {
  findEntry,
  readZipDirectory,
  readZipEntry,
  ZipRefusalError,
  type ZipEntry,
} from './zip-reader';

/**
 * Static validation of an uploaded template package.
 *
 * Boundaries stated plainly, because this is the kind of code that gets over-claimed:
 *
 *  - This is **not** a malware scan. It refuses shapes it can recognise — traversal, symlinks,
 *    executables, oversized or corrupt archives, obviously live credentials — and says so in the
 *    documentation. A package that passes has not been proven safe to execute; it has been proven to
 *    be structurally sound and free of the specific hazards listed here.
 *  - Nothing in the package is executed, imported, or evaluated. The workflow payload is parsed as
 *    JSON and inspected as data.
 *  - A detected secret is never echoed. Findings carry a *path* and a fixed message, never the value,
 *    because the API response and the audit log both travel further than the upload did.
 *
 * Outcomes map to the four states the brief names: `valid`, `valid_with_warnings`,
 * `compatibility_unverified` (structurally fine, but no licensed instance exists to confirm the
 * workflow format), and `invalid`.
 */

export const TEMPLATE_PACKAGE_LIMITS = {
  /** Per-entry ceiling; a workflow export is far smaller, a bundled image is not expected. */
  maxEntryBytes: 10 * 1024 * 1024,
} as const;

export interface TemplatePackageValidationInput {
  readonly buffer: Buffer;
  /** The slug of the catalogue entry the package is being attached to. */
  readonly expectedSlug: string;
  readonly limits: {
    readonly maxPackageBytes: number;
    readonly maxUncompressedBytes: number;
    readonly maxEntries: number;
  };
}

export interface TemplatePackageValidation {
  readonly status: TemplateValidationStatus;
  readonly workflowFormatStatus: TemplateWorkflowFormatStatus;
  readonly findings: readonly TemplateValidationFinding[];
  readonly manifest: TemplateManifest | null;
  readonly sha256: string;
  readonly compressedSizeBytes: number;
  /** True only when a version in this state may be published without an acknowledgement. */
  readonly publishable: boolean;
  /** Entry names the archive contains, for the operator's benefit (never customer-visible). */
  readonly entryNames: readonly string[];
}

const MAX_FINDINGS = 50;

function finding(
  code: string,
  severity: 'error' | 'warning',
  message: string,
  path: string | null = null,
): TemplateValidationFinding {
  return { code, severity, message, path };
}

function clipper(findings: TemplateValidationFinding[]): TemplateValidationFinding[] {
  const seen = new Set<string>();
  const unique: TemplateValidationFinding[] = [];
  for (const entry of findings) {
    const key = `${entry.code}|${entry.path ?? ''}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(entry);
    if (unique.length >= MAX_FINDINGS) {
      unique.push(
        finding(
          'findings_truncated',
          'warning',
          'More findings were found; only the first 50 are reported',
        ),
      );
      break;
    }
  }
  return unique;
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index <= 0 ? '' : name.slice(index).toLowerCase();
}

/**
 * Checks each entry's type and location.
 *
 * The allowlist is by extension and by directory: the manifest and one declared workflow JSON at the
 * root, documentation files, and inert assets under `assets/`. Anything else is refused, named.
 */
function inspectEntries(
  entries: readonly ZipEntry[],
  manifestHint: string | null,
  findings: TemplateValidationFinding[],
): void {
  let rootJson = 0;
  for (const entry of entries) {
    const extension = extensionOf(entry.name);
    const lower = entry.name.toLowerCase();

    if (FORBIDDEN_PACKAGE_EXTENSIONS.includes(extension)) {
      findings.push(
        finding(
          'entry_forbidden_type',
          'error',
          `a package may not contain a ${extension} file`,
          entry.name,
        ),
      );
      continue;
    }

    const atRoot = !entry.name.includes('/');
    const underAssets = lower.startsWith('assets/') && !lower.slice('assets/'.length).includes('/');

    if (atRoot) {
      if (entry.name === MANIFEST_FILE_NAME) {
        continue;
      }
      if (extension === '.json') {
        rootJson += 1;
        continue;
      }
      if (extension === '.md' || extension === '.txt') {
        continue;
      }
      if (!ALLOWED_PACKAGE_EXTENSIONS.includes(extension)) {
        findings.push(
          finding(
            'entry_unexpected_file',
            'error',
            'a package may not contain this file type',
            entry.name,
          ),
        );
      }
      continue;
    }

    if (underAssets && ASSET_EXTENSIONS.includes(extension)) {
      continue;
    }

    findings.push(
      finding(
        'entry_unexpected_path',
        'error',
        'entries may only appear at the package root or directly under assets/',
        entry.name,
      ),
    );
  }

  if (rootJson > 2) {
    findings.push(
      finding(
        'entry_unexpected_file',
        'warning',
        'the package root contains more than two JSON files; only the manifest and the workflow are expected',
      ),
    );
  }
  if (manifestHint !== null && findEntry(entries, manifestHint) === undefined) {
    findings.push(
      finding(
        'manifest_reference_missing',
        'error',
        'the declared entry is not in the package',
        manifestHint,
      ),
    );
  }
}

/** Characters of Shannon entropy per byte; a long random credential scores well above 3.5. */
function entropyOf(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^\s*$/u,
  /^\{\{[\s\S]*\}\}$/u,
  /^\$\{[\s\S]*\}$/u,
  /^<[^>]*>$/u,
  /^\[[^\]]*\]$/u,
  /^(?:your|my)[-_ ]/iu,
  /placeholder/iu,
  /change[-_ ]?me/iu,
  /example/iu,
  /^(?:x{3,}|\*{3,}|\.{3,}|#{3,})$/u,
  /^-{3,}$/u,
  /\b(?:dummy|sample|redacted|redact|todo|tbd)\b/iu,
];

/** Prefixes that only real credentials use. A match here is treated as live regardless of entropy. */
const CREDENTIAL_PREFIXES: readonly string[] = [
  'sk-',
  'sk_live_',
  'sk_test_',
  'rk_live_',
  'ghp_',
  'gho_',
  'github_pat_',
  'xoxb-',
  'xoxp-',
  'AKIA',
  'ASIA',
  'AIza',
  'ya29.',
  'eyJ',
  'glpat-',
  'shpat_',
  'sq0atp-',
  'pypi-',
  'npm_',
];

/** Property names that hold a credential when they hold anything real. */
const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|cookie|client[-_]?secret|credential|refresh[-_]?token|bearer/iu;

type SecretVerdict = 'placeholder' | 'suspect' | 'live';

function classifySecretValue(value: string): SecretVerdict {
  if (value.length === 0 || value.length < 8) {
    return 'placeholder';
  }
  for (const pattern of PLACEHOLDER_PATTERNS) {
    if (pattern.test(value)) {
      return 'placeholder';
    }
  }
  for (const prefix of CREDENTIAL_PREFIXES) {
    if (value.startsWith(prefix) && value.length >= 16) {
      return 'live';
    }
  }
  if (value.length >= 20 && entropyOf(value) >= 3.5) {
    return 'live';
  }
  if (value.length >= 12) {
    return 'suspect';
  }
  return 'placeholder';
}

/**
 * Walks the workflow payload looking for values that look like live credentials.
 *
 * Best-effort by design (brief §5): it never edits, removes, or quarantines anything, and an
 * ambiguous value produces a review warning rather than a silent rewrite. Only paths and fixed
 * messages leave this function.
 */
function scanForSecrets(
  value: unknown,
  path: string,
  findings: TemplateValidationFinding[],
  depth = 0,
): void {
  if (depth > 12 || findings.length >= MAX_FINDINGS) {
    return;
  }
  if (typeof value === 'string') {
    const sensitiveKey = SENSITIVE_KEY_PATTERN.test(path.split('.').pop() ?? '');
    const verdict = classifySecretValue(value);
    if (verdict === 'live') {
      findings.push(
        finding(
          'secret_detected',
          'error',
          sensitiveKey
            ? 'a value that looks like a live credential is present; packages must reference a connection instead'
            : 'a value that looks like a live credential is present in the workflow payload',
          path,
        ),
      );
    } else if (verdict === 'suspect' && sensitiveKey) {
      findings.push(
        finding(
          'secret_review_required',
          'warning',
          'a credential-shaped value is present and is not recognisably a placeholder; review before publishing',
          path,
        ),
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      scanForSecrets(item, `${path}[${index}]`, findings, depth + 1);
    });
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      scanForSecrets(child, path === '' ? key : `${path}.${key}`, findings, depth + 1);
    }
  }
}

/** Raw-text patterns that are a credential wherever they appear, with no key context needed. */
const RAW_SECRET_PATTERNS: readonly {
  readonly code: string;
  readonly pattern: RegExp;
  readonly message: string;
}[] = [
  {
    code: 'secret_detected',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
    message: 'the payload contains a private key block',
  },
  {
    code: 'secret_detected',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./u,
    message: 'the payload contains a JSON Web Token',
  },
];

/**
 * Validates a package buffer.
 *
 * The buffer size is checked first so an oversized upload is refused before any parsing; the SHA-256
 * is computed over the bytes that were accepted, and is what the database and the audit trail record.
 */
export function validateTemplatePackage(
  input: TemplatePackageValidationInput,
): TemplatePackageValidation {
  const { buffer, expectedSlug, limits } = input;
  const findings: TemplateValidationFinding[] = [];
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const base = {
    manifest: null as TemplateManifest | null,
    sha256,
    compressedSizeBytes: buffer.byteLength,
    entryNames: [] as readonly string[],
  };

  if (buffer.byteLength === 0) {
    return {
      ...base,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: [finding('package_empty', 'error', 'the uploaded package is empty')],
      publishable: false,
    };
  }
  if (buffer.byteLength > limits.maxPackageBytes) {
    return {
      ...base,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: [
        finding(
          'package_too_large',
          'error',
          `the package is larger than the ${limits.maxPackageBytes}-byte limit`,
        ),
      ],
      publishable: false,
    };
  }

  let entries: readonly ZipEntry[];
  try {
    entries = readZipDirectory(buffer, {
      maxEntries: limits.maxEntries,
      maxUncompressedBytes: limits.maxUncompressedBytes,
      maxEntryBytes: TEMPLATE_PACKAGE_LIMITS.maxEntryBytes,
    });
  } catch (error) {
    const refusal = error instanceof ZipRefusalError ? error : null;
    return {
      ...base,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: [
        finding(
          refusal?.code ?? 'archive_invalid',
          'error',
          refusal?.message ?? 'the package could not be read as a ZIP archive',
          refusal?.entry ?? null,
        ),
      ],
      publishable: false,
    };
  }

  const entryNames = entries.map((entry) => entry.name);
  if (entries.length === 0) {
    return {
      ...base,
      entryNames,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: [finding('archive_empty', 'error', 'the archive contains no files')],
      publishable: false,
    };
  }

  // Manifest first: everything else depends on what it declares.
  const manifestEntry = findEntry(entries, MANIFEST_FILE_NAME);
  if (manifestEntry === undefined) {
    return {
      ...base,
      entryNames,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: [
        finding('manifest_missing', 'error', 'the package has no manifest.json at its root'),
      ],
      publishable: false,
    };
  }

  let manifestRaw: string;
  try {
    manifestRaw = readZipEntry(buffer, manifestEntry).toString('utf8');
  } catch (error) {
    const refusal = error instanceof ZipRefusalError ? error : null;
    return {
      ...base,
      entryNames,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: [
        finding(
          refusal?.code ?? 'manifest_corrupt',
          'error',
          refusal?.message ?? 'manifest.json could not be read',
        ),
      ],
      publishable: false,
    };
  }

  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestRaw);
  } catch {
    return {
      ...base,
      entryNames,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: [finding('manifest_not_json', 'error', 'manifest.json is not valid JSON')],
      publishable: false,
    };
  }

  const parsed = templateManifestSchema.safeParse(manifestJson);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 10)) {
      findings.push(
        finding(
          'manifest_schema_invalid',
          'error',
          `manifest field is invalid: ${issue.message}`,
          issue.path.length === 0 ? 'manifest.json' : issue.path.join('.'),
        ),
      );
    }
    return {
      ...base,
      entryNames,
      status: 'invalid',
      workflowFormatStatus: 'unverified',
      findings: clipper(findings),
      publishable: false,
    };
  }
  const manifest = parsed.data;

  // Identity: the package must be the package it was uploaded as.
  if (manifest.templateSlug !== expectedSlug) {
    findings.push(
      finding(
        'manifest_slug_mismatch',
        'error',
        `the manifest names template "${manifest.templateSlug}", which is not this catalogue entry`,
        'manifest.json.templateSlug',
      ),
    );
  }

  inspectEntries(entries, manifest.workflowFile, findings);

  if (manifest.readmeFile !== undefined && findEntry(entries, manifest.readmeFile) === undefined) {
    findings.push(
      finding(
        'manifest_reference_missing',
        'error',
        'the declared README file is not in the package',
        manifest.readmeFile,
      ),
    );
  }

  // Workflow payload: structural checks only, recorded as unverified because no licensed instance
  // exists here to confirm the Activepieces 0.95.0 export format.
  let workflowFormatStatus: TemplateWorkflowFormatStatus = 'unverified';
  const workflowEntry = findEntry(entries, manifest.workflowFile);
  if (workflowEntry === undefined) {
    findings.push(
      finding(
        'workflow_missing',
        'error',
        'the workflow file the manifest declares is not in the package',
        manifest.workflowFile,
      ),
    );
  } else {
    let workflowText: string | null = null;
    try {
      workflowText = readZipEntry(buffer, workflowEntry).toString('utf8');
    } catch (error) {
      const refusal = error instanceof ZipRefusalError ? error : null;
      findings.push(
        finding(
          refusal?.code ?? 'workflow_corrupt',
          'error',
          refusal?.message ?? 'the workflow file could not be read',
          manifest.workflowFile,
        ),
      );
    }

    if (workflowText !== null) {
      for (const rule of RAW_SECRET_PATTERNS) {
        if (rule.pattern.test(workflowText)) {
          findings.push(finding(rule.code, 'error', rule.message, manifest.workflowFile));
        }
      }
      let workflowJson: unknown = null;
      try {
        workflowJson = JSON.parse(workflowText);
      } catch {
        findings.push(
          finding(
            'workflow_not_json',
            'error',
            'the workflow file is not valid JSON',
            manifest.workflowFile,
          ),
        );
        workflowFormatStatus = 'incompatible';
      }
      if (workflowJson !== null) {
        if (typeof workflowJson !== 'object' || Array.isArray(workflowJson)) {
          findings.push(
            finding(
              'workflow_not_object',
              'error',
              'the workflow payload must be a JSON object',
              manifest.workflowFile,
            ),
          );
          workflowFormatStatus = 'incompatible';
        } else {
          scanForSecrets(workflowJson, manifest.workflowFile, findings);
          const keys = Object.keys(workflowJson as Record<string, unknown>);
          const signals = [
            'trigger',
            'triggers',
            'actions',
            'steps',
            'flowVersion',
            'displayName',
            'version',
          ];
          if (!keys.some((key) => signals.includes(key))) {
            findings.push(
              finding(
                'workflow_shape_unrecognised',
                'warning',
                'the workflow payload has none of the fields an export is expected to carry; no licensed instance is available here to confirm the format',
                manifest.workflowFile,
              ),
            );
          } else {
            findings.push(
              finding(
                'workflow_format_unverified',
                'warning',
                'the workflow payload is structurally plausible, but its format cannot be verified against Activepieces 0.95.0 in this environment',
                manifest.workflowFile,
              ),
            );
          }
        }
      }
    }
  }

  const errors = findings.filter((entry) => entry.severity === 'error');
  const warnings = findings.filter((entry) => entry.severity === 'warning');
  const status: TemplateValidationStatus =
    errors.length > 0 ? 'invalid' : warnings.length > 0 ? 'compatibility_unverified' : 'valid';

  return {
    status,
    workflowFormatStatus,
    findings: clipper(findings),
    manifest,
    sha256,
    compressedSizeBytes: buffer.byteLength,
    publishable: errors.length === 0,
    entryNames,
  };
}
