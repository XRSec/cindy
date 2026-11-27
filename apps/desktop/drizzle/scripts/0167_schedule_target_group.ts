import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  if (!columns.length) return;
  if (!columns.some((column) => column.name === 'target_group_id')) {
    db.exec('ALTER TABLE schedules ADD COLUMN target_group_id TEXT');
  }
  if (!columns.some((column) => column.name === 'target_group_thread_root_id')) {
    db.exec('ALTER TABLE schedules ADD COLUMN target_group_thread_root_id TEXT');
  }
}

module.exports = { run };
