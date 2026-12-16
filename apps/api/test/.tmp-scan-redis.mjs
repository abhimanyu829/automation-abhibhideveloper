import Redis from 'ioredis';
import { readFileSync, existsSync } from 'node:fs';

const envFile = 'C:/Users/Abhimanyu/Desktop/automation-building-setups/.env';
let url = process.env.REDIS_URL;
if (!url && existsSync(envFile)) {
  const line = readFileSync(envFile, 'utf8')
    .split(/\r?\n/u)
    .find((l) => l.trim().startsWith('REDIS_URL='));
  if (line)
    url = line
      .slice('REDIS_URL='.length)
      .trim()
      .replace(/^["']|["']$/gu, '');
}
if (!url) {
  console.log('NO REDIS_URL');
  process.exit(0);
}
const client = new Redis(url, { keyPrefix: '' });
await client.ping();
const keys = [];
let cursor = '0';
do {
  const [next, batch] = await client.scan(cursor, 'MATCH', '*', 'COUNT', '500');
  cursor = next;
  keys.push(...batch);
} while (cursor !== '0');
const interesting = keys.filter((k) => /saas:rl|rate|rl:/u.test(k));
console.log('total keys:', keys.length);
console.log('rate-limit-ish keys:', interesting.length);
for (const key of interesting.sort()) {
  const [value, ttl] = await Promise.all([client.get(key), client.pttl(key)]);
  console.log(`${key} = ${value} (ttl ${ttl}ms)`);
}
if (keys.length - interesting.length > 0) {
  console.log('--- other keys ---');
  for (const key of keys
    .filter((k) => !interesting.includes(k))
    .sort()
    .slice(0, 60)) {
    console.log(key);
  }
}
await client.quit();
