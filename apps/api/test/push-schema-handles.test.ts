import { existsSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { pushSchema } from '../src/db/push.js';

/** Paths this process holds open, per /proc/self/fd (Linux only). */
function openFiles(): string[] {
  const out: string[] = [];
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      out.push(readlinkSync(`/proc/self/fd/${fd}`));
    } catch {
      // fd closed between readdir and readlink
    }
  }
  return out;
}

function tempDb(prefix: string): { dir: string; file: string; url: string } {
  // realpath so /proc/self/fd entries (always resolved) compare equal on hosts where tmp is a symlink.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  const file = path.join(dir, 'floor.db');
  return { dir, file, url: `file:${file}` };
}

describe('pushSchema releases the SQLite file', () => {
  it('leaves the database deletable right after a push (EBUSY on Windows if a handle leaks)', async () => {
    const { dir, file, url } = tempDb('floor-push-rm-');
    const pushed = await pushSchema(url);
    expect(pushed.executedSteps).toBeGreaterThan(0);
    expect(() => rmSync(dir, { recursive: true, force: true })).not.toThrow();
    expect(existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('holds no file descriptor on the database after a push', async () => {
    const { dir, file, url } = tempDb('floor-push-fd-');
    try {
      await pushSchema(url);
      const leaked = openFiles().filter((p) => p === file || p.startsWith(`${file}-`));
      expect(leaked).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses a change that would drop data, and closes the file afterwards', async () => {
    const { dir, url, file } = tempDb('floor-push-safe-');
    await pushSchema(url);
    // A table the schema does not know about: making the database match would drop it and its row.
    const raw = new Database(file);
    raw.exec("CREATE TABLE seller_notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO seller_notes (body) VALUES ('keep me');");
    raw.close();

    const pushed = await pushSchema(url, false);
    expect(pushed.executedSteps).toBe(0);
    expect(pushed.warnings.length + pushed.unexecutable.length).toBeGreaterThan(0);

    const check = new Database(file, { readonly: true });
    expect(check.prepare('SELECT body FROM seller_notes').all()).toEqual([{ body: 'keep me' }]);
    check.close();
    expect(() => rmSync(dir, { recursive: true, force: true })).not.toThrow();
  });
});
