import React, { useState, useEffect, useRef } from 'react';
import { Header } from './components/Header';
import { MetricsDashboard } from './components/MetricsDashboard';
import { FileBrowser } from './components/FileBrowser';
import { FilePreviewModal } from './components/FilePreviewModal';
import { SourceConfigModal } from './components/SourceConfigModal';
import { DownloadsDrawer } from './components/DownloadsDrawer';
import { OnPremSyncManager } from './components/OnPremSyncManager';
import { SourceSettings } from './components/SourceSettings';
import { DateRangeDownloadModal } from './components/DateRangeDownloadModal';
import { DownloadHistoryView } from './components/DownloadHistoryView';
import { DownloadLocationModal } from './components/DownloadLocationModal';
import { StorageSource, StorageFile, ScanMetrics, DownloadTask, DownloadQueueState } from './types';
import { Sparkles, PlusCircle, CalendarRange, X } from 'lucide-react';
import {
  DateRangeSelection,
  NO_DATE_RANGE,
  loadDateRange,
  saveDateRange,
  isDateRangeActive,
  dateRangeParams,
  formatDateRangeLabel,
} from './utils/dateRange';
import { formatDate } from './utils/formatters';
import { apiUrl } from './utils/api';

interface DownloadAction {
  actionTitle: string;
  itemDetails?: string;
  fileCount?: number;
  totalSize?: number;
  execute: (destinationDir: string) => Promise<void>;
}

interface PendingDownload extends DownloadAction {
  /** Resolves the promise returned by ensureDownloadLocation; only the first call counts */
  settle: (started: boolean) => void;
}

export const App: React.FC = () => {
  const [sources, setSources] = useState<StorageSource[]>([]);
  const [activeSource, setActiveSource] = useState<StorageSource | null>(null);
  const [activeTab, setActiveTab] = useState<'metrics' | 'files' | 'sync' | 'history' | 'settings'>('metrics');

  // Metrics
  const [metrics, setMetrics] = useState<ScanMetrics | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(false);

  // Files
  const [files, setFiles] = useState<StorageFile[]>([]);
  const [totalFiles, setTotalFiles] = useState(0);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState('key');
  const [sortOrder, setSortOrder] = useState<'ASC' | 'DESC'>('ASC');
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 50;

  // Modified-date range shared by browsing and downloads; survives tab switches and reloads
  const [dateRange, setDateRange] = useState<DateRangeSelection>(loadDateRange);
  const updateDateRange = (range: DateRangeSelection) => {
    setDateRange(range);
    saveDateRange(range);
    setCurrentPage(1);
  };
  const rangeActive = isDateRangeActive(dateRange);
  const rangeLabel = rangeActive ? formatDateRangeLabel(dateRange, formatDate) : '';

  // Active Downloads & Scans
  const [activeDownloads, setActiveDownloads] = useState<DownloadTask[]>([]);
  const [queueState, setQueueState] = useState<DownloadQueueState>({ paused: false, queued: 0, active: 0 });
  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<{
    scannedFiles: number;
    totalVideoDuration: number;
    currentKey?: string;
  }>();

  // Modals
  const [previewFile, setPreviewFile] = useState<StorageFile | null>(null);
  const [isAddSourceModalOpen, setIsAddSourceModalOpen] = useState(false);
  const [isDownloadsDrawerOpen, setIsDownloadsDrawerOpen] = useState(false);
  const [isDateRangeModalOpen, setIsDateRangeModalOpen] = useState(false);

  // Local Download Location Confirmation Modal (open while a download awaits a location)
  const [pendingDownload, setPendingDownload] = useState<PendingDownload | null>(null);

  // Load Sources
  const fetchSources = async () => {
    try {
      const res = await fetch('/api/sources');
      const data: StorageSource[] = await res.json();
      setSources(data);
      if (data.length > 0) {
        if (!activeSource || !data.some((s) => s.id === activeSource.id)) {
          setActiveSource(data[0]);
        } else {
          const current = data.find((s) => s.id === activeSource.id);
          if (current) setActiveSource(current);
        }
      } else {
        setActiveSource(null);
      }
    } catch (err) {
      console.error('Failed to fetch sources:', err);
    }
  };

  useEffect(() => {
    fetchSources();
  }, []);

  // Fetch Metrics for active source
  const fetchMetrics = async (sourceId: string) => {
    setLoadingMetrics(true);
    try {
      const res = await fetch(`/api/sources/${encodeURIComponent(sourceId)}/metrics`);
      if (res.ok) {
        const data = await res.json();
        setMetrics(data);
      } else {
        setMetrics(null);
      }
    } catch (err) {
      console.error('Failed to fetch metrics:', err);
      setMetrics(null);
    } finally {
      setLoadingMetrics(false);
    }
  };

  // Fetch Files for active source
  const fetchFiles = async (sourceId: string) => {
    try {
      const params = new URLSearchParams({
        category: categoryFilter,
        search: searchQuery,
        sortBy,
        sortOrder,
        limit: pageSize.toString(),
        offset: ((currentPage - 1) * pageSize).toString(),
      });
      for (const [name, value] of Object.entries(dateRangeParams(dateRange))) params.append(name, String(value));

      const res = await fetch(apiUrl(`/api/sources/${encodeURIComponent(sourceId)}/files`, params));
      if (res.ok) {
        const data = await res.json();
        setFiles(data.files);
        setTotalFiles(data.total);
      }
    } catch (err) {
      console.error('Failed to fetch files:', err);
    }
  };

  // Fetch Downloads
  const fetchDownloads = async () => {
    try {
      const [tasksRes, queueRes] = await Promise.all([fetch('/api/downloads'), fetch('/api/downloads/queue')]);
      if (tasksRes.ok) setActiveDownloads(await tasksRes.json());
      if (queueRes.ok) setQueueState(await queueRes.json());
    } catch {}
  };

  useEffect(() => {
    if (activeSource) {
      fetchMetrics(activeSource.id);
      fetchFiles(activeSource.id);
    } else {
      setMetrics(null);
      setFiles([]);
      setTotalFiles(0);
    }
  }, [activeSource]);

  useEffect(() => {
    if (activeSource) {
      fetchFiles(activeSource.id);
    }
  }, [categoryFilter, searchQuery, sortBy, sortOrder, currentPage, dateRange]);

  useEffect(() => {
    fetchDownloads();
  }, []);

  // WebSocket for Real-time Scanner & Download events
  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    let ws: WebSocket;

    try {
      ws = new WebSocket(wsUrl);

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload.type === 'scan:progress') {
            const data = payload.data;
            if (data.status === 'scanning') {
              setIsScanning(true);
              setScanProgress({
                scannedFiles: data.scannedFiles,
                totalVideoDuration: data.totalVideoDuration,
                currentKey: data.currentKey,
              });
            } else if (data.status === 'completed' || data.status === 'failed') {
              setIsScanning(false);
              fetchSources();
              if (activeSource && activeSource.id === data.sourceId) {
                fetchMetrics(data.sourceId);
                fetchFiles(data.sourceId);
              }
            }
          } else if (payload.type === 'download:queue') {
            setQueueState(payload.data);
          } else if (payload.type === 'download:progress') {
            const d = payload.data;
            setActiveDownloads((prev) => {
              const idx = prev.findIndex((t) => t.id === d.taskId);
              if (idx !== -1) {
                const updated = [...prev];
                updated[idx] = {
                  ...updated[idx],
                  bytesDownloaded: d.bytesDownloaded,
                  speedBps: d.speedBps,
                  status: d.status,
                };
                return updated;
              }
              // Newly queued tasks arrive through fetchDownloads; only add ones that started running
              if (d.status === 'queued') return prev;
              const now = Date.now();
              const task: DownloadTask = {
                id: d.taskId,
                batchId: d.batchId,
                sourceId: d.sourceId,
                fileKey: d.fileKey,
                destinationPath: '',
                size: d.totalSize,
                bytesDownloaded: d.bytesDownloaded,
                speedBps: d.speedBps,
                status: d.status,
                error: d.error,
                createdAt: now,
                updatedAt: now,
              };
              return [task, ...prev];
            });

            if (d.status === 'completed') {
              if (activeSource && activeSource.id === d.sourceId) {
                fetchMetrics(d.sourceId);
                fetchFiles(d.sourceId);
              }
            }
          }
        } catch {}
      };
    } catch {}

    return () => {
      if (ws) ws.close();
    };
  }, [activeSource]);

  // Actions
  // Quick scan lists files only; deep scan also reads video/audio length from each new or changed file
  const handleTriggerScan = async (deep: boolean) => {
    if (!activeSource) return;
    setIsScanning(true);
    try {
      await fetch(`/api/sources/${encodeURIComponent(activeSource.id)}/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deepMediaScan: deep }),
      });
    } catch (err) {
      console.error('Scan trigger error:', err);
      setIsScanning(false);
    }
  };

  /**
   * Run a download action in the source's default folder, or ask for a folder first.
   * Resolves true once the download is enqueued, or false if the location prompt is dismissed;
   * rejects only when enqueueing into the default folder fails.
   */
  const ensureDownloadLocation = async (action: DownloadAction): Promise<boolean> => {
    if (!activeSource) return false;
    const localPath = activeSource.localPath?.trim();
    if (localPath) {
      await action.execute(localPath);
      return true;
    }

    return new Promise((resolve) => setPendingDownload({ ...action, settle: resolve }));
  };

  // Errors propagate to the location modal, which keeps the pending action so the user can retry
  const handleConfirmLocation = async (destinationDir: string, saveAsDefault: boolean) => {
    if (!pendingDownload) return;
    if (saveAsDefault) {
      await handleUpdateSource({ localPath: destinationDir });
    }
    await pendingDownload.execute(destinationDir);
    pendingDownload.settle(true);
  };

  const handleCloseLocationModal = () => {
    pendingDownload?.settle(false);
    setPendingDownload(null);
  };

  const reportDownloadError = (err: any) => alert('Download error: ' + (err?.message || err));

  /**
   * POST a download request, then surface the queue (or explain why nothing was queued).
   */
  const postDownload = async (url: string, body: object, failureMessage: string) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || failureMessage);
    }

    const queued: number = data.task ? 1 : data.tasks?.length ?? data.tasksCount ?? 0;
    if (queued === 0) {
      alert('Nothing to download: all matching files are already synced locally.');
    } else {
      setIsDownloadsDrawerOpen(true);
    }
    fetchDownloads();
    return data;
  };

  const handleDownloadFile = (file: StorageFile) => {
    if (!activeSource) return;
    ensureDownloadLocation({
      actionTitle: 'Download Single File',
      itemDetails: file.key,
      fileCount: 1,
      totalSize: file.size,
      execute: async (destinationDir) => {
        await postDownload(
          '/api/downloads',
          { sourceId: activeSource.id, key: file.key, destinationDir },
          'Failed to enqueue file download'
        );
      },
    }).catch(reportDownloadError);
  };

  const handleBatchDownload = (batchFiles: StorageFile[]) => {
    if (!activeSource || batchFiles.length === 0) return;
    const totalSize = batchFiles.reduce((acc, f) => acc + f.size, 0);
    ensureDownloadLocation({
      actionTitle: `Batch Download (${batchFiles.length} files)`,
      itemDetails: `${batchFiles.length} file(s) selected`,
      fileCount: batchFiles.length,
      totalSize,
      execute: async (destinationDir) => {
        await postDownload(
          '/api/downloads',
          { sourceId: activeSource.id, keys: batchFiles.map((f) => f.key), destinationDir },
          'Failed to enqueue batch download'
        );
      },
    }).catch(reportDownloadError);
  };

  const handleDownloadMissing = () => {
    if (!activeSource) return;
    // The metrics totals cover every date, so they don't apply while a date range is active
    const missingCount = rangeActive ? undefined : metrics?.onPremSync?.missingLocalCount;
    const missingSize = rangeActive ? undefined : metrics?.onPremSync?.missingLocalSize;
    let itemDetails = 'Syncing missing files';
    if (rangeActive) itemDetails = `Missing files modified ${rangeLabel}`;
    else if (missingCount !== undefined) itemDetails = `Syncing ${missingCount} missing file(s)`;
    ensureDownloadLocation({
      actionTitle: 'Sync Missing Files to Local Box',
      itemDetails,
      fileCount: missingCount,
      totalSize: missingSize,
      execute: async (destinationDir) => {
        await postDownload(
          '/api/downloads/missing',
          { sourceId: activeSource.id, destinationDir, ...dateRangeParams(dateRange) },
          'Failed to sync missing files'
        );
      },
    }).catch(reportDownloadError);
  };

  // Awaited by HierarchyExplorer, which shows its own spinner and error alert
  const handleDownloadFolder = async (folderPrefix: string) => {
    if (!activeSource) return;
    const rangeSuffix = rangeActive ? ` • modified ${rangeLabel}` : '';
    await ensureDownloadLocation({
      actionTitle: `Download Folder: "${folderPrefix || 'Root'}"`,
      itemDetails: `Folder prefix: ${folderPrefix}${rangeSuffix}`,
      execute: async (destinationDir) => {
        await postDownload(
          `/api/sources/${encodeURIComponent(activeSource.id)}/download-folder`,
          { folderPrefix, onlyMissing: true, destinationDir, ...dateRangeParams(dateRange) },
          'Failed to download folder'
        );
      },
    });
  };

  const handleCancelTask = async (taskId: string) => {
    try {
      await fetch(`/api/downloads/${taskId}/cancel`, { method: 'POST' });
      fetchDownloads();
    } catch {}
  };

  const postQueueAction = async (action: 'pause' | 'resume' | 'clear') => {
    try {
      const res = await fetch(`/api/downloads/queue/${action}`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Failed to ${action} the queue`);
      setQueueState({ paused: data.paused, queued: data.queued, active: data.active });
    } catch (err: any) {
      alert(err.message || err);
    }
    await fetchDownloads();
  };

  const handleClearQueue = () => {
    const pending = queueState.queued + queueState.active;
    const message = pending > 0
      ? `Cancel all ${pending} unfinished download(s)? Running transfers stop and their partial files are removed.`
      : 'Cancel all unfinished downloads?';
    if (confirm(message)) void postQueueAction('clear');
  };

  const handleSeedDemo = async () => {
    try {
      const res = await fetch('/api/demo/seed', { method: 'POST' });
      const data = await res.json();
      if (data.source) {
        await fetchSources();
        setActiveSource(data.source);
        fetchMetrics(data.source.id);
        fetchFiles(data.source.id);
      }
    } catch (err) {
      alert('Seed error: ' + err);
    }
  };

  const handleSaveSource = async (sourceData: Partial<StorageSource>) => {
    const res = await fetch('/api/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sourceData),
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'Failed to create source');
    }
    const created = await res.json();
    await fetchSources();
    setActiveSource(created);
  };

  const handleUpdateSource = async (updatedData: Partial<StorageSource>) => {
    if (!activeSource) return;
    const res = await fetch(`/api/sources/${encodeURIComponent(activeSource.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updatedData),
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'Failed to update source');
    }
    const updated = await res.json();
    await fetchSources();
    setActiveSource(updated);
  };

  const handleDeleteSource = async (sourceId: string) => {
    await fetch(`/api/sources/${encodeURIComponent(sourceId)}`, { method: 'DELETE' });
    await fetchSources();
  };

  const handleStartRangeDownload = async (params: {
    startDate?: number;
    endDate?: number;
    onlyMissing: boolean;
    updateCheckpoint: boolean;
  }): Promise<boolean> => {
    if (!activeSource) return false;
    // Awaited by DateRangeDownloadModal, which reports errors and closes itself once started
    return ensureDownloadLocation({
      actionTitle: 'Date Range Download',
      itemDetails: 'Selected date range download batch',
      execute: async (destinationDir) => {
        await postDownload(
          `/api/sources/${encodeURIComponent(activeSource.id)}/download-range`,
          { ...params, destinationDir },
          'Failed to start range download'
        );
        await fetchSources();
      },
    });
  };

  const handleUpdateCheckpoint = async (timestamp: number | null) => {
    if (!activeSource) return;
    const res = await fetch(`/api/sources/${encodeURIComponent(activeSource.id)}/checkpoint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timestamp }),
    });
    if (res.ok) {
      await fetchSources();
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans">
      {/* Header */}
      <Header
        sources={sources}
        activeSource={activeSource}
        onSelectSource={setActiveSource}
        onOpenAddModal={() => setIsAddSourceModalOpen(true)}
        onOpenDownloadsDrawer={() => setIsDownloadsDrawerOpen(true)}
        onOpenDateRangeModal={() => setIsDateRangeModalOpen(true)}
        onTriggerScan={handleTriggerScan}
        onDownloadMissing={handleDownloadMissing}
        onSeedDemo={handleSeedDemo}
        isScanning={isScanning}
        scanProgress={scanProgress}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        activeDownloads={activeDownloads}
        queueState={queueState}
      />

      {/* Main Content Area */}
      <main className="flex-1 max-w-[1600px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {sources.length === 0 ? (
          /* Empty State */
          <div className="py-20 text-center max-w-md mx-auto space-y-6">
            <div className="w-16 h-16 rounded-3xl bg-cyan-500/10 border border-cyan-500/20 mx-auto flex items-center justify-center text-cyan-400 shadow-xl shadow-cyan-500/10">
              <PlusCircle className="w-8 h-8" />
            </div>
            <div>
              <h2 className="text-xl font-extrabold text-white">No Storage Sources Configured</h2>
              <p className="text-xs text-slate-400 mt-2">
                Connect your AWS S3, Cloudflare R2, MinIO self-hosted, or KeyCDN bucket to inspect
                metrics, video play times, and mirror files to your on-premise box.
              </p>
            </div>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
              <button
                onClick={() => setIsAddSourceModalOpen(true)}
                className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs shadow-lg shadow-cyan-500/25 transition-all"
              >
                Add Your First Source
              </button>
              <button
                onClick={handleSeedDemo}
                className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-indigo-300 border border-indigo-500/30 font-semibold text-xs flex items-center justify-center gap-2 transition-all"
              >
                <Sparkles className="w-4 h-4 text-indigo-400" />
                <span>Load Demo CDN Library</span>
              </button>
            </div>
          </div>
        ) : !activeSource ? (
          <div className="py-12 text-center text-slate-500">Select a source above</div>
        ) : (
          <div>
            {/* Active date range: applies on every tab until cleared */}
            {rangeActive && (
              <div className="mb-4 flex flex-wrap items-center gap-2 px-3.5 py-2 rounded-xl bg-indigo-950/30 border border-indigo-500/30 text-xs">
                <CalendarRange className="w-4 h-4 text-indigo-400 shrink-0" />
                <span className="font-semibold text-indigo-200">Date range:</span>
                <span className="font-mono text-slate-200">{rangeLabel}</span>
                <span className="text-slate-400">
                  applies to browsing, folder downloads, Sync Missing and Date Range Download
                </span>
                <button
                  onClick={() => updateDateRange(NO_DATE_RANGE)}
                  className="ml-auto flex items-center gap-1 px-2 py-0.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-slate-800 transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Clear</span>
                </button>
              </div>
            )}

            {/* TAB: METRICS */}
            {activeTab === 'metrics' && (
              <div>
                {metrics ? (
                  <MetricsDashboard
                    metrics={metrics}
                    onPreviewFile={setPreviewFile}
                    onDownloadFile={handleDownloadFile}
                  />
                ) : (
                  <div className="py-16 text-center space-y-4 bg-slate-900/40 rounded-2xl border border-slate-800">
                    <div className="text-sm text-slate-400">
                      This source hasn't been scanned yet.
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-3">
                      <button
                        onClick={() => handleTriggerScan(false)}
                        className="px-5 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-bold shadow-md transition-all"
                      >
                        Run Quick Scan
                      </button>
                      <button
                        onClick={() => handleTriggerScan(true)}
                        className="px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-semibold transition-all"
                      >
                        Deep Scan (with video lengths)
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Quick scan lists files, sizes and dates. Deep scan also measures each video, which is slower over FTP.
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* TAB: FILE BROWSER */}
            {activeTab === 'files' && (
              <FileBrowser
                source={activeSource}
                files={files}
                totalFiles={totalFiles}
                categoryFilter={categoryFilter}
                setCategoryFilter={setCategoryFilter}
                searchQuery={searchQuery}
                setSearchQuery={setSearchQuery}
                dateRange={dateRange}
                onDateRangeChange={updateDateRange}
                sortBy={sortBy}
                setSortBy={setSortBy}
                sortOrder={sortOrder}
                setSortOrder={setSortOrder}
                currentPage={currentPage}
                setCurrentPage={setCurrentPage}
                pageSize={pageSize}
                onPreviewFile={setPreviewFile}
                onDownloadFile={handleDownloadFile}
                onBatchDownload={handleBatchDownload}
                onDownloadFolder={handleDownloadFolder}
              />
            )}

            {/* TAB: ON-PREM SYNC */}
            {activeTab === 'sync' && (
              <OnPremSyncManager
                source={activeSource}
                metrics={metrics}
                onDownloadMissing={handleDownloadMissing}
                onTriggerScan={() => handleTriggerScan(false)}
                onPreviewFile={setPreviewFile}
              />
            )}

            {/* TAB: HISTORY */}
            {activeTab === 'history' && (
              <DownloadHistoryView
                source={activeSource}
                onOpenDateRangeModal={() => setIsDateRangeModalOpen(true)}
                onUpdateCheckpoint={handleUpdateCheckpoint}
              />
            )}

            {/* TAB: SETTINGS */}
            {activeTab === 'settings' && (
              <SourceSettings
                key={activeSource.id}
                source={activeSource}
                onUpdateSource={handleUpdateSource}
                onDeleteSource={handleDeleteSource}
              />
            )}
          </div>
        )}
      </main>

      {/* File Preview Modal */}
      {previewFile && activeSource && (
        <FilePreviewModal
          file={previewFile}
          source={activeSource}
          onClose={() => setPreviewFile(null)}
          onDownload={handleDownloadFile}
        />
      )}

      {/* Date Range Download Modal */}
      {isDateRangeModalOpen && activeSource && (
        <DateRangeDownloadModal
          isOpen={isDateRangeModalOpen}
          source={activeSource}
          onClose={() => setIsDateRangeModalOpen(false)}
          onStartDownload={handleStartRangeDownload}
          initialRange={dateRange}
          onRangeChange={updateDateRange}
        />
      )}

      {/* Local Download Location Confirmation Modal */}
      {pendingDownload && activeSource && (
        <DownloadLocationModal
          isOpen
          source={activeSource}
          actionTitle={pendingDownload.actionTitle}
          itemDetails={pendingDownload.itemDetails}
          fileCount={pendingDownload.fileCount}
          totalSize={pendingDownload.totalSize}
          onConfirm={handleConfirmLocation}
          onClose={handleCloseLocationModal}
        />
      )}

      {/* Source Configuration Modal */}
      <SourceConfigModal
        isOpen={isAddSourceModalOpen}
        onClose={() => setIsAddSourceModalOpen(false)}
        onSave={handleSaveSource}
      />

      {/* Active Downloads Drawer */}
      <DownloadsDrawer
        isOpen={isDownloadsDrawerOpen}
        onClose={() => setIsDownloadsDrawerOpen(false)}
        tasks={activeDownloads}
        queueState={queueState}
        downloadFolder={activeSource?.localPath}
        onCancelTask={handleCancelTask}
        onPauseQueue={() => void postQueueAction('pause')}
        onResumeQueue={() => void postQueueAction('resume')}
        onClearQueue={handleClearQueue}
      />
    </div>
  );
};
export default App;
