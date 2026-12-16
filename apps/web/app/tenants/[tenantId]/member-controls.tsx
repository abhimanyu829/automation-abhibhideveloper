'use client';

import { useState } from 'react';
import type { AssignableTenantRole, TenantMember } from '@saas/contracts';
import { FailureView } from '@/components/state-view';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardReload, type Reloader } from '@/lib/navigation';
import { toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { ASSIGNABLE_TENANT_ROLES, roleLabel } from '@/lib/tenancy';

export interface MemberControlsProps {
  readonly tenantId: string;
  readonly member: TenantMember;
  readonly client?: SessionClient;
  readonly reload?: Reloader;
}

/**
 * Narrows a `<select>` value to `ASSIGNABLE_TENANT_ROLES`.
 *
 * The option list is the contract's own tuple, so a value that passes this guard is one the API
 * will accept; anything else is dropped rather than forwarded on a guess.
 */
function isAssignableRole(value: string): value is AssignableTenantRole {
  return ASSIGNABLE_TENANT_ROLES.some((assignable) => assignable === value);
}

/**
 * Role change and removal for one member.
 *
 * The owner row is deliberately read-only here. `tenant_owner` is not in
 * `ASSIGNABLE_TENANT_ROLES` because making somebody an owner is ownership transfer, which is
 * its own stepped-up operation; offering the control would promise something the API rejects.
 * Removal is likewise not offered for the owner, whose membership cannot be ended in place.
 */
export function MemberControls({
  tenantId,
  member,
  client,
  reload = hardReload,
}: MemberControlsProps) {
  /**
   * The assignable role the control is showing. Typed as the contract's union rather than
   * `string`, so the value handed to `updateTenantMemberRole` needs no re-narrowing. An owner
   * never reaches this state: the read-only branch below returns before the control renders.
   */
  const [role, setRole] = useState<AssignableTenantRole>(
    member.role === 'tenant_admin' ? 'tenant_admin' : 'tenant_member',
  );
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (member.role === 'tenant_owner') {
    return (
      <p className="m-0 text-xs text-[var(--color-ink-muted)]">
        The owner&apos;s role cannot be changed and their membership cannot be removed from this
        page; ownership transfer is a separate, audited operation that this release does not expose.
      </p>
    );
  }

  async function saveRole(): Promise<void> {
    if (role === member.role) {
      setNotice('That is already this member’s role.');
      return;
    }
    setPending(true);
    setFailure(null);
    setNotice(null);
    const result = await (client ?? getBrowserSessionClient()).updateTenantMemberRole(
      tenantId,
      member.userId,
      role,
    );
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    reload();
  }

  async function remove(): Promise<void> {
    setPending(true);
    setFailure(null);
    setNotice(null);
    const result = await (client ?? getBrowserSessionClient()).removeTenantMember(
      tenantId,
      member.userId,
    );
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    reload();
  }

  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium" htmlFor={`member-role-${member.userId}`}>
          Role
        </label>
        <select
          id={`member-role-${member.userId}`}
          name="role"
          value={role}
          disabled={pending}
          onChange={(event) => {
            const next = event.target.value;
            if (isAssignableRole(next)) {
              setRole(next);
            }
          }}
          className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-2 py-1 text-sm"
        >
          {ASSIGNABLE_TENANT_ROLES.map((assignable) => (
            <option key={assignable} value={assignable}>
              {roleLabel(assignable)}
            </option>
          ))}
        </select>
      </div>
      <button
        type="button"
        aria-disabled={pending}
        disabled={pending}
        onClick={() => void saveRole()}
        className="rounded-md border border-[var(--color-border-subtle)] px-3 py-1.5 text-sm font-medium disabled:opacity-60"
      >
        {pending ? 'Working…' : 'Save role'}
      </button>
      <button
        type="button"
        aria-disabled={pending}
        disabled={pending}
        onClick={() => void remove()}
        className="rounded-md border border-[var(--color-caution)] px-3 py-1.5 text-sm font-medium text-[var(--color-caution)] disabled:opacity-60"
      >
        Remove membership
      </button>
      {notice === null ? null : (
        <p role="status" className="m-0 text-xs text-[var(--color-ink-muted)]">
          {notice}
        </p>
      )}
      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}
