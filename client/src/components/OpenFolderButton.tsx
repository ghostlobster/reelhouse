import React, { useEffect, useState } from 'react';
import { FolderOpen, Copy, Check } from 'lucide-react';
import { FolderInfo } from '../types';

interface OpenFolderButtonProps {
  /** Folder (or file) path as the server sees it */
  path: string;
  /** Also print the host-side path next to the button */
  showPath?: boolean;
  /** Icon-only button, for tight rows */
  iconOnly?: boolean;
  className?: string;
}

/**
 * Opens a server folder in Windows Explorer when the server runs on Windows. Otherwise (e.g. in Docker)
 * it copies the host-side path, mapped through REELHOUSE_HOST_PATHS, to paste into Explorer's address bar.
 */
export const OpenFolderButton: React.FC<OpenFolderButtonProps> = ({ path, showPath, iconOnly, className = '' }) => {
  const [info, setInfo] = useState<FolderInfo | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const trimmed = path.trim();
    setInfo(null);
    if (!trimmed) return;
    let cancelled = false;
    // Debounced: the path may be typed into a field character by character
    const timer = setTimeout(() => {
      fetch(`/api/system/folder-info?${new URLSearchParams({ path: trimmed })}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => !cancelled && setInfo(data))
        .catch(() => {});
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [path]);

  if (!info) return null;

  const displayPath = info.hostPath || info.path;

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(displayPath);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      prompt('Copy this path:', displayPath);
    }
  };

  const handleClick = async () => {
    if (!info.canOpen) return copyPath();
    try {
      const res = await fetch('/api/system/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: info.path }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not open the folder');
    } catch (err: any) {
      alert(err.message || err);
    }
  };

  let label = 'Copy Windows Path';
  let title = `Copy ${displayPath} to paste into Explorer's address bar`;
  let Icon = copied ? Check : Copy;
  if (copied) label = 'Copied';
  if (info.canOpen) {
    label = 'Open in Explorer';
    title = `Open ${displayPath} in Explorer`;
    Icon = FolderOpen;
  }
  if (!info.exists) {
    label = 'Not created yet';
    title = 'This folder is created by the first download';
  }

  return (
    <div className={`flex items-center gap-2 min-w-0 ${className}`}>
      {showPath && (
        <span className="truncate font-mono text-[11px] text-slate-300" title={displayPath}>
          {displayPath}
        </span>
      )}
      <button
        type="button"
        onClick={handleClick}
        disabled={!info.exists}
        title={title}
        className={`shrink-0 flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold transition-colors disabled:opacity-40 ${
          iconOnly ? 'p-1' : 'px-2 py-1'
        }`}
      >
        <Icon className={`w-3.5 h-3.5 ${copied ? 'text-emerald-400' : 'text-amber-400'}`} />
        {!iconOnly && <span>{label}</span>}
      </button>
    </div>
  );
};
