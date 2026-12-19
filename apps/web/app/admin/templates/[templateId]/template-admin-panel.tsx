'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { getBrowserTemplateClient } from '@/lib/browser-templates';
import { hardReload, type Reloader } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { AdminTemplateDetail } from '@saas/contracts';
import type { TemplateClient } from '@/lib/templates';

/**
 * Everything an administrator does to one template, in one client component.
 *
 * The UI deliberately offers no "replace package" action: a version's artifact is immutable, so
 * changing the package means uploading a new version, and the empty upload form below is the only way
 * to do it. Actions that the current status does not permit are not rendered at all rather than
 * rendered disabled, so the page never implies a transition the API would refuse.
 */
export function TemplateAdminPanel({
  template,
  client,
  reload = hardReload,
}: {
  readonly template: AdminTemplateDetail;
  readonly client?: TemplateClient;
  readonly reload?: Reloader;
}) {
  const api = client ?? getBrowserTemplateClient();
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const [name, setName] = useState(template.name);
  const [summary, setSummary] = useState(template.summary);
  const [description, setDescription] = useState(template.description);

  async function run(action: () => Promise<{ ok: boolean }>, success: string): Promise<void> {
    setPending(true);
    setFailure(null);
    setNotice(null);
    const result = await action();
    setPending(false);
    if (!result.ok) {
      setFailure(
        toUiFailure((result as { ok: false; error: Parameters<typeof toUiFailure>[0] }).error),
      );
      return;
    }
    setNotice(success);
    reload();
  }

  async function saveMetadata(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await run(
      () =>
        api.updateTemplate(template.id, {
          name: name.trim(),
          summary: summary.trim(),
          description: description.trim(),
        }),
      'Draft metadata saved.',
    );
  }

  const editable = template.status === 'draft' || template.status === 'in_review';
  const latest = template.versions[0] ?? null;
  const publishable = template.versions.find((version) => version.validationStatus === 'valid');
  const publishedVersion = template.publishedVersion;

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3 rounded-lg border border-[var(--color-border-subtle)] p-4">
        <h2 className="m-0 text-sm font-semibold">Metadata</h2>
        {editable ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => void saveMetadata(event)}
            noValidate
          >
            <Field
              id="edit-name"
              name="name"
              label="Name"
              value={name}
              onChange={setName}
              required
            />
            <Field
              id="edit-summary"
              name="summary"
              label="Summary"
              value={summary}
              onChange={setSummary}
              required
            />
            <Field
              id="edit-description"
              name="description"
              label="Description"
              value={description}
              onChange={setDescription}
            />
            <div>
              <SubmitButton pending={pending} pendingLabel="Savingâ€¦">
                Save metadata
              </SubmitButton>
            </div>
            {fieldErrorOf(failure, 'name') === null ? null : (
              <FailureView failure={failure as UiFailure} />
            )}
          </form>
        ) : (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            Metadata is editable in draft and in review only. This template is {template.status}, so
            a change here would alter a published listing; unpublish it first if the change is
            intended.
          </p>
        )}
      </section>

      <section className="flex flex-col gap-3 rounded-lg border border-[var(--color-border-subtle)] p-4">
        <h2 className="m-0 text-sm font-semibold">Upload a new version</h2>
        <UploadVersionForm
          templateId={template.id}
          disabled={template.status === 'archived'}
          onUploaded={reload}
        />
        {latest === null ? null : (
          <p className="m-0 text-xs text-[var(--color-ink-muted)]">
            Latest version: <span className="font-mono">{latest.version}</span> (
            {latest.validationStatus.replaceAll('_', ' ')})
          </p>
        )}
      </section>

      <section className="flex flex-col gap-3 rounded-lg border border-[var(--color-border-subtle)] p-4">
        <h2 className="m-0 text-sm font-semibold">Lifecycle</h2>
        <div className="flex flex-wrap gap-2">
          {template.status === 'draft' ? (
            <button
              className="rounded-md border border-[var(--color-border-subtle)] px-3 py-1.5 text-sm"
              type="button"
              disabled={pending}
              onClick={() =>
                void run(() => api.submitForReview(template.id), 'Submitted for review.')
              }
            >
              Submit for review
            </button>
          ) : null}
          {template.status !== 'published' &&
          template.status !== 'archived' &&
          publishable !== undefined ? (
            <button
              className="rounded-md bg-[var(--color-accent)] px-3 py-1.5 text-sm text-white"
              type="button"
              disabled={pending}
              onClick={() => void run(() => api.publish(template.id, publishable.id), 'Published.')}
            >
              Publish {publishable.version}
            </button>
          ) : null}
          {template.status === 'published' ? (
            <button
              className="rounded-md border border-[var(--color-border-subtle)] px-3 py-1.5 text-sm"
              type="button"
              disabled={pending}
              onClick={() =>
                void run(() => api.unpublish(template.id), 'Removed from the marketplace.')
              }
            >
              Unpublish (currently {publishedVersion ?? 'unknown'})
            </button>
          ) : null}
          {template.status !== 'archived' ? (
            <button
              className="rounded-md border border-[var(--color-critical)] px-3 py-1.5 text-sm text-[var(--color-critical)]"
              type="button"
              disabled={pending}
              onClick={() => void run(() => api.archive(template.id), 'Archived.')}
            >
              Archive
            </button>
          ) : null}
        </div>
        {publishable === undefined &&
        template.status !== 'published' &&
        template.status !== 'archived' ? (
          <p className="m-0 text-xs text-[var(--color-ink-muted)]">
            No version passes validation yet, so there is nothing to publish.
          </p>
        ) : null}
        {notice === null ? null : <SuccessNotice>{notice}</SuccessNotice>}
        {failure === null ? null : <FailureView failure={failure} />}
      </section>
    </div>
  );
}

/** Reads a ZIP from the file input and posts the bytes. No drag-and-drop, no chunking. */
function UploadVersionForm({
  templateId,
  disabled,
  onUploaded,
}: {
  readonly templateId: string;
  readonly disabled: boolean;
  readonly onUploaded: Reloader;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [findings, setFindings] = useState<
    readonly { code: string; severity: string; message: string }[]
  >([]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (file === null) {
      return;
    }
    setPending(true);
    setFailure(null);
    setFindings([]);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await getBrowserTemplateClient().uploadVersion(templateId, {
      bytes,
      fileName: file.name,
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      // The API returns the validator's findings inside `details`; show them when they are present.
      const details = result.error.details as
        { findings?: readonly { code: string; severity: string; message: string }[] } | undefined;
      setFindings(details?.findings ?? []);
      return;
    }
    setFindings(result.data.findings);
    onUploaded();
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <label className="flex flex-col gap-1 text-sm" htmlFor="package-file">
        <span className="font-medium">Package (.zip)</span>
        <input
          accept=".zip,application/zip"
          className="rounded-md border border-[var(--color-border-subtle)] px-3 py-2"
          disabled={disabled || pending}
          id="package-file"
          type="file"
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
        <span className="text-xs text-[var(--color-ink-muted)]">
          ZIP only, 5 MB maximum, up to 200 entries and 25 MB uncompressed. Validation is static:
          the workflow is parsed, never executed.
        </span>
      </label>
      <div>
        <SubmitButton pending={pending} pendingLabel="Validatingâ€¦">
          Upload and validate
        </SubmitButton>
      </div>
      {disabled ? (
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">
          This template is archived; uploads are refused by the API.
        </p>
      ) : null}
      {failure === null ? null : <FailureView failure={failure} />}
      {findings.length === 0 ? null : (
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-xs">
          {findings.map((finding, index) => (
            <li key={`${finding.code}-${String(index)}`}>
              <span className="font-semibold">{finding.severity}</span> {finding.message}{' '}
              <span className="font-mono">({finding.code})</span>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
