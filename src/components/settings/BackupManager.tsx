import React, { useEffect, useState } from 'react';
import { useLanguage } from '../../context/LanguageContext';
import { useNetworkData } from '../../context/NetworkDataContext';
import { useAuth } from '../../context/AuthContext';
import { ConfigBackup } from '../../types';
import { Pager } from '../layout/Pager';
import { SshDevicePicker } from './SshDevicePicker';
import { diffConfigLines, foldUnchanged } from '../../utils/config-diff';
import {
  HardDrive,
  Clock,
  Shield,
  RotateCcw,
  Download,
  Trash2,
  Eye,
  Split,
  Play,
  CheckCircle2,
  AlertTriangle,
  Server,
  Search,
  Copy,
  Check,
  X,
  FileCode2,
  Terminal,
  Layers,
} from 'lucide-react';

const BACKUP_PAGE_SIZE = 10;

/** Error codes from POST /api/backups/pull, shown in the selected language */
const SSH_ERROR_KEYS: Record<string, string> = {
  SSH_NO_CONFIG: 'sshErrNoConfig',
  SSH_TIMEOUT: 'sshErrTimeout',
  SSH_REFUSED: 'sshErrRefused',
  SSH_UNREACHABLE: 'sshErrUnreachable',
  SSH_AUTH: 'sshErrAuth',
  SSH_HANDSHAKE: 'sshErrHandshake',
  SSH_NOT_PRIVILEGED: 'sshErrNotPrivileged',
  SSH_DENIED: 'sshErrDenied',
  SSH_CLOSED: 'sshErrClosed',
  SSH_HOSTKEY_CHANGED: 'sshErrHostKey',
  NO_SSH_CREDENTIALS: 'sshErrNoCredentials',
  PULL_IN_PROGRESS: 'sshErrInProgress',
  SSH_UNSUPPORTED: 'sshErrUnsupported',
};

export const BackupManager: React.FC = () => {
  const { t } = useLanguage();
  const {
    devices,
    backups,
    isBackingUp,
    settings,
    deleteBackup,
    restoreBackup,
    runGlobalBackup,
    createBackup,
    pullBackupOverSsh,
  } = useNetworkData();
  const { isAdmin, isEngineer } = useAuth();

  // SSH pull (ทก. 2.3.8.2)
  const [pullDeviceId, setPullDeviceId] = useState('');
  const [pulling, setPulling] = useState(false);
  const [pullError, setPullError] = useState<string | null>(null);
  const pullDevice = devices.find(d => d.id === pullDeviceId);

  const handlePullOverSsh = async () => {
    if (!pullDevice) return;
    setPulling(true);
    setPullError(null);
    const result = await pullBackupOverSsh(pullDevice.id);
    setPulling(false);
    if (!result.success) {
      const key = result.code ? SSH_ERROR_KEYS[result.code] : undefined;
      setPullError(key ? t(key) : result.error ?? t('sshPullFailed'));
      return;
    }
    showNotification(
      `${t('sshPullDone')}: ${pullDevice.name}` + (result.unchanged ? ` · ${t('sshPullUnchanged')}` : '')
    );
  };

  // Search & Filter in Archive
  const [search, setSearch] = useState('');
  const [filterDevice, setFilterDevice] = useState<string>('all');
  const [filterTrigger, setFilterTrigger] = useState<string>('all');

  // Modal States
  const [inspectModalBackup, setInspectModalBackup] = useState<ConfigBackup | null>(null);
  const [diffModalBackup, setDiffModalBackup] = useState<ConfigBackup | null>(null);
  const [diffShowAll, setDiffShowAll] = useState(false);
  // What the backup is compared with: the device's current config, or another backup
  // of the same device (ทก. 2.3.8)
  const [diffAgainstId, setDiffAgainstId] = useState<'current' | string>('current');
  useEffect(() => {
    setDiffShowAll(false);
    setDiffAgainstId('current');
  }, [diffModalBackup]);
  const [restoreConfirmBackup, setRestoreConfirmBackup] = useState<ConfigBackup | null>(null);
  const [deleteConfirmBackup, setDeleteConfirmBackup] = useState<ConfigBackup | null>(null);
  // Deleting a backup is permanent, so the button stays locked until the word is typed
  const [deleteTyped, setDeleteTyped] = useState('');
  const DELETE_WORD = 'DELETE';
  const deleteWordOk = deleteTyped.trim().toUpperCase() === DELETE_WORD;
  const closeDeleteDialog = () => {
    setDeleteConfirmBackup(null);
    setDeleteTyped('');
  };

  // Progress modal for Global Backup
  const [showGlobalProgress, setShowGlobalProgress] = useState(false);
  const [globalProgressPercent, setGlobalProgressPercent] = useState(0);
  const [globalCurrentDevice, setGlobalCurrentDevice] = useState('');
  const [copiedChecksum, setCopiedChecksum] = useState<string | null>(null);
  const [copiedConfig, setCopiedConfig] = useState(false);

  // Notification Banner
  const [actionSuccessMessage, setActionSuccessMessage] = useState<string | null>(null);

  const showNotification = (msg: string) => {
    setActionSuccessMessage(msg);
    setTimeout(() => setActionSuccessMessage(null), 3000);
  };

  // Run Global Backup
  const handleRunGlobalBackup = async () => {
    setShowGlobalProgress(true);
    setGlobalProgressPercent(0);
    setGlobalCurrentDevice(devices[0]?.name || 'Initializing...');

    const res = await runGlobalBackup((pct, devName) => {
      setGlobalProgressPercent(pct);
      setGlobalCurrentDevice(devName);
    });

    setTimeout(() => {
      setShowGlobalProgress(false);
      // `error` on a successful run lists the devices skipped for having no stored config
      showNotification(res.success ? res.error || t('globalBackupSuccess') : res.error || t('globalBackupFailed'));
    }, 800);
  };

  // Restore Backup
  const handleConfirmRestore = async () => {
    if (!restoreConfirmBackup) return;
    const res = await restoreBackup(restoreConfirmBackup.id);
    setRestoreConfirmBackup(null);
    // NetMonitor does not log into devices, so a restore stages the config here and
    // someone still has to apply it on the hardware. Say so rather than implying a push.
    showNotification(res.success ? t('restoreStaged') : res.error || t('restoreFailed'));
  };

  // Delete Backup
  const handleConfirmDelete = async () => {
    if (!deleteConfirmBackup || !deleteWordOk) return;
    if (!isAdmin) {
      alert(t('backupDeleteAdminOnly'));
      return;
    }
    const res = await deleteBackup(deleteConfirmBackup.id);
    closeDeleteDialog();
    showNotification(res.success ? t('backupDeleted') : res.error || t('backupDeleteFailed'));
  };

  // Download Config File
  const handleDownload = (backup: ConfigBackup) => {
    const blob = new Blob([backup.configContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeName = backup.deviceName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeTag = backup.versionTag.replace(/[^a-zA-Z0-9_-]/g, '_');
    link.href = url;
    link.download = `${safeName}_${safeTag}.cfg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Copy Checksum or Content
  const handleCopy = (text: string, isHash: boolean = false) => {
    navigator.clipboard.writeText(text);
    if (isHash) {
      setCopiedChecksum(text);
      setTimeout(() => setCopiedChecksum(null), 2000);
    } else {
      setCopiedConfig(true);
      setTimeout(() => setCopiedConfig(false), 2000);
    }
  };

  // Calculate Health Metrics
  const totalBackupsCount = backups.length;
  const uniqueDeviceIdsBackedUp = new Set(backups.map(b => b.deviceId)).size;
  const totalStorageKb = backups.reduce((acc, b) => acc + (b.sizeKb || 12), 0);
  const lastBackupTimestamp =
    settings.backupPolicy?.lastGlobalBackup || (backups[0] ? backups[0].timestamp : 'N/A');

  // Filtered Archive List
  const filteredBackups = backups.filter(b => {
    const matchesSearch =
      b.deviceName.toLowerCase().includes(search.toLowerCase()) ||
      b.deviceIp.includes(search) ||
      b.versionTag.toLowerCase().includes(search.toLowerCase()) ||
      b.checksumSha256.toLowerCase().includes(search.toLowerCase()) ||
      b.triggeredBy.toLowerCase().includes(search.toLowerCase());

    const matchesDevice = filterDevice === 'all' || b.deviceId === filterDevice;
    const matchesTrigger = filterTrigger === 'all' || b.triggerType === filterTrigger;

    return matchesSearch && matchesDevice && matchesTrigger;
  });

  // 10 per page:  < 1 2 ... 8 >
  const [page, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(filteredBackups.length / BACKUP_PAGE_SIZE));
  useEffect(() => {
    setPage(1);
  }, [search, filterDevice, filterTrigger]);
  // Backups are added/deleted live; never sit on a page that no longer exists
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);
  const pageBackups = filteredBackups.slice((page - 1) * BACKUP_PAGE_SIZE, page * BACKUP_PAGE_SIZE);

  return (
    <div className="space-y-6">
      {/* Toast Notification */}
      {actionSuccessMessage && (
        <div className="p-3.5 rounded-xl bg-emerald-950/80 border border-emerald-700 text-emerald-200 text-xs flex items-center justify-between shadow-lg animate-fadeIn">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            <span className="font-semibold">{actionSuccessMessage}</span>
          </div>
          <button
            onClick={() => setActionSuccessMessage(null)}
            className="text-emerald-400 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Top Banner & Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <HardDrive className="w-5 h-5 text-cyan-500" />
            {t('backupManagerTitle')}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {t('backupManagerSub')}
          </p>
        </div>

        {/* Global Backup Trigger Button */}
        <button
          type="button"
          onClick={handleRunGlobalBackup}
          disabled={isBackingUp || !isAdmin && !isEngineer}
          className="flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold text-xs shadow-md shadow-cyan-600/30 transition-all disabled:opacity-50"
        >
          {isBackingUp ? (
            <>
              <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
              <span>Backing up...</span>
            </>
          ) : (
            <>
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{t('runGlobalBackup')}</span>
            </>
          )}
        </button>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Card 1 */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-cyan-500/10 dark:bg-cyan-500/20 text-cyan-600 dark:text-cyan-400 flex items-center justify-center">
            <FileCode2 className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block font-medium">
              {t('totalBackups')}
            </span>
            <span className="text-xl font-bold text-slate-900 dark:text-white font-mono">
              {totalBackupsCount}
            </span>
          </div>
        </div>

        {/* Card 2 */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/10 dark:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
            <Server className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block font-medium">
              {t('protectedDevices')}
            </span>
            <div className="flex items-center gap-1.5">
              <span className="text-xl font-bold text-slate-900 dark:text-white font-mono">
                {uniqueDeviceIdsBackedUp} / {devices.length}
              </span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold">
                {Math.round((uniqueDeviceIdsBackedUp / Math.max(1, devices.length)) * 100)}%
              </span>
            </div>
          </div>
        </div>

        {/* Card 3 */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center">
            <Clock className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block font-medium">
              {t('lastBackupTime')}
            </span>
            <span className="text-xs font-bold text-slate-900 dark:text-white font-mono truncate block max-w-[140px]">
              {lastBackupTimestamp}
            </span>
          </div>
        </div>

        {/* Card 4 */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-purple-500/10 dark:bg-purple-500/20 text-purple-600 dark:text-purple-400 flex items-center justify-center">
            <Shield className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block font-medium">
              {t('storageUsage')}
            </span>
            <div className="flex items-center gap-1.5">
              <span className="text-xl font-bold text-slate-900 dark:text-white font-mono">
                {(totalStorageKb / 1024).toFixed(2)} MB
              </span>
              <span className="text-[10px] text-slate-400">/ 10 GB</span>
            </div>
          </div>
        </div>
      </div>

      {/* SSH pull (ทก. 2.3.8.2): read show running-config from the device itself */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs p-4">
        <div className="flex flex-col lg:flex-row lg:items-end gap-3">
          <div className="flex-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Terminal className="w-4 h-4 text-cyan-500" />
              {t('sshPullTitle')}
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{t('sshPullSub')}</p>
          </div>
          <SshDevicePicker
            devices={devices}
            value={pullDeviceId}
            onChange={id => {
              setPullDeviceId(id);
              setPullError(null);
            }}
          />
          <button
            type="button"
            onClick={handlePullOverSsh}
            disabled={!pullDeviceId || pulling || (!isAdmin && !isEngineer)}
            className="flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold text-xs disabled:opacity-50"
          >
            {pulling ? (
              <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            {pulling ? t('sshPulling') : t('sshPullButton')}
          </button>
        </div>
        {pullDevice?.lastSshPullAt && (
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-2 font-mono">
            {t('sshLastPull')}: {pullDevice.lastSshPullAt}
            {pullDevice.sshHostKey && ` · host key SHA256:${pullDevice.sshHostKey.slice(0, 16)}…`}
          </p>
        )}
        {pullError && (
          <p className="mt-2 text-[11px] text-rose-600 dark:text-rose-400 flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
            {pullError}
          </p>
        )}
        {devices.length > 0 && !devices.some(d => d.canSsh && d.sshPullSupported !== false) && (
          <p className="mt-2 text-[11px] text-amber-600 dark:text-amber-400">{t('sshPullNoneConfigured')}</p>
        )}
      </div>

      {/* Section 2: Configuration Backup Archive & Repository Table */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        {/* Table Filters Header */}
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Layers className="w-4 h-4 text-cyan-500" />
              <span>{t('backupArchiveTitle')}</span>
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-mono font-semibold">
                {filteredBackups.length} {t('backupSnapshots')}
              </span>
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            {/* Search */}
            <div className="relative min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder={t('backupSearchPlaceholder')}
                className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-slate-900 dark:text-white focus:outline-none"
              />
            </div>

            {/* Filter by device */}
            <select
              value={filterDevice}
              onChange={e => setFilterDevice(e.target.value)}
              className="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-900 dark:text-white focus:outline-none"
            >
              <option value="all">{t('backupAllDevices')}</option>
              {devices.map(d => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.ip})
                </option>
              ))}
            </select>

            {/* Filter by trigger */}
            <select
              value={filterTrigger}
              onChange={e => setFilterTrigger(e.target.value)}
              className="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-900 dark:text-white focus:outline-none"
            >
              <option value="all">{t('triggerAll')}</option>
              <option value="scheduled">{t('triggerScheduled')}</option>
              <option value="manual">{t('triggerManual')}</option>
              <option value="pre-change">{t('triggerPreChange')}</option>
            </select>
          </div>
        </div>

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 font-semibold uppercase tracking-wider text-[10px]">
              <tr>
                <th className="py-3 px-4">{t('backupDeviceAndIp')}</th>
                <th className="py-3 px-3">{t('versionTag')}</th>
                <th className="py-3 px-3">{t('backupTimestamp')}</th>
                <th className="py-3 px-3">{t('fileSize')}</th>
                <th className="py-3 px-3">{t('checksum')}</th>
                <th className="py-3 px-3">{t('triggeredBy')}</th>
                <th className="py-3 px-4 text-right">{t('actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {filteredBackups.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">
                    {t('backupNoMatch')}
                  </td>
                </tr>
              ) : (
                pageBackups.map(bk => (
                  <tr
                    key={bk.id}
                    className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    {/* Device & IP */}
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2.5">
                        <div className="w-7 h-7 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-cyan-600 dark:text-cyan-400">
                          <Server className="w-3.5 h-3.5" />
                        </div>
                        <div>
                          <div className="font-semibold text-slate-900 dark:text-white">
                            {bk.deviceName}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                            {bk.deviceIp}
                          </div>
                        </div>
                      </div>
                    </td>

                    {/* Version & Tag */}
                    <td className="py-3 px-3">
                      <div className="font-medium text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                        <span>{bk.versionTag}</span>
                      </div>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-mono">
                        {bk.format.toUpperCase()}
                      </span>
                    </td>

                    {/* Timestamp */}
                    <td className="py-3 px-3 font-mono text-slate-600 dark:text-slate-300">
                      {bk.timestamp}
                    </td>

                    {/* Size */}
                    <td className="py-3 px-3 font-mono text-slate-600 dark:text-slate-300">
                      {bk.sizeKb} KB
                    </td>

                    {/* Checksum SHA-256 */}
                    <td className="py-3 px-3">
                      <button
                        type="button"
                        onClick={() => handleCopy(bk.checksumSha256, true)}
                        className="flex items-center gap-1 font-mono text-[11px] text-slate-500 dark:text-slate-400 hover:text-cyan-500 dark:hover:text-cyan-400 group"
                        title="Click to copy full SHA-256 hash"
                      >
                        <span>{bk.checksumSha256.slice(0, 10)}...</span>
                        {copiedChecksum === bk.checksumSha256 ? (
                          <Check className="w-3 h-3 text-emerald-500" />
                        ) : (
                          <Copy className="w-3 h-3 opacity-0 group-hover:opacity-100 transition-opacity" />
                        )}
                      </button>
                    </td>

                    {/* Triggered By */}
                    <td className="py-3 px-3">
                      <div className="text-slate-800 dark:text-slate-200 font-medium">
                        {bk.triggeredBy}
                      </div>
                      <span
                        className={`text-[10px] px-1.5 py-0.2 rounded font-semibold ${
                          bk.triggerType === 'scheduled'
                            ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400'
                            : bk.triggerType === 'pre-change'
                            ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400'
                            : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400'
                        }`}
                      >
                        {bk.triggerType === 'scheduled' ? t('triggerScheduledShort') : bk.triggerType === 'pre-change' ? t('triggerPreChange') : t('triggerManual')}
                      </span>
                    </td>

                    {/* Actions */}
                    <td className="py-3 px-4 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {/* View Config */}
                        <button
                          type="button"
                          onClick={() => setInspectModalBackup(bk)}
                          className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-cyan-50 dark:hover:bg-cyan-950/40 text-slate-700 dark:text-slate-300 hover:text-cyan-600 transition-colors"
                          title={t('viewConfig')}
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>

                        {/* Compare Diff */}
                        <button
                          type="button"
                          onClick={() => setDiffModalBackup(bk)}
                          className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-cyan-50 dark:hover:bg-cyan-950/40 text-slate-700 dark:text-slate-300 hover:text-cyan-600 transition-colors"
                          title={t('compareDiff')}
                        >
                          <Split className="w-3.5 h-3.5" />
                        </button>

                        {/* Download .cfg */}
                        <button
                          type="button"
                          onClick={() => handleDownload(bk)}
                          className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-slate-700 dark:text-slate-300 hover:text-emerald-600 transition-colors"
                          title={t('downloadConfig')}
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>

                        {/* Restore to Device */}
                        <button
                          type="button"
                          disabled={!isAdmin && !isEngineer}
                          onClick={() => setRestoreConfirmBackup(bk)}
                          className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-amber-50 dark:hover:bg-amber-950/40 text-slate-700 dark:text-slate-300 hover:text-amber-600 transition-colors disabled:opacity-40"
                          title={t('restoreConfig')}
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                        </button>

                        {/* Delete (Admin only) */}
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => {
                              setDeleteTyped('');
                              setDeleteConfirmBackup(bk);
                            }}
                            className="p-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-900/50 text-rose-600 dark:text-rose-400 hover:text-rose-700 transition-colors"
                            title={t('deleteBackup')}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {filteredBackups.length > BACKUP_PAGE_SIZE && (
          <div className="border-t border-slate-200 dark:border-slate-800 px-4 py-3">
            <Pager page={page} pageSize={BACKUP_PAGE_SIZE} total={filteredBackups.length} onPageChange={setPage} />
          </div>
        )}
      </div>

      {/* MODAL 1: Inspect Config */}
      {inspectModalBackup && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-3xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
            <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white flex items-center justify-between border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <FileCode2 className="w-4 h-4 text-cyan-600 dark:text-cyan-400" />
                <span className="font-bold text-sm">
                  {inspectModalBackup.deviceName} — {inspectModalBackup.versionTag}
                </span>
                <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  [{inspectModalBackup.deviceIp}]
                </span>
              </div>
              <button
                onClick={() => setInspectModalBackup(null)}
                className="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto flex-1 space-y-3">
              <div className="flex items-center justify-between text-xs text-slate-500 font-mono">
                <span>SHA-256: {inspectModalBackup.checksumSha256}</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopy(inspectModalBackup.configContent)}
                    className="flex items-center gap-1 text-cyan-500 hover:underline"
                  >
                    {copiedConfig ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>{t('copiedScript')}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>{t('copyScript')}</span>
                      </>
                    )}
                  </button>
                  <span>•</span>
                  <button
                    type="button"
                    onClick={() => handleDownload(inspectModalBackup)}
                    className="flex items-center gap-1 text-cyan-500 hover:underline"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download .cfg</span>
                  </button>
                </div>
              </div>

              <div className="bg-slate-50 dark:bg-slate-950 p-3 rounded-xl border border-slate-200 dark:border-slate-800 text-emerald-600 dark:text-emerald-400 font-mono text-xs overflow-x-auto max-h-[450px]">
                <pre>{inspectModalBackup.configContent}</pre>
              </div>
            </div>

            <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex justify-end">
              <button
                type="button"
                onClick={() => setInspectModalBackup(null)}
                className="px-4 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: Compare Diff with Running Config */}
      {diffModalBackup && (() => {
        const otherBackups = backups
          .filter(b => b.deviceId === diffModalBackup.deviceId && b.id !== diffModalBackup.id)
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        const againstBackup = otherBackups.find(b => b.id === diffAgainstId) ?? null;
        const backupLabel = (b: ConfigBackup) => `${b.versionTag} · ${b.timestamp}`;
        const pairVars = (text: string) =>
          text.replace('{a}', diffModalBackup.versionTag).replace('{b}', againstBackup?.versionTag ?? '');
        return (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-4xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
            <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white flex items-center justify-between border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Split className="w-4 h-4 text-cyan-600 dark:text-cyan-400" />
                <span className="font-bold text-sm">
                  {againstBackup
                    ? pairVars(t('diffTitlePair'))
                    : t('diffTitle').replace('{version}', diffModalBackup.versionTag)}
                </span>
              </div>
              <button
                onClick={() => setDiffModalBackup(null)}
                className="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto flex-1 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 pb-2 border-b border-slate-200 dark:border-slate-800">
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  {t('diffTargetDevice')}: {diffModalBackup.deviceName} ({diffModalBackup.deviceIp})
                </span>
                <label className="flex items-center gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    [{diffModalBackup.versionTag}] {t('diffAgainst')}
                  </span>
                  <select
                    value={againstBackup ? againstBackup.id : 'current'}
                    onChange={e => {
                      setDiffAgainstId(e.target.value);
                      setDiffShowAll(false);
                    }}
                    className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-800 dark:text-slate-200 max-w-65"
                  >
                    <option value="current">{t('diffAgainstCurrent')}</option>
                    {otherBackups.map(b => (
                      <option key={b.id} value={b.id}>
                        {backupLabel(b)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {againstBackup ? pairVars(t('diffLegendPair')) : t('diffLegend')}
              </p>

              {(() => {
                const dev = devices.find(d => d.id === diffModalBackup.deviceId);
                const diff = diffConfigLines(
                  diffModalBackup.configContent,
                  againstBackup ? againstBackup.configContent : dev?.config || ''
                );
                const rows = diffShowAll ? diff : foldUnchanged(diff);

                const addedCount = diff.filter(d => d.type === 'added').length;
                const removedCount = diff.filter(d => d.type === 'removed').length;
                const identical = addedCount === 0 && removedCount === 0;

                return (
                  <>
                  <div
                    className={`px-3 py-2 rounded-lg text-xs font-semibold border ${
                      identical
                        ? 'bg-slate-100 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                        : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300'
                    }`}
                  >
                    {identical
                      ? againstBackup
                        ? pairVars(t('diffIdenticalPair'))
                        : t('diffIdentical')
                      : (againstBackup ? pairVars(t('diffSummaryPair')) : t('diffSummary'))
                          .replace('{added}', String(addedCount))
                          .replace('{removed}', String(removedCount))}
                  </div>
                  {!identical && (
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => setDiffShowAll(v => !v)}
                        className="text-xs font-semibold text-cyan-700 dark:text-cyan-400 hover:underline"
                      >
                        {diffShowAll ? t('diffShowChanges') : t('diffShowAll')}
                      </button>
                    </div>
                  )}
                  <div className="bg-slate-50 dark:bg-slate-950 p-3 rounded-xl border border-slate-200 dark:border-slate-800 font-mono text-xs overflow-y-auto max-h-[460px] space-y-0.5">
                    {rows.map((item, idx) => item.type === 'skip' ? (
                      <div key={idx} className="px-2 py-1 my-1 text-center text-[11px] text-slate-400 dark:text-slate-500 border-y border-dashed border-slate-200 dark:border-slate-800 select-none">
                        {t('diffHiddenSame').replace('{n}', String(item.count))}
                      </div>
                    ) : (
                      <div
                        key={idx}
                        className={`flex items-start px-2 py-0.5 rounded ${
                          item.type === 'added'
                            ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-l-2 border-emerald-500'
                            : item.type === 'removed'
                            ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-l-2 border-rose-500'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        <span className="w-5 select-none font-bold">
                          {item.type === 'added' ? '+' : item.type === 'removed' ? '-' : ' '}
                        </span>
                        <span className="whitespace-pre-wrap">{item.text}</span>
                      </div>
                    ))}
                  </div>
                  </>
                );
              })()}
            </div>

            <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex justify-end">
              <button
                type="button"
                onClick={() => setDiffModalBackup(null)}
                className="px-4 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold"
              >
                {t('diffClose')}
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* MODAL 3: Confirm Restore */}
      {restoreConfirmBackup && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-amber-500/10 text-amber-500 flex items-center justify-center">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-slate-900 dark:text-white text-sm">
                  {t('confirmRestore')}
                </h3>
                <p className="text-xs text-slate-500">
                  {t('restoreDbOnlyNote')}
                </p>
              </div>
            </div>

            <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs space-y-1 font-mono">
              <div>
                <span className="text-slate-500">Device:</span>{' '}
                <span className="font-bold text-slate-800 dark:text-white">
                  {restoreConfirmBackup.deviceName} ({restoreConfirmBackup.deviceIp})
                </span>
              </div>
              <div>
                <span className="text-slate-500">{t('versionTag')}:</span>{' '}
                <span className="text-cyan-500">{restoreConfirmBackup.versionTag}</span>
              </div>
              <div>
                <span className="text-slate-500">Archived Date:</span>{' '}
                <span>{restoreConfirmBackup.timestamp}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRestoreConfirmBackup(null)}
                className="px-3.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmRestore}
                className="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold shadow-sm"
              >
                Yes, Restore Configuration
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 4: Confirm Delete Backup */}
      {deleteConfirmBackup && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-rose-500/10 text-rose-500 flex items-center justify-center">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-slate-900 dark:text-white text-sm">
                  {t('deleteBackupTitle')}
                </h3>
                <p className="text-xs text-slate-500">{t('deleteBackupConfirm')}</p>
              </div>
            </div>

            <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs space-y-1 font-mono">
              <div>
                <span className="text-slate-500">{t('deleteBackupVersion')}:</span>{' '}
                <span className="font-bold text-slate-800 dark:text-white">
                  {deleteConfirmBackup.versionTag}
                </span>
              </div>
              <div>
                <span className="text-slate-500">{t('deleteBackupDevice')}:</span>{' '}
                <span>
                  {deleteConfirmBackup.deviceName} ({deleteConfirmBackup.deviceIp})
                </span>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="delete-backup-confirm" className="block text-xs text-slate-600 dark:text-slate-300">
                {t('typeToConfirmDelete').split('{word}')[0]}
                <span className="font-mono font-bold text-rose-600 dark:text-rose-400">{DELETE_WORD}</span>
                {t('typeToConfirmDelete').split('{word}')[1]}
              </label>
              <input
                id="delete-backup-confirm"
                type="text"
                autoFocus
                autoComplete="off"
                value={deleteTyped}
                onChange={e => setDeleteTyped(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && deleteWordOk) handleConfirmDelete();
                  if (e.key === 'Escape') closeDeleteDialog();
                }}
                placeholder={DELETE_WORD}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-rose-500/40 focus:border-rose-500"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={closeDeleteDialog}
                className="px-3.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={!deleteWordOk}
                className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold shadow-sm disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-rose-600"
              >
                {t('deleteBackupPermanently')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 5: Global Backup Live Progress */}
      {showGlobalProgress && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-md z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl text-slate-900 dark:text-white space-y-4 text-center">
            <div className="w-12 h-12 rounded-2xl bg-cyan-500/20 text-cyan-600 dark:text-cyan-400 flex items-center justify-center mx-auto animate-pulse">
              <Terminal className="w-6 h-6" />
            </div>

            <div>
              <h3 className="font-bold text-base">{t('globalBackupRunning')}</h3>
            </div>

            {/* Progress Bar */}
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs font-mono text-cyan-600 dark:text-cyan-400">
                <span>{globalCurrentDevice}</span>
                <span>{globalProgressPercent}%</span>
              </div>
              <div className="w-full h-2.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-cyan-500 to-blue-500 rounded-full transition-all duration-300"
                  style={{ width: `${globalProgressPercent}%` }}
                ></div>
              </div>
            </div>

            <div className="text-[11px] text-slate-500 font-mono">
              Executing `show running-config` • Computing SHA-256 Checksums
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
