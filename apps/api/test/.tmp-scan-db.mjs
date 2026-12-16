import { readFileSync, existsSync } from 'node:fs';
import pg from 'pg';

const envFile = 'C:/Users/Abhimanyu/Desktop/automation-building-setups/.env';
function fromEnv(key) {
  if (!existsSync(envFile)) return undefined;
  const line = readFileSync(envFile, 'utf8')
    .split(/\r?\n/u)
    .find((l) => l.trim().startsWith(`${key}=`));
  return line
    ?.slice(key.length + 1)
    .trim()
    .replace(/^["']|["']$/gu, '');
}

const url = process.env.DATABASE_URL ?? fromEnv('DATABASE_URL');
const client = new pg.Client({ connectionString: url });
await client.connect();

const settings = await client.query(
  `select name, setting from pg_settings where name in ('max_connections','superuser_reserved_connections')`,
);
console.log('settings:', settings.rows);

const activity = await client.query(`
  select state, count(*)::int as n, count(*) filter (where application_name <> '')::int as named
    from pg_stat_activity where datname = current_database()
   group by state order by n desc`);
console.log('connections by state:', activity.rows);

const apps = await client.query(`
  select application_name, state, count(*)::int as n
    from pg_stat_activity where datname = current_database()
   group by application_name, state order by n desc`);
console.log('by application_name:', apps.rows);

const locks = await client.query(`
  select l.locktype, l.mode, l.granted, c.relname, count(*)::int as n
    from pg_locks l left join pg_class c on c.oid = l.relation
   where l.pid <> pg_backend_pid()
   group by 1,2,3,4 order by n desc limit 20`);
console.log('locks:', locks.rows);

const idle = await client.query(`
  select pid, state, now() - xact_start as xact_age, left(query, 90) as query
    from pg_stat_activity
   where datname = current_database() and state like 'idle in transaction%'
   limit 10`);
console.log('idle in transaction:', idle.rows);

const counts = await client.query(`
  select (select count(*) from users)::int as users,
         (select count(*) from auth_sessions)::int as sessions,
         (select count(*) from email_verification_tokens)::int as verification_tokens,
         (select count(*) from password_reset_tokens)::int as reset_tokens,
         (select count(*) from audit_events)::int as audit_events`);
console.log('row counts:', counts.rows);

const rls = await client.query(`
  select c.relname, c.relrowsecurity
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
   order by c.relname`);
console.log(
  'tables with RLS:',
  rls.rows.map((r) => r.relname),
);

const dupUsers = await client.query(`
  select email_normalized, count(*)::int as n from users group by 1 having count(*) > 1 limit 5`);
console.log('duplicate emails:', dupUsers.rows);

await client.end();
