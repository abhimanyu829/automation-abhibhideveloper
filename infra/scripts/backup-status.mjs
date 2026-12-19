#!/usr/bin/env node
/**
 * Reports the newest SaaS, Activepieces and object-storage backups and their age.
 *
 * SaaS:         <root>/backups/<db>-<stamp>.dump.manifest.json   (infra/scripts/backup-db.mjs)
 * Activepieces: <root>/activepieces-backups/<stamp>/manifest.json (backup-postgres.mjs)
 * Objects:      <root>/object-backups/objects-<stamp>/manifest.json (backup-objects.mjs)
 *
 * <root> is ./artifacts unless BACKUP_ARTIFACTS_ROOT is set. Only names, timestamps and ages are
 * printed; manifests are never echoed, so no checksum or key fingerprint reaches the log.
 *
 * Usage: pnpm ops:backup-status
 * Exit:  0 when all backups exist, 1 when any is missing (prints `NO_BACKUP <name>`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = path.resolve(process.env['BACKUP_ARTIFACTS_ROOT'] || path.join(repoRoot, 'artifacts'));

function readCreatedAt(manifestPath, fallbackMs) {
  try {
    const parsed = Date.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).createdAt);
    if (Number.isFinite(parsed)) return parsed;
  } catch {
    // fall through to the file time
  }
  return fallbackMs;
}

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function newest(candidates) {
  return candidates.sort((a, b) => b.createdMs - a.createdMs)[0];
}

function findSaas() {
  const dir = path.join(root, 'backups');
  const found = [];
  for (const e of entries(dir)) {
    if (!e.isFile() || !e.name.endsWith('.dump.manifest.json')) continue;
    const manifest = path.join(dir, e.name);
    found.push({
      name: e.name.replace(/\.manifest\.json$/, ''),
      createdMs: readCreatedAt(manifest, fs.statSync(manifest).mtimeMs),
    });
  }
  return newest(found);
}

function findActivepieces() {
  const dir = path.join(root, 'activepieces-backups');
  const found = [];
  for (const e of entries(dir)) {
    if (!e.isDirectory()) continue;
    const manifest = path.join(dir, e.name, 'manifest.json');
    if (!fs.existsSync(manifest)) continue;
    found.push({ name: e.name, createdMs: readCreatedAt(manifest, fs.statSync(manifest).mtimeMs) });
  }
  return newest(found);
}

function findObjects() {
  const dir = path.join(root, 'object-backups');
  const found = [];
  for (const e of entries(dir)) {
    if (!e.isDirectory()) continue;
    const manifest = path.join(dir, e.name, 'manifest.json');
    if (!fs.existsSync(manifest)) continue;
    found.push({ name: e.name, createdMs: readCreatedAt(manifest, fs.statSync(manifest).mtimeMs) });
  }
  return newest(found);
}

function human(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [d && `${d}d`, (d || h) && `${h}h`, (d || h || m) && `${m}m`, `${s}s`]
    .filter(Boolean)
    .join(' ');
}

let missing = false;
for (const [label, finder] of [
  ['saas', findSaas],
  ['activepieces', findActivepieces],
  ['objects', findObjects],
]) {
  const hit = finder();
  if (!hit) {
    console.log(`NO_BACKUP ${label}`);
    missing = true;
    continue;
  }
  const ageSeconds = Math.max(0, Math.floor((Date.now() - hit.createdMs) / 1000));
  console.log(
    `${label}: newest=${hit.name} createdAt=${new Date(hit.createdMs).toISOString()} age=${human(ageSeconds)} ageSeconds=${ageSeconds}`,
  );
}
process.exit(missing ? 1 : 0);
