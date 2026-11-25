import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'custom_mcp_servers'").get();
  if (!table) return;
  const columns = db.prepare('PRAGMA table_info(custom_mcp_servers)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'bot_id')) db.exec('ALTER TABLE custom_mcp_servers ADD bot_id TEXT');
}

module.exports = { run };
