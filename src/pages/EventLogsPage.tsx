import React, { useEffect, useState } from 'react';
import { useLanguage } from '../context/LanguageContext';
import { useNetworkData } from '../context/NetworkDataContext';
import { FileText, Search, Download, Filter, Terminal, FileSpreadsheet } from 'lucide-react';
import { SyslogEntry } from '../types';
import { Pager } from '../components/layout/Pager';
import { buildXlsx, downloadBlob, XLSX_STYLE, XlsxStyle } from '../utils/xlsx';

/** Log lines are short and arrive often, so a page holds more than the Alerts page does (ทก. 2.3.7.4) */
const PAGE_SIZE_OPTIONS = [25, 50, 100];

export const EventLogsPage: React.FC = () => {
  const { t } = useLanguage();
  const { syslogs } = useNetworkData();

  const [search, setSearch] = useState('');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [facilityFilter, setFacilityFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);

  const filteredLogs = syslogs.filter(log => {
    const matchesSearch =
      log.message.toLowerCase().includes(search.toLowerCase()) ||
      log.host.toLowerCase().includes(search.toLowerCase()) ||
      log.ip.includes(search) ||
      log.tag.toLowerCase().includes(search.toLowerCase());
    const matchesSeverity = severityFilter === 'all' || log.severity.toLowerCase() === severityFilter.toLowerCase();
    const matchesFacility = facilityFilter === 'all' || log.facility === facilityFilter;
    return matchesSearch && matchesSeverity && matchesFacility;
  });

  const pageCount = Math.max(1, Math.ceil(filteredLogs.length / pageSize));
  // A new filter, search or page size starts again from page 1
  useEffect(() => {
    setPage(1);
  }, [search, severityFilter, facilityFilter, pageSize]);
  // New lines arrive live and old ones are pruned; never sit on a page that no longer exists
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);
  const firstIndex = (page - 1) * pageSize;
  const pageLogs = filteredLogs.slice(firstIndex, firstIndex + pageSize);

  /** File name stamp in local time, e.g. 2026-12-11_0412 */
  const fileStamp = () => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  };

  const severityCellStyle = (severity: string): XlsxStyle => {
    switch (severity.toLowerCase()) {
      case 'emergency':
      case 'alert':
      case 'critical':
      case 'error':
        return XLSX_STYLE.critical;
      case 'warning':
        return XLSX_STYLE.warning;
      case 'notice':
        return XLSX_STYLE.notice;
      default:
        return XLSX_STYLE.normal;
    }
  };

  // Excel workbook: widths, frozen bold header, AutoFilter, wrapped messages (\u0E17\u0E01. 2.3.7.4)
  const handleExportXlsx = () => {
    const columns = [
      { header: t('timestamp'), width: 20 },
      { header: t('severity'), width: 11 },
      { header: t('facility'), width: 10 },
      { header: 'Host', width: 22 },
      { header: 'IP', width: 16 },
      { header: 'Mnemonic Tag', width: 30 },
      { header: t('logMessage'), width: 90 },
    ];
    const rows = filteredLogs.map(l => [
      { value: l.timestamp },
      { value: l.severity, style: severityCellStyle(l.severity) },
      { value: l.facility },
      { value: l.host },
      { value: l.ip },
      { value: l.tag },
      { value: l.message, style: XLSX_STYLE.wrap },
    ]);
    downloadBlob(buildXlsx('Syslog', columns, rows), `NetMonitor_Syslog_${fileStamp()}.xlsx`);
  };

  const handleExportCsv = () => {
    const header = 'Timestamp,Severity,Facility,Host,IP,Tag,Message\n';
    const rows = filteredLogs
      .map(
        l =>
          `"${l.timestamp}","${l.severity}","${l.facility}","${l.host}","${l.ip}","${l.tag}","${l.message.replace(
            /"/g,
            '""'
          )}"`
      )
      .join('\n');
    // BOM so Excel opens the UTF-8 file with Thai text intact
    const blob = new Blob(['\uFEFF' + header + rows], { type: 'text/csv;charset=utf-8;' });
    downloadBlob(blob, `NetMonitor_Syslog_${fileStamp()}.csv`);
  };

  const getSeverityStyle = (severity: string) => {
    switch (severity.toLowerCase()) {
      case 'emergency':
      case 'alert':
      case 'critical':
        return 'text-rose-500 font-bold';
      case 'error':
        return 'text-rose-600 dark:text-rose-400 font-semibold';
      case 'warning':
        return 'text-amber-600 dark:text-amber-500 font-semibold';
      case 'notice':
        return 'text-cyan-600 dark:text-cyan-400 font-medium';
      case 'info':
      default:
        return 'text-slate-500 dark:text-slate-400';
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <FileText className="w-6 h-6 text-cyan-500" />
            {t('syslogTitle')}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {t('syslogSubtitle')}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={handleExportXlsx}
            className="flex items-center gap-2 whitespace-nowrap px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-xs transition-all"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>{t('exportLogsXlsx')}</span>
          </button>
          <button
            onClick={handleExportCsv}
            className="flex items-center gap-2 whitespace-nowrap px-3.5 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-semibold shadow-xs transition-all border border-slate-200 dark:border-slate-700"
          >
            <Download className="w-3.5 h-3.5 text-cyan-500" />
            <span>{t('exportLogs')}</span>
          </button>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="bg-white dark:bg-slate-900 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col md:flex-row items-center justify-between gap-3 text-xs">
        <div className="relative w-full md:w-80">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('searchLogs')}
            className="w-full bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-cyan-500"
          />
        </div>

        <div className="flex items-center gap-3 w-full md:w-auto">
          {/* Severity */}
          <div className="flex items-center gap-2">
            <span className="text-slate-500 text-[11px] whitespace-nowrap">{t('severity')}:</span>
            <select
              value={severityFilter}
              onChange={e => setSeverityFilter(e.target.value)}
              className="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 focus:outline-none"
            >
              <option value="all">{t('logsAllSeverities')}</option>
              <option value="critical">Critical</option>
              <option value="error">Error</option>
              <option value="warning">Warning</option>
              <option value="notice">Notice</option>
              <option value="info">Info</option>
            </select>
          </div>

          {/* Facility */}
          <div className="flex items-center gap-2">
            <span className="text-slate-500 text-[11px] whitespace-nowrap">{t('facility')}:</span>
            <select
              value={facilityFilter}
              onChange={e => setFacilityFilter(e.target.value)}
              className="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 focus:outline-none font-mono"
            >
              <option value="all">{t('logsAllFacilities')}</option>
              <option value="LOCAL7">LOCAL7</option>
              <option value="AUTH">AUTH</option>
              <option value="SYSTEM">SYSTEM</option>
              <option value="KERNEL">KERNEL</option>
            </select>
          </div>
        </div>
      </div>

      {/* Syslog Stream Table */}
      <div className="bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm dark:shadow-2xl overflow-hidden font-mono text-xs">
        <div className="overflow-x-auto">
          {/* min width: on a narrow window the table scrolls sideways instead of squeezing the message to a few letters */}
          <table className="w-full min-w-[900px] text-left">
            <thead className="bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400 uppercase tracking-wider">
              <tr>
                <th className="py-2.5 px-4 w-44">{t('timestamp')}</th>
                <th className="py-2.5 px-3 w-24">{t('severity')}</th>
                <th className="py-2.5 px-3 w-24">{t('facility')}</th>
                <th className="py-2.5 px-4 w-48">{t('hostIp')}</th>
                <th className="py-2.5 px-4 w-40">Mnemonic Tag</th>
                <th className="py-2.5 px-4 min-w-[280px]">{t('logMessage')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
              {pageLogs.map(log => (
                <tr key={log.id} className="hover:bg-slate-50 dark:hover:bg-slate-900/60 transition-colors">
                  <td className="py-2.5 px-4 text-slate-500 dark:text-slate-400 text-[11px] tabular-nums">{log.timestamp}</td>
                  <td className={`py-2.5 px-3 text-[11px] ${getSeverityStyle(log.severity)}`}>
                    {log.severity}
                  </td>
                  <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400 text-[11px]">{log.facility}</td>
                  <td className="py-2.5 px-4">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">{log.host}</span>
                    <span className="text-slate-400 dark:text-slate-500 text-[10px] block">{log.ip}</span>
                  </td>
                  <td className="py-2.5 px-4 text-cyan-600 dark:text-cyan-400 text-[11px]">{log.tag}</td>
                  <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300 font-sans text-xs break-words">{log.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {filteredLogs.length > PAGE_SIZE_OPTIONS[0] && (
        <Pager
          page={page}
          pageSize={pageSize}
          total={filteredLogs.length}
          onPageChange={setPage}
          pageSizeOptions={PAGE_SIZE_OPTIONS}
          onPageSizeChange={setPageSize}
        />
      )}
    </div>
  );
};
