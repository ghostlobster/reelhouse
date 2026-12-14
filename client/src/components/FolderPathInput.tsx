import React, { useState } from 'react';
import { Folder, FolderOpen, ArrowUp, Star, Check, Loader2, AlertTriangle, X } from 'lucide-react';
import { FolderBrowseResponse } from '../types';
import { OpenFolderButton } from './OpenFolderButton';

interface FolderPathInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
}

/**
 * Text input for a folder on the server's disk, with a Browse panel that lists
 * quick-access locations and lets the user click through subfolders.
 */
export const FolderPathInput: React.FC<FolderPathInputProps> = ({ value, onChange, placeholder, autoFocus }) => {
  const [isBrowsing, setIsBrowsing] = useState(false);
  const [listing, setListing] = useState<FolderBrowseResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = async (dir?: string) => {
    setLoading(true);
    setError(null);
    try {
      const params = dir ? `?${new URLSearchParams({ path: dir })}` : '';
      const res = await fetch(`/api/system/browse${params}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not open folder');
      setListing(data);
    } catch (err: any) {
      setError(err.message || 'Could not open folder');
      // Keep showing the quick-access list so the user can go somewhere that exists
      if (!listing && dir) await browse();
    } finally {
      setLoading(false);
    }
  };

  const openBrowser = () => {
    setIsBrowsing(true);
    browse(value.trim() || undefined);
  };

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoFocus={autoFocus}
          className="flex-1 min-w-0 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:ring-2 focus:ring-cyan-500/50 font-mono"
        />
        <button
          type="button"
          onClick={() => (isBrowsing ? setIsBrowsing(false) : openBrowser())}
          className="shrink-0 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-colors"
          title="Browse folders on this server"
        >
          <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
          <span>{isBrowsing ? 'Close' : 'Browse'}</span>
        </button>
      </div>

      {isBrowsing && (
        <div className="rounded-xl border border-slate-800 bg-slate-950/80 overflow-hidden">
          {/* Quick access */}
          {listing && listing.quickAccess.length > 0 && (
            <div className="flex flex-wrap gap-1.5 p-2.5 border-b border-slate-800">
              {listing.quickAccess.map((q) => (
                <button
                  key={q.path}
                  type="button"
                  onClick={() => browse(q.path)}
                  title={q.path}
                  className={`text-[11px] px-2 py-1 rounded-lg border flex items-center gap-1 transition-colors max-w-[180px] ${
                    listing.path === q.path
                      ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                      : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-600'
                  }`}
                >
                  <Star className="w-3 h-3 text-amber-400 shrink-0" />
                  <span className="truncate">{q.label}</span>
                </button>
              ))}
            </div>
          )}

          {/* Current folder */}
          <div className="flex items-center gap-2 px-2.5 py-2 border-b border-slate-800 bg-slate-900/60">
            <button
              type="button"
              disabled={!listing?.parent || loading}
              onClick={() => listing?.parent && browse(listing.parent)}
              className="p-1 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-30 transition-colors"
              title="Up one level"
            >
              <ArrowUp className="w-3.5 h-3.5" />
            </button>
            <span
              className="flex-1 min-w-0 truncate font-mono text-[11px] text-slate-300"
              title={listing?.hostPath && listing.hostPath !== listing.path ? `${listing.path}\n= ${listing.hostPath}` : listing?.path}
            >
              {listing?.path || '…'}
            </span>
            {listing && <OpenFolderButton path={listing.path} iconOnly />}
            {loading && <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin shrink-0" />}
            <button
              type="button"
              disabled={!listing}
              onClick={() => {
                if (!listing) return;
                onChange(listing.path);
                setIsBrowsing(false);
              }}
              className="shrink-0 px-2.5 py-1 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-[11px] font-bold flex items-center gap-1 disabled:opacity-50 transition-colors"
            >
              <Check className="w-3 h-3" />
              <span>Use This Folder</span>
            </button>
          </div>

          {error && (
            <div className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] text-rose-400 border-b border-slate-800">
              <AlertTriangle className="w-3 h-3 shrink-0" />
              <span className="flex-1 truncate">{error}</span>
              <button type="button" onClick={() => setError(null)} className="text-slate-500 hover:text-slate-300">
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Subfolders */}
          <div className="max-h-52 overflow-y-auto py-1">
            {listing && listing.folders.length === 0 && (
              <div className="px-3 py-3 text-[11px] text-slate-500 text-center">No subfolders here.</div>
            )}
            {listing?.folders.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => browse(f.path)}
                className="w-full text-left px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800/70 flex items-center gap-2 transition-colors"
              >
                <Folder className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                <span className="truncate font-mono">{f.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
