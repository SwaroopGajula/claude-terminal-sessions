// Keeping sessions: Claude Code's retention setting, this extension's backups, and a warning before deletion.
const vscode = require('vscode');
const backup = require('./backup');
const { truncate } = require('./sessions');

const WARNED_KEY = 'claudeSessions.deletionWarnedOn';

module.exports = function register(app) {
  const { context, provider, reg } = app;
  const cfg = () => vscode.workspace.getConfiguration('claudeSessions');
  const isKept = (s, m) => (m[s.id] && m[s.id].pinned) || !!provider.followups()[s.id];

  // Back up sessions per the claudeSessions.backup setting (or the given list). Returns how many were copied.
  const runBackup = (list) => {
    const mode = cfg().get('backup', 'off');
    const m = provider.marks();
    const chosen = list || (mode === 'all' ? provider.allSessions() : mode === 'pinned' ? provider.allSessions().filter((s) => isKept(s, m)) : []);
    let n = 0;
    for (const s of chosen) {
      if (s.backup) continue; // already only a backup
      try { if (backup.backupSession(s)) n++; } catch { /* file busy or gone; next run */ }
    }
    return n;
  };

  reg('claudeSessions.keepSessions', async () => {
    const cur = backup.retention();
    if (cur.source === 'managed') {
      vscode.window.showWarningMessage(`Your organization's Claude Code settings delete sessions after ${cur.days} days, and that can't be changed here. Turn on backups (claudeSessions.backup) to keep copies.`, 'Open Setting')
        .then((p) => p && vscode.commands.executeCommand('workbench.action.openSettings', 'claudeSessions.backup'));
      return;
    }
    const opt = (days, label) => ({ label, description: days === cur.days ? 'current' : '', days });
    const pick = await vscode.window.showQuickPick([
      opt(30, '30 days (Claude Code default)'), opt(90, '90 days'), opt(180, '6 months'), opt(365, '1 year'), opt(730, '2 years'),
      { label: 'Custom…', custom: true },
    ], { title: `Claude Code deletes sessions after ${cur.days} days${cur.source === 'default' ? ' (default)' : ''}`, placeHolder: 'Keep sessions for…' });
    if (!pick) return;
    let days = pick.days;
    if (pick.custom) {
      const v = await vscode.window.showInputBox({ prompt: 'Keep sessions for how many days?', value: String(cur.days), validateInput: (x) => (/^\d{1,5}$/.test(x) && +x >= 1 ? null : 'A whole number of days, at least 1') });
      if (!v) return;
      days = parseInt(v, 10);
    }
    try {
      backup.setRetention(days);
      vscode.window.showInformationMessage(`Claude Code will now keep sessions for ${days} days (cleanupPeriodDays in ~/.claude/settings.json; the previous file is saved as settings.json.bak).`);
    } catch (e) {
      vscode.window.showErrorMessage(`Could not change the setting: ${e.message}`);
    }
  });

  reg('claudeSessions.backupNow', () => {
    const n = runBackup(provider.allSessions());
    vscode.window.showInformationMessage(`Backed up ${n} session${n === 1 ? '' : 's'} to ${backup.BACKUP_DIR}${n ? '' : ' (all backups were up to date)'}.`);
  });

  // Once a day: warn about sessions Claude Code is about to delete that have no backup.
  const warnDue = async () => {
    const today = new Date().toDateString();
    if (context.globalState.get(WARNED_KEY) === today) return;
    const { days } = backup.retention();
    const due = backup.dueForDeletion(provider.allSessions(), days, { hasBackup: (s) => require('fs').existsSync(backup.backupFileFor(s)) });
    if (!due.length) return;
    await context.globalState.update(WARNED_KEY, today);
    const pick = await vscode.window.showWarningMessage(
      `Claude Code will delete ${due.length} session${due.length === 1 ? '' : 's'} within 3 days (it keeps them ${days} days), e.g. "${truncate(due[0].title, 40)}".`,
      'Back Them Up', 'Keep Sessions Longer…');
    if (pick === 'Back Them Up') {
      const n = runBackup(due);
      vscode.window.showInformationMessage(`Backed up ${n} session${n === 1 ? '' : 's'}. They stay in the list after Claude Code deletes them.`);
    }
    if (pick === 'Keep Sessions Longer…') vscode.commands.executeCommand('claudeSessions.keepSessions');
  };

  const tick = () => { runBackup(); warnDue(); };
  const first = setTimeout(tick, 15000);
  const hourly = setInterval(tick, 60 * 60 * 1000);
  context.subscriptions.push({ dispose: () => { clearTimeout(first); clearInterval(hourly); } });
};
