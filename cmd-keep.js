// Keeping sessions: Claude Code's retention setting, this extension's backups, and a warning before deletion.
const vscode = require('vscode');
const backup = require('./backup');
const { truncate } = require('./sessions');

const WARNED_KEY = 'claudeSessions.deletionWarnedOn';

module.exports = function register(app) {
  const { context, provider, view, reg, patchMarks, many } = app;
  const { sessionsFrom } = require('./ui');
  const cfg = () => vscode.workspace.getConfiguration('claudeSessions');
  const isKept = (s, m) => (m[s.id] && m[s.id].pinned) || !!provider.followups()[s.id];

  // Back up sessions per the claudeSessions.backup setting (or the given list). Returns how many were copied.
  const runBackup = (list) => {
    const mode = cfg().get('backup', 'off');
    const m = provider.marks();
    const chosen = list || provider.allSessions().filter((s) => mode === 'all' || (m[s.id] && m[s.id].keep) || (mode === 'pinned' && isKept(s, m)));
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

  // Per session: keep it even after Claude Code's retention period (backed up now and whenever it changes).
  reg('claudeSessions.keepSession', async (arg, sel) => {
    const list = sessionsFrom(arg, sel, provider, view);
    if (!list.length) return;
    await patchMarks(list, { keep: true });
    runBackup(list);
    vscode.window.showInformationMessage(`${many(list)} will be kept after Claude Code's cleanup: backed up now, and again whenever ${list.length === 1 ? 'it changes' : 'they change'}.`);
  });
  reg('claudeSessions.unkeepSession', async (arg, sel) => {
    await patchMarks(sessionsFrom(arg, sel, provider, view), { keep: false });
  });

  reg('claudeSessions.backupNow', () => {
    const n = runBackup(provider.allSessions());
    vscode.window.showInformationMessage(`Backed up ${n} session${n === 1 ? '' : 's'} to ${backup.BACKUP_DIR}${n ? '' : ' (all backups were up to date)'}.`);
  });

  const dueSoon = () => backup.dueForDeletion(provider.allSessions(), backup.retention().days, { hasBackup: (s) => require('fs').existsSync(backup.backupFileFor(s)) });

  // With claudeSessions.archiveExpiringSessions on: sessions about to be deleted are kept and moved to the Archive.
  const archiveExpiring = async () => {
    if (!cfg().get('archiveExpiringSessions', false)) return 0;
    const due = dueSoon();
    if (!due.length) return 0;
    await patchMarks(due, { keep: true, archivedAt: Date.now(), pinned: false });
    runBackup(due);
    vscode.window.setStatusBarMessage(`Archived ${many(due)} before Claude Code's cleanup`, 6000);
    return due.length;
  };

  // Once a day: warn about sessions Claude Code is about to delete that aren't kept.
  const warnDue = async () => {
    if (cfg().get('archiveExpiringSessions', false)) return; // handled automatically
    const today = new Date().toDateString();
    if (context.globalState.get(WARNED_KEY) === today) return;
    const { days } = backup.retention();
    const due = dueSoon();
    if (!due.length) return;
    await context.globalState.update(WARNED_KEY, today);
    const pick = await vscode.window.showWarningMessage(
      `Claude Code will delete ${due.length} session${due.length === 1 ? '' : 's'} within 3 days (it keeps them ${days} days), e.g. "${truncate(due[0].title, 40)}".`,
      'Keep Them', 'Archive Automatically', 'Keep Sessions Longer…');
    if (pick === 'Keep Them') vscode.commands.executeCommand('claudeSessions.keepSession', { s: due[0] }, due.map((s) => ({ kind: 'session', s })));
    if (pick === 'Keep Sessions Longer…') vscode.commands.executeCommand('claudeSessions.keepSessions');
    if (pick === 'Archive Automatically') {
      await cfg().update('archiveExpiringSessions', true, vscode.ConfigurationTarget.Global);
      await archiveExpiring();
    }
  };

  const tick = async () => { await archiveExpiring(); runBackup(); warnDue(); };
  const first = setTimeout(tick, 15000);
  const hourly = setInterval(tick, 60 * 60 * 1000);
  context.subscriptions.push({ dispose: () => { clearTimeout(first); clearInterval(hourly); } });
};
