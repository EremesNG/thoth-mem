import type Database from 'better-sqlite3';

/** Generate project data quickly while preserving the real schema triggers and FTS index. */
export function seedProjectScaleRows(database: Database.Database, projectId: string, memoryCount: number, at: string): void {
  const sequence = 'WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<?)';
  database.prepare(`${sequence}
    INSERT INTO evidence
    SELECT 'evidence-'||n,?,NULL,'explicit_save','fixture evidence '||n,'hash-'||n,NULL,?,'{}' FROM rows
  `).run(memoryCount * 5, projectId, at);
  database.prepare(`${sequence}
    INSERT INTO memories
    SELECT 'memory-'||n,?,NULL,'decision','Fixture title '||n,'fixture content '||n,'succeeded','current',?,NULL,NULL,? FROM rows
  `).run(memoryCount, projectId, at, at);
  database.prepare(`
    INSERT INTO memory_evidence
    SELECT id,'evidence-'||substr(id,8),'supports' FROM memories WHERE project_id=?
  `).run(projectId);
}
