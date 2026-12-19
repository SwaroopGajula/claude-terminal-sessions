// Unit tests for backup.js. Everything happens in temporary folders; data is invented.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const backup = require('../backup');

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-backup-'));
  const projects = path.join(base, 'projects');
  const root = path.join(base, 'backup');
  const dir = path.join(projects, '-projects-my-web-app');
  fs.mkdirSync(path.join(dir, 's1', 'subagents'), { recursive: true });
  const file = path.join(dir, 's1.jsonl');
  fs.writeFileSync(file, '{"type":"user","cwd":"/projects/my-web-app"}\n');
  fs.writeFileSync(path.join(dir, 's1', 'subagents', 'agent-a.jsonl'), '{}\n');
  return { base, projects, root, file, s: { id: 's1', file } };
}

test('backupSession copies the transcript and side folder once, then again only after changes', () => {
  const { root, file, s } = setup();
  assert.strictEqual(backup.backupSession(s, root), true);
  assert.strictEqual(backup.backupSession(s, root), false, 'unchanged: not copied again');
  const dest = backup.backupFileFor(s, root);
  assert.ok(fs.existsSync(path.join(path.dirname(dest), 's1', 'subagents', 'agent-a.jsonl')));
  assert.strictEqual(Math.round(fs.statSync(dest).mtimeMs / 1000), Math.round(fs.statSync(file).mtimeMs / 1000));
  fs.appendFileSync(file, '{"type":"user"}\n');
  assert.strictEqual(backup.backupSession(s, root), true, 'changed: copied again');
});

test('orphanBackups lists only sessions Claude Code deleted, and restore puts them back', () => {
  const { projects, root, file, s } = setup();
  backup.backupSession(s, root);
  assert.deepStrictEqual(backup.orphanBackups(new Set(['s1']), root), []);
  fs.rmSync(file); fs.rmSync(path.join(path.dirname(file), 's1'), { recursive: true }); // Claude Code's cleanup
  const [orphan] = backup.orphanBackups(new Set(), root);
  assert.strictEqual(path.basename(orphan), 's1.jsonl');
  const restored = backup.restore(orphan, { root, projectsDir: projects });
  assert.strictEqual(restored, file);
  assert.ok(fs.existsSync(path.join(path.dirname(file), 's1', 'subagents', 'agent-a.jsonl')));
  assert.throws(() => backup.restore('/etc/passwd', { root, projectsDir: projects }), /Not a backup file/);
  assert.strictEqual(backup.backupPathsFor('s1', root).length, 2);
});

test('retention reads managed first, then user settings, then the default; setRetention keeps other keys', () => {
  const { base } = setup();
  const userFile = path.join(base, 'settings.json');
  const managedFile = path.join(base, 'managed.json');
  assert.deepStrictEqual(backup.retention({ userFile, managedFile }), { days: 30, source: 'default' });
  fs.writeFileSync(userFile, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] } }));
  backup.setRetention(365, userFile);
  const saved = JSON.parse(fs.readFileSync(userFile, 'utf8'));
  assert.deepStrictEqual(saved, { model: 'opus', permissions: { allow: ['Bash(ls)'] }, cleanupPeriodDays: 365 });
  assert.ok(fs.existsSync(`${userFile}.bak`));
  assert.deepStrictEqual(backup.retention({ userFile, managedFile }), { days: 365, source: 'user' });
  fs.writeFileSync(managedFile, JSON.stringify({ cleanupPeriodDays: 14 }));
  assert.deepStrictEqual(backup.retention({ userFile, managedFile }), { days: 14, source: 'managed' });
  fs.writeFileSync(userFile, '{ not json');
  assert.throws(() => backup.setRetention(90, userFile), /not valid JSON/);
  assert.throws(() => backup.setRetention(0, userFile), /at least 1/);
});

test('dueForDeletion finds sessions close to the cutoff without a backup', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const day = 86400000;
  const s = (id, ageDays, extra = {}) => ({ id, updated: new Date(now - ageDays * day), ...extra });
  const list = [s('fresh', 2), s('soon', 28), s('saved', 29), s('gone', 29, { backup: true })];
  const due = backup.dueForDeletion(list, 30, { now, hasBackup: (x) => x.id === 'saved' });
  assert.deepStrictEqual(due.map((x) => x.id), ['soon']);
});
