/**
 * Bodies for the three transactional emails the platform sends.
 *
 * Security rules that must survive future edits:
 *  - Every value interpolated into `html` is escaped through `escapeHtml`. These
 *    messages carry display names, organisation names, role labels and links, all of
 *    which ultimately contain caller-controlled text. An unescaped interpolation turns
 *    an invitation into stored HTML injection inside the recipient's mail client.
 *  - The same values go into `text` verbatim. A plain-text part is not an HTML context,
 *    so escaping there would only corrupt links that the reader has to copy.
 *  - Single-line header values are stripped of CR/LF, otherwise a crafted display name
 *    can append headers of its own to the rendered message.
 *  - No message embeds a password, a session token or a one-time code: verification and
 *    reset links are single-use bearer links and are the only secret in the body.
 */

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/** HTML entities for the five characters that can change markup or attribute context. */
const HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for an HTML text node or a quoted attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => HTML_ENTITIES[character] ?? character);
}

/** Collapses CR/LF so a value cannot break out of a single header line. */
export function singleLine(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ').trim();
}

function expiryLabel(expiresInMinutes: number): string {
  const minutes = Math.max(1, Math.round(expiresInMinutes));
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** Renders a link twice: as the anchor target and as copyable text for plain clients. */
function htmlLink(link: string, label: string): string {
  const escaped = escapeHtml(link);
  return `<p><a href="${escaped}">${escapeHtml(label)}</a></p>\n<p>If the link is not clickable, copy this address:<br>${escaped}</p>`;
}

export interface VerificationEmailContent {
  readonly displayName: string;
  readonly link: string;
  readonly expiresInMinutes: number;
}

export interface PasswordResetEmailContent {
  readonly displayName: string;
  readonly link: string;
  readonly expiresInMinutes: number;
}

export interface InvitationEmailContent {
  readonly invitedByName: string;
  readonly organisationName: string;
  readonly roleLabel: string;
  readonly link: string;
  readonly expiresInMinutes: number;
}

export function verificationEmail(content: VerificationEmailContent): RenderedEmail {
  const name = singleLine(content.displayName);
  const lifetime = expiryLabel(content.expiresInMinutes);
  return {
    subject: 'Verify your email address',
    text: [
      `Hi ${name},`,
      '',
      'Confirm this address to finish setting up your account:',
      '',
      content.link,
      '',
      `The link expires in ${lifetime}.`,
      'If you did not create an account, you can ignore this message.',
      '',
    ].join('\n'),
    html: [
      `<p>Hi ${escapeHtml(name)},</p>`,
      '<p>Confirm this address to finish setting up your account:</p>',
      htmlLink(content.link, 'Verify your email address'),
      `<p>The link expires in ${lifetime}. If you did not create an account, you can ignore this message.</p>`,
    ].join('\n'),
  };
}

export function passwordResetEmail(content: PasswordResetEmailContent): RenderedEmail {
  const name = singleLine(content.displayName);
  const lifetime = expiryLabel(content.expiresInMinutes);
  return {
    subject: 'Reset your password',
    text: [
      `Hi ${name},`,
      '',
      'A password reset was requested for your account. Choose a new password here:',
      '',
      content.link,
      '',
      `The link expires in ${lifetime} and can be used once.`,
      'If you did not request it, no action is needed and your password stays unchanged.',
      '',
    ].join('\n'),
    html: [
      `<p>Hi ${escapeHtml(name)},</p>`,
      '<p>A password reset was requested for your account. Choose a new password here:</p>',
      htmlLink(content.link, 'Choose a new password'),
      `<p>The link expires in ${lifetime} and can be used once. If you did not request it, no action is needed and your password stays unchanged.</p>`,
    ].join('\n'),
  };
}

export function invitationEmail(content: InvitationEmailContent): RenderedEmail {
  const invitedBy = singleLine(content.invitedByName);
  const organisation = singleLine(content.organisationName);
  const role = singleLine(content.roleLabel);
  const lifetime = expiryLabel(content.expiresInMinutes);
  return {
    subject: singleLine(`You have been invited to join ${organisation}`),
    text: [
      `Hi,`,
      '',
      `${invitedBy} invited you to join ${organisation} as ${role}.`,
      '',
      'Accept the invitation here:',
      '',
      content.link,
      '',
      `The invitation expires in ${lifetime}.`,
      'If you were not expecting it, you can ignore this message.',
      '',
    ].join('\n'),
    html: [
      '<p>Hi,</p>',
      `<p>${escapeHtml(invitedBy)} invited you to join <strong>${escapeHtml(organisation)}</strong> as ${escapeHtml(role)}.</p>`,
      htmlLink(content.link, 'Accept the invitation'),
      `<p>The invitation expires in ${lifetime}. If you were not expecting it, you can ignore this message.</p>`,
    ].join('\n'),
  };
}
