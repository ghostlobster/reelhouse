import { apiUrl } from './api';

/**
 * Replace characters that are unsafe in folder names (mirrors the server's sanitizer).
 */
export const sanitizeSourceName = (name: string): string =>
  (name.trim() || 'source').replace(/[^a-zA-Z0-9_-]/g, '_');

/**
 * Ask the server for its OS-appropriate default download folder for a source,
 * falling back to a relative path (resolved against the server's working directory).
 */
export async function getSuggestedDownloadPath(sourceName: string): Promise<string> {
  const fallback = `./downloads/${sanitizeSourceName(sourceName)}`;
  try {
    const res = await fetch(apiUrl('/api/system/default-download-path', { sourceName: sourceName.trim() || 'source' }));
    if (!res.ok) return fallback;
    const data = await res.json();
    return data.suggestedPath || fallback;
  } catch {
    return fallback;
  }
}

/** Join a local folder and a remote folder prefix with "/", without doubling separators */
export function joinLocalPath(base: string, prefix: string): string {
  let end = base.length;
  while (end > 1 && (base[end - 1] === '/' || base[end - 1] === '\\')) end--;
  let prefixEnd = prefix.length;
  while (prefixEnd > 0 && prefix[prefixEnd - 1] === '/') prefixEnd--;
  const trimmedPrefix = prefix.slice(0, prefixEnd);
  return trimmedPrefix ? `${base.slice(0, end)}/${trimmedPrefix}` : base;
}
