/**
 * Timestamp rendering.
 *
 * The API reports ISO-8601 instants. Anything unparseable is reported as unavailable
 * rather than rendered as `Invalid Date`, and a missing field is never filled in.
 */

const NOT_REPORTED = 'Not reported';

/** Renders an ISO instant as `YYYY-MM-DD HH:MM UTC`, or a stated absence. */
export function formatTimestamp(value: string | null): string {
  if (value === null || value.trim() === '') {
    return NOT_REPORTED;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return NOT_REPORTED;
  }
  const iso = parsed.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Renders a nullable field the server did not report. */
export function orNotReported(value: string | null): string {
  return value === null || value === '' ? NOT_REPORTED : value;
}
