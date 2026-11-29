import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

const SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

function signature(path: string): string | undefined {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function withImportTargetSnapshot<T>(targetPath: string, read: (target: Database.Database | null) => T): T {
  // Even a read-only SQLite connection can create or modify live WAL sidecars.
  const signatures = () => SUFFIXES.map((suffix) => signature(targetPath + suffix));
  const before = signatures();
  if (!before[0]) return read(null);

  const root = mkdtempSync(join(tmpdir(), 'thoth-import-target-'));
  try {
    const snapshot = join(root, 'memory.sqlite');
    for (const [index, suffix] of SUFFIXES.entries()) {
      if (before[index]) copyFileSync(targetPath + suffix, snapshot + suffix);
    }
    if (signatures().some((value, index) => value !== before[index])) {
      throw new Error('Current target changed while capturing the import snapshot; retry the import');
    }
    // Rebuild the WAL index from the copied WAL rather than trusting live reader state.
    rmSync(`${snapshot}-shm`, { force: true });
    const database = new Database(snapshot, { readonly: true, fileMustExist: true, timeout: 0 });
    try { database.pragma('query_only = ON'); return read(database); }
    finally { database.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
