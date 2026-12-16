import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import pg from 'pg';
import Redis from 'ioredis';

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

const out =
  'C:/Users/Abhimanyu/Desktop/automation-building-setups/apps/api/test/.tmp-resource-log.txt';
const url = process.env.DATABASE_URL ?? fromEnv('DATABASE_URL');
const redisUrl = process.env.REDIS_URL ?? fromEnv('REDIS_URL');
const deadline = Date.now() + Number(process.argv[2] ?? 600) * 1000;

const client = new pg.Client({ connectionString: url });
await client.connect();
const redis = new Redis(redisUrl);

while (Date.now() < deadline) {
  const pg1 = await client.query(
    `select count(*)::int as n from pg_stat_activity where datname = current_database()`,
  );
  const pg2 = await client.query(
    `select count(*)::int as n from pg_stat_activity where datname = current_database() and state = 'active'`,
  );
  const pg3 = await client.query(
    `select count(*)::int as n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`,
  );
  const clients = await redis.client('LIST');
  const redisCount = String(clients).split('\n').filter(Boolean).length;
  const dbsize = await redis.dbsize();
  const line = `${new Date().toISOString()} pg_total=${pg1.rows[0].n} pg_active=${pg2.rows[0].n} pg_idle_in_tx=${pg3.rows[0].n} redis_clients=${redisCount} redis_keys=${dbsize}`;
  appendFileSync(out, `${line}\n`);
  await new Promise((r) => setTimeout(r, 2000));
}
await client.end();
await redis.quit();
