import { describe, expect, it } from 'vitest';
import { validateTemplatePackage } from '../../src/templates/template-package-validator';
import { buildZip, manifest, templatePackage, workflow } from '../helpers/template-package';

/**
 * The package validator, exercised directly.
 *
 * These are unit tests: no database, no storage, no HTTP. The point is that a refusal is *specific* —
 * a test asserting only "invalid" would pass for the wrong reason — and that a detected credential
 * never leaves the function.
 */

const LIMITS = {
  maxPackageBytes: 5 * 1024 * 1024,
  maxUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 200,
};

const SLUG = 'lead-router';

function validate(buffer: Buffer, slug: string = SLUG) {
  return validateTemplatePackage({ buffer, expectedSlug: slug, limits: LIMITS });
}

function codes(findings: readonly { code: string }[]): string[] {
  return findings.map((entry) => entry.code);
}

describe('TEMPLATE-PACKAGE', () => {
  it('TPL-06 refuses bytes that are not a ZIP archive, naming the reason', () => {
    const result = validate(Buffer.from('this is not a zip file at all', 'utf8'));

    expect(result.status).toBe('invalid');
    expect(result.publishable).toBe(false);
    expect(codes(result.findings)).toContain('archive_not_zip');
    // Nothing about the bytes is echoed back.
    expect(JSON.stringify(result.findings)).not.toContain('this is not a zip');
  });

  it('TPL-06 refuses an empty package before parsing anything', () => {
    const result = validate(Buffer.alloc(0));

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('package_empty');
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('TPL-08 refuses a package whose entry name escapes the archive root', () => {
    const zip = buildZip([
      { name: 'manifest.json', content: JSON.stringify(manifest()) },
      { name: 'workflow.json', content: JSON.stringify(workflow()) },
      { name: '../../etc/passwd', content: 'root:x:0:0' },
    ]);

    const result = validate(zip);

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('entry_name_traversal');
    // The refusal names the offending entry so an administrator can fix the package, but never its
    // *content*: the bytes of a rejected file are not echoed anywhere.
    expect(JSON.stringify(result.findings)).not.toContain('root:x:0:0');
  });

  it('TPL-08 refuses a symlink entry rather than following it', () => {
    const zip = buildZip([
      { name: 'manifest.json', content: JSON.stringify(manifest()) },
      { name: 'workflow.json', content: JSON.stringify(workflow()) },
      { name: 'assets/link.json', content: '/etc/shadow', unixMode: 0o120777 },
    ]);

    const result = validate(zip);

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('entry_symlink');
  });

  it('TPL-06 refuses an executable entry, naming the type', () => {
    const zip = templatePackage({ extraEntries: [{ name: 'setup.exe', content: 'MZ' }] });

    const result = validate(zip);

    expect(result.status).toBe('invalid');
    const finding = result.findings.find((entry) => entry.code === 'entry_forbidden_type');
    expect(finding?.path).toBe('setup.exe');
    expect(finding?.message).toContain('.exe');
  });

  it('TPL-06 refuses a script entry even though the manifest is otherwise perfect', () => {
    const zip = templatePackage({
      extraEntries: [{ name: 'assets/helper.js', content: 'process.exit(0)' }],
    });

    const result = validate(zip);

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('entry_forbidden_type');
  });

  it('TPL-05 refuses a package that exceeds the entry ceiling', () => {
    const entries = [
      { name: 'manifest.json', content: JSON.stringify(manifest()) },
      { name: 'workflow.json', content: JSON.stringify(workflow()) },
    ];
    for (let index = 0; index < 210; index += 1) {
      entries.push({ name: `assets/note-${index}.txt`, content: 'x' });
    }

    const result = validate(buildZip(entries));

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('archive_too_many_entries');
  });

  it('TPL-05 refuses a package whose declared size exceeds the limit', () => {
    const tooBig = Buffer.alloc(LIMITS.maxPackageBytes + 1, 0x50);

    const result = validate(tooBig);

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('package_too_large');
  });

  it('TPL-09 refuses a package containing what looks like a live credential, never echoing it', () => {
    const liveKey = 'sk-live-9f3AdQ7pR2mLx8Vz4NbT6YwS1cJgH5Ek';
    const result = validate(
      templatePackage({
        workflowOverrides: {
          actions: [
            {
              name: 'notify',
              type: 'PIECE',
              settings: { apiKey: liveKey, channel: '#sales' },
            },
          ],
        },
      }),
    );

    expect(result.status).toBe('invalid');
    expect(result.publishable).toBe(false);
    expect(codes(result.findings)).toContain('secret_detected');
    // The value must not appear anywhere in the returned structure — including in a message.
    expect(JSON.stringify(result)).not.toContain(liveKey);
    expect(JSON.stringify(result)).not.toContain('9f3AdQ7p');
  });

  it('TPL-09 refuses a private key block wherever it appears in the payload', () => {
    const result = validate(
      templatePackage({
        workflowContent: JSON.stringify({
          displayName: 'Lead router',
          trigger: { name: 'trigger', type: 'WEBHOOK' },
          actions: [
            {
              name: 'sign',
              type: 'CODE',
              settings: { code: 'const key = "-----BEGIN RSA PRIVATE KEY-----"' },
            },
          ],
        }),
      }),
    );

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('secret_detected');
    expect(JSON.stringify(result)).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('TPL-09 treats a documented placeholder as a placeholder, not as a secret', () => {
    const result = validate(
      templatePackage({
        workflowOverrides: {
          actions: [
            {
              name: 'notify',
              type: 'PIECE',
              settings: { token: '{{connections.slack.token}}', channel: 'example-channel' },
            },
          ],
        },
      }),
    );

    // The placeholder must not block publication.
    expect(result.status).not.toBe('invalid');
    expect(result.publishable).toBe(true);
    expect(codes(result.findings)).not.toContain('secret_detected');
  });

  it('TPL-09 flags an ambiguous credential-shaped value for review rather than refusing it', () => {
    const result = validate(
      templatePackage({
        workflowOverrides: {
          actions: [{ name: 'notify', type: 'PIECE', settings: { apiToken: 'abc123def456ghi' } }],
        },
      }),
    );

    const review = result.findings.find((entry) => entry.code === 'secret_review_required');
    expect(review?.severity).toBe('warning');
    expect(result.status).toBe('compatibility_unverified');
    expect(result.publishable).toBe(true);
  });

  it('TPL-04 accepts a well-formed package and records the workflow format as unverified', () => {
    const bytes = templatePackage();
    const result = validate(bytes);

    expect(result.findings.filter((entry) => entry.severity === 'error')).toEqual([]);
    expect(result.status).toBe('compatibility_unverified');
    expect(result.publishable).toBe(true);
    // The format is unverified because no licensed instance exists here to confirm it — the honest
    // state, not a guess.
    expect(result.workflowFormatStatus).toBe('unverified');
    expect(codes(result.findings)).toContain('workflow_format_unverified');
    expect(result.manifest?.templateSlug).toBe(SLUG);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.entryNames).toEqual(['manifest.json', 'workflow.json']);
  });

  it('TPL-04 computes a stable checksum for identical bytes and a different one for different bytes', () => {
    const first = validate(templatePackage());
    const second = validate(templatePackage());
    const changed = validate(templatePackage({ manifestOverrides: { version: '1.0.1' } }));

    expect(first.sha256).toBe(second.sha256);
    expect(changed.sha256).not.toBe(first.sha256);
  });

  it('TPL-07 refuses a package whose manifest names a different template', () => {
    const result = validate(
      templatePackage({ manifestOverrides: { templateSlug: 'someone-elses-template' } }),
    );

    const mismatch = result.findings.find((entry) => entry.code === 'manifest_slug_mismatch');
    expect(mismatch?.severity).toBe('error');
    expect(result.status).toBe('invalid');
    expect(result.publishable).toBe(false);
  });

  it('TPL-06 refuses a package with no manifest at all', () => {
    const result = validate(templatePackage({ omitManifest: true }));

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('manifest_missing');
  });

  it('TPL-07 refuses a manifest with an unknown field instead of ignoring it', () => {
    const result = validate(templatePackage({ manifestOverrides: { unknownField: 'surprise' } }));

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('manifest_schema_invalid');
  });

  it('TPL-06 refuses a workflow payload that is not a JSON object', () => {
    const result = validate(templatePackage({ workflowContent: '[1, 2, 3]' }));

    expect(result.status).toBe('invalid');
    expect(codes(result.findings)).toContain('workflow_not_object');
    expect(result.workflowFormatStatus).toBe('incompatible');
  });
});
