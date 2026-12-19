// Keeping sessions after Claude Code deletes them, and the retention setting. No vscode dependency.
//
// Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30). Backups live outside ~/.claude
// (~/.claude-terminal-sessions/backup/<project folder>/<id>.jsonl + <id>/), so that sweep never touches them.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CLAUDE_DIR } = require('./paths');

const BACKUP_DIR = path.join(os.homedir(), '.claude-terminal-sessions', 'backup');
const DEFAULT_RETENTION = 30;

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, e.name);
    const b = path.join(dest, e.name);
    if (e.isDirectory()) copyTree(a, b);
    else if (e.isFile()) fs.copyFileSync(a, b);
  }
}

// Copy one session (transcript + its side folder) if the backup is missing or out of date. Returns true if copied.
function backupSession(s, root = BACKUP_DIR) {
  const st = fs.statSync(s.file);
  const dest = backupFileFor(s, root);
  try {
    const b = fs.statSync(dest);
    if (b.size === st.size && Math.abs(b.mtimeMs - st.mtimeMs) < 1000) return false;
  } catch { /* no backup yet */ }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const side = path.join(path.dirname(s.file), s.id);
  if (fs.existsSync(side)) copyTree(side, path.join(path.dirname(dest), s.id));
  fs.copyFileSync(s.file, dest);
  fs.utimesSync(dest, st.atime, st.mtime); // keep "last used" the same as the original
  return true;
}

const backupFileFor = (s, root = BACKUP_DIR) => path.join(root, path.basename(path.dirname(s.file)), `${s.id}.jsonl`);

// Backups of sessions that no longer exist in Claude Code's own folder (the ones worth listing).
function orphanBackups(liveIds, root = BACKUP_DIR) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let files = [];
    try { files = fs.readdirSync(path.join(root, d.name)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) if (!liveIds.has(f.slice(0, -6))) out.push(path.join(root, d.name, f));
  }
  return out;
}

// Put a backed-up session back where Claude Code looks for it. Returns the restored transcript's path.
function restore(backupFile, { root = BACKUP_DIR, projectsDir = path.join(CLAUDE_DIR, 'projects') } = {}) {
  const rel = path.relative(root, backupFile);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Not a backup file.');
  const id = path.basename(backupFile, '.jsonl');
  const target = path.join(projectsDir, path.dirname(rel), `${id}.jsonl`);
  if (fs.existsSync(target)) return target;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const side = path.join(path.dirname(backupFile), id);
  if (fs.existsSync(side)) copyTree(side, path.join(path.dirname(target), id));
  fs.copyFileSync(backupFile, target);
  return target;
}

// Every backup of a session (for Delete Session).
function backupPathsFor(id, root = BACKUP_DIR) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    for (const p of [path.join(root, d, `${id}.jsonl`), path.join(root, d, id)]) if (fs.existsSync(p)) out.push(p);
  }
  return out;
}

// ---------- Claude Code's retention setting ----------

// Where an organization can enforce settings (it wins over the user's file).
function managedSettingsPath(platform = process.platform) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

// { days, source: 'managed' | 'user' | 'default' }
function retention({ userFile = path.join(CLAUDE_DIR, 'settings.json'), managedFile = managedSettingsPath() } = {}) {
  const m = readJson(managedFile);
  if (m && Number.isInteger(m.cleanupPeriodDays)) return { days: m.cleanupPeriodDays, source: 'managed' };
  const u = readJson(userFile);
  if (u && Number.isInteger(u.cleanupPeriodDays)) return { days: u.cleanupPeriodDays, source: 'user' };
  return { days: DEFAULT_RETENTION, source: 'default' };
}

// Set cleanupPeriodDays in the user's Claude settings, keeping every other setting. Refuses unreadable files.
function setRetention(days, userFile = path.join(CLAUDE_DIR, 'settings.json')) {
  if (!Number.isInteger(days) || days < 1) throw new Error('Days must be a whole number of at least 1.');
  let data = {};
  if (fs.existsSync(userFile)) {
    data = readJson(userFile);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${userFile} is not valid JSON, so it was left unchanged.`);
    fs.copyFileSync(userFile, `${userFile}.bak`);
  }
  data.cleanupPeriodDays = days;
  fs.mkdirSync(path.dirname(userFile), { recursive: true });
  fs.writeFileSync(userFile, JSON.stringify(data, null, 2) + '\n');
}

// Sessions Claude Code will delete within `withinDays` (by last use), that have no backup.
function dueForDeletion(sessions, days, { withinDays = 3, now = Date.now(), hasBackup = () => false } = {}) {
  const limit = now - (days - withinDays) * 86400000;
  return sessions.filter((s) => !s.backup && s.updated && s.updated.getTime() < limit && !hasBackup(s));
}

module.exports = { BACKUP_DIR, backupFileFor, DEFAULT_RETENTION, backupSession, orphanBackups, restore, backupPathsFor, managedSettingsPath, retention, setRetention, dueForDeletion };
