import pg from 'pg';
import { randomUUID } from 'node:crypto';

const URL = 'postgres://saas_app:saas_app_local_dev_pw@127.0.0.1:55832/saas';

const blocker = new pg.Client({ connectionString: URL, application_name: 'blk' });
const inserter = new pg.Client({ connectionString: URL, application_name: 'ins' });
await blocker.connect();
await inserter.connect();

await blocker.query('begin');
await blocker.query("set local statement_timeout = '30s'");
await blocker.query('lock table workspaces in exclusive mode');
console.log('lock held');

// Fire the insert; it must block. Do not await yet.
const insertPromise = inserter
  .query(
    `insert into workspaces (id, tenant_id, name, slug, status)
         values ($1, $2, $3, $4, 'active')`,
    [randomUUID(), randomUUID(), 'Probe', 'probe-' + Date.now(), ],
  )
  .then(
    (r) => ({ ok: true, rows: r.rowCount }),
    (e) => ({ ok: false, message: e.message }),
  );

for (let i = 0; i < 6; i += 1) {
  const all = await blocker.query(
    `select pid, usename, state, wait_event_type, wait_event, left(query, 90) as q
       from pg_stat_activity
      where application_name in ('blk','ins')`,
  );
  console.log(`\n--- poll ${i} ---`);
  console.log(JSON.stringify(all.rows, null, 1));

  const filtered = await blocker.query(
    `select count(*)::int as waiting from pg_stat_activity
       where wait_event_type = 'Lock'
         and pid <> pg_backend_pid()
         and query ilike '%insert into workspaces%'`,
  );
  console.log('filtered waiting =', filtered.rows[0].waiting);

  const loose = await blocker.query(
    `select count(*)::int as waiting from pg_stat_activity
       where pid <> pg_backend_pid() and pg_backend_pid() is not null`,
  );
  console.log('total other backends =', loose.rows[0].waiting);

  await new Promise((r) => setTimeout(r, 700));
}

await blocker.query('rollback');
const outcome = await Promise.race([
  insertPromise,
  new Promise((r) => setTimeout(() => r({ pending: true }), 3000)),
]);
console.log('\ninsert outcome after rollback:', JSON.stringify(outcome));

await inserter.end();
await blocker.end();
