-- 0009_automation_signing_keys.sql
--
-- Signing-key *metadata* for the Activepieces embed token flow.
--
-- This table deliberately cannot hold key material. It records which key id (`kid`) the adapter
-- presents in a JWT header, which secret reference resolves the private key, and whether the key is
-- active or retired. The private key itself lives in the secret store; the database only ever learns
-- its reference name, so a database dump, a backup, or a support query cannot leak a signing key.
--
-- Why a table rather than an environment variable alone: rotation and emergency revocation need
-- auditable state transitions (`active` -> `retired` with a timestamp), and a retired key must stay
-- recorded so that tokens signed by it can be explained after the fact. At most one key may be active
-- at a time, enforced by a partial unique index rather than by application code.
--
-- Platform-scoped, not tenant-scoped: this is instance configuration, so it carries no FORCE RLS
-- policy. It contains no tenant data and no customer identifiers.

create table automation_signing_keys (
  kid text primary key,
  algorithm text not null default 'RS256',
  secret_ref text not null,
  state text not null default 'active',
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  constraint automation_signing_keys_kid_shape check (kid ~ '^[A-Za-z0-9._-]{8,64}$'),
  -- The vendor verifier accepts exactly one algorithm for external tokens; anything else here would
  -- be a configuration that can only ever fail, or worse, invite algorithm confusion later.
  constraint automation_signing_keys_algorithm_rs256 check (algorithm = 'RS256'),
  constraint automation_signing_keys_secret_ref_shape check (secret_ref ~ '^[A-Za-z][A-Za-z0-9_.:/-]{2,255}$'),
  constraint automation_signing_keys_state_valid check (state in ('active', 'retired')),
  -- Active keys have no retirement timestamp; retired keys must have one. This makes an
  -- "active but retired" row impossible rather than merely unlikely.
  constraint automation_signing_keys_retirement_paired check (
    (state = 'active' and retired_at is null) or (state = 'retired' and retired_at is not null)
  ),
  constraint automation_signing_keys_retirement_ordered check (retired_at is null or retired_at >= created_at)
);

-- One active signing key. A rotation inserts the new key first and retires the old one, so the
-- window in which two keys are active is closed by the database rather than by a code review.
create unique index automation_signing_keys_single_active
  on automation_signing_keys (algorithm)
  where state = 'active';

create index automation_signing_keys_state_idx on automation_signing_keys (state, created_at desc);

comment on table automation_signing_keys is
  'Activepieces embed-token signing key metadata. Never stores private key material; secret_ref names an external secret.';
comment on column automation_signing_keys.secret_ref is
  'Reference to the secret store entry holding the RS256 private key. Not the key.';
