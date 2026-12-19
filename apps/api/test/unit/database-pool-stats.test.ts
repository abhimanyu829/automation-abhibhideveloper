import { describe, expect, it } from 'vitest';
import type { Logger } from 'pino';
import { DatabaseService } from '../../src/database/database.service';
import type { AppConfig } from '../../src/config/parse-env';

const logger = { child: () => logger, debug: () => {}, warn: () => {}, error: () => {} };

function build(): DatabaseService {
  const config = {
    serviceName: 'test',
    database: {
      url: 'postgres://u:p@127.0.0.1:1/db',
      poolMax: 2,
      connectTimeoutMs: 100,
      statementTimeoutMs: 100,
      ssl: false,
    },
  } as unknown as AppConfig;
  return new DatabaseService(config, logger as unknown as Logger);
}

describe('DatabaseService.poolStats', () => {
  it('reports zeros for a fresh pool and after close', async () => {
    const db = build();
    expect(db.poolStats()).toEqual({ total: 0, idle: 0, waiting: 0 });
    await db.onModuleDestroy();
    expect(db.poolStats()).toEqual({ total: 0, idle: 0, waiting: 0 });
  });
});
