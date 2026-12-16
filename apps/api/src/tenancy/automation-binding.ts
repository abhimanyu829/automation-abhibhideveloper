import { randomUUID } from 'node:crypto';
import type { Transaction } from '../database/transaction';
import { assertRowWritten } from './scoped-transaction';
import { AutomationBindingLockedError } from './tenancy.errors';

/**
 * The automation environment binding contract (ADR-012 §6).
 *
 * `automation_environment_bindings` records that a workspace has *no* automation environment
 * yet. Phase 4 deliberately cannot say anything else:
 *
 *  - only `unassigned` and `not_provisioned` are legal states
 *    (`automation_bindings_state_valid`);
 *  - `external_project_ref` must be null (`automation_bindings_no_ref_until_provisioned`), so
 *    no Activepieces project identifier can be recorded, invented, or half-filled;
 *  - a workspace that has no verified binding cannot be represented as workflow-ready, which
 *    is what C-1 (no customer tenant connected to a live execution path) means in schema form.
 *
 * This module is the read/create discipline that keeps that boundary explicit rather than
 * implied: every write funnels through `assertUnprovisionedBinding`, so an attempt to set a
 * project reference is refused by the engine *and* by the check constraint. The constraint is
 * the durable guarantee (a future migration is the only way past it); this is the refusal the
 * application can name and audit.
 *
 * The Phase 5 adapter will add a provisioned state and populate the reference under its own
 * verified integration and its own licence decision. That is a migration, not a reinterpretation
 * of this one — so nothing here may grow a parameter for "the project id to store".
 */

/** The only states Phase 4 may write. Both mean "there is no automation environment". */
export const AUTOMATION_BINDING_STATES = ['unassigned', 'not_provisioned'] as const;

export type AutomationBindingState = (typeof AUTOMATION_BINDING_STATES)[number];

/** The provider column's default. Named here so a read reports what the row actually holds. */
export const AUTOMATION_PROVIDER = 'activepieces' as const;

export function isAutomationBindingState(value: string): value is AutomationBindingState {
  return (AUTOMATION_BINDING_STATES as readonly string[]).includes(value);
}

/**
 * Refuses anything other than a binding that names no environment.
 *
 * Called with the values about to be written, before the statement runs, so the failure is a
 * named refusal (`AUTOMATION_BINDING_LOCKED`) instead of a check-constraint violation the
 * client cannot interpret. Both refusals are correct; this one is legible.
 */
export function assertUnprovisionedBinding(input: {
  readonly state: string;
  readonly externalProjectRef: string | null;
}): asserts input is {
  readonly state: AutomationBindingState;
  readonly externalProjectRef: null;
} {
  if (!isAutomationBindingState(input.state)) {
    throw new AutomationBindingLockedError('state_not_unprovisioned');
  }
  if (input.externalProjectRef !== null) {
    throw new AutomationBindingLockedError('project_reference_forbidden');
  }
}

/**
 * Writes the one binding Phase 4 may write, inside the caller's transaction.
 *
 * The only way this table is written by the tenancy slice: there is no parameter for a state
 * and none for a project reference, so "the adapter will populate it later" cannot be
 * anticipated by accident. The insert is followed by a `rowCount` check because under
 * `FORCE ROW LEVEL SECURITY` an insert without a permissive policy reports zero rows instead
 * of raising — a store refusal that must not be mistaken for a provisioned workspace.
 */
export async function insertUnprovisionedBinding(
  tx: Transaction,
  ids: { readonly tenantId: string; readonly workspaceId: string },
): Promise<void> {
  const values: { state: string; externalProjectRef: string | null } = {
    state: 'unassigned',
    externalProjectRef: null,
  };
  // Refused before the statement runs if anybody ever changes `values` above into something
  // this phase cannot represent; the check constraint is the durable backstop.
  assertUnprovisionedBinding(values);

  const inserted = await tx.query(
    `insert into automation_environment_bindings
       (id, tenant_id, workspace_id, provider, state, external_project_ref)
     values ($1, $2, $3, $4, $5, null)`,
    [randomUUID(), ids.tenantId, ids.workspaceId, AUTOMATION_PROVIDER, values.state],
  );
  assertRowWritten(inserted.rowCount, 'binding_write_refused');
}
