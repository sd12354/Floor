import { readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { bindMigrationAwareSqlAdapterFactory, type SqlDriverAdapter } from '@prisma/driver-adapter-utils';
import { SchemaEngine } from '@prisma/schema-engine-wasm';
import { API_ROOT, SCHEMA_PATH, resolveDatabaseUrl, sqliteFilePath } from './paths.js';

export { API_ROOT, SCHEMA_PATH, resolveDatabaseUrl, sqliteFilePath };

export interface PushResult {
  executedSteps: number;
  warnings: string[];
  unexecutable: string[];
}

/**
 * The wasm SchemaEngine opens SQLite connections through this factory, and `engine.free()` does not close them.
 * Record each one so pushSchema can dispose it; otherwise the file stays open until the process exits
 * (Windows then refuses to delete or replace it).
 */
class TrackedSqliteFactory extends PrismaBetterSqlite3 {
  readonly #opened: SqlDriverAdapter[] = [];

  override async connect(): Promise<SqlDriverAdapter> {
    return this.#track(await super.connect());
  }

  override async connectToShadowDb(): Promise<SqlDriverAdapter> {
    return this.#track(await super.connectToShadowDb());
  }

  async disposeAll(): Promise<void> {
    const opened = this.#opened.splice(0);
    await Promise.all(opened.map((adapter) => adapter.dispose()));
  }

  #track(adapter: SqlDriverAdapter): SqlDriverAdapter {
    this.#opened.push(adapter);
    return adapter;
  }
}

/** Apply prisma/schema.prisma to the SQLite database at `url` (create tables, add columns). */
export async function pushSchema(url: string, force = true): Promise<PushResult> {
  const file = sqliteFilePath(url);
  if (file) mkdirSync(path.dirname(file), { recursive: true });
  const schema = readFileSync(SCHEMA_PATH, 'utf8');
  const connections = new TrackedSqliteFactory({ url });
  try {
    const factory = bindMigrationAwareSqlAdapterFactory(connections);
    const engine = await SchemaEngine.new({ datamodels: [[SCHEMA_PATH, schema]] }, () => undefined, factory);
    try {
      const out = await engine.schemaPush({
        force,
        schema: { files: [{ path: SCHEMA_PATH, content: schema }] },
        filters: { externalTables: [], externalEnums: [] },
      });
      return { executedSteps: out.executedSteps, warnings: out.warnings, unexecutable: out.unexecutable };
    } finally {
      engine.free();
    }
  } finally {
    // After free(), so the engine never sees a closed connection. Also runs when SchemaEngine.new throws.
    await connections.disposeAll();
  }
}

/** Delete the SQLite file (and WAL/journal siblings) so the next push starts clean. */
export async function resetDatabase(url: string): Promise<void> {
  const file = sqliteFilePath(url);
  if (!file) return;
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const p = `${file}${suffix}`;
    if (existsSync(p)) rmSync(p, { force: true });
  }
}
