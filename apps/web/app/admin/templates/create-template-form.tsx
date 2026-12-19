'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton } from '@/components/form-parts';
import { getBrowserTemplateClient } from '@/lib/browser-templates';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { TemplateClient } from '@/lib/templates';

/**
 * Creates a draft template.
 *
 * Only the catalogue metadata is collected. The package itself is uploaded afterwards, to the created
 * draft's own version route, because a template without a validated package is a legitimate draft
 * state and modelling them as one form would hide which half failed.
 */
export function CreateTemplateForm({
  client,
  navigate = hardNavigate,
}: {
  readonly client?: TemplateClient;
  readonly navigate?: Navigator;
}) {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('sales');
  const [tags, setTags] = useState('');
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  const slugError =
    submitted && !/^[a-z0-9][a-z0-9-]{2,63}$/u.test(slug)
      ? 'Use 3–64 lowercase letters, digits, or hyphens.'
      : null;
  const nameError = submitted && name.trim() === '' ? 'A name is required.' : null;
  const summaryError = submitted && summary.trim() === '' ? 'A summary is required.' : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    setFailure(null);
    if (slugError !== null || nameError !== null || summaryError !== null) {
      return;
    }
    setPending(true);
    const result = await (client ?? getBrowserTemplateClient()).createTemplate({
      slug: slug.trim(),
      name: name.trim(),
      summary: summary.trim(),
      description: description.trim(),
      category: category as 'sales',
      pricing: { type: 'free' },
      tags: tags
        .split(',')
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag !== ''),
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigate(`/admin/templates/${result.data.id}`);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <Field
        id="template-slug"
        name="slug"
        label="Slug"
        value={slug}
        onChange={setSlug}
        hint="Permanent identifier used in the package manifest and in the marketplace URL."
        required
        error={slugError ?? fieldErrorOf(failure, 'slug')}
      />
      <Field
        id="template-name"
        name="name"
        label="Name"
        value={name}
        onChange={setName}
        required
        error={nameError ?? fieldErrorOf(failure, 'name')}
      />
      <Field
        id="template-summary"
        name="summary"
        label="Summary"
        value={summary}
        onChange={setSummary}
        hint="One sentence, shown in the marketplace list."
        required
        error={summaryError ?? fieldErrorOf(failure, 'summary')}
      />
      <Field
        id="template-description"
        name="description"
        label="Description"
        value={description}
        onChange={setDescription}
        hint="Shown on the detail page. Plain text."
      />
      <label className="flex flex-col gap-1 text-sm" htmlFor="template-category">
        <span className="font-medium">Category</span>
        <select
          className="rounded-md border border-[var(--color-border-subtle)] px-3 py-2"
          id="template-category"
          value={category}
          onChange={(event) => setCategory(event.target.value)}
        >
          {['sales', 'marketing', 'operations', 'support', 'finance', 'engineering'].map(
            (value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ),
          )}
        </select>
      </label>
      <Field
        id="template-tags"
        name="tags"
        label="Tags"
        value={tags}
        onChange={setTags}
        hint="Comma separated. Used by marketplace search."
      />
      <div>
        <SubmitButton pending={pending} pendingLabel="Creatingâ€¦">
          Create draft
        </SubmitButton>
      </div>
      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
