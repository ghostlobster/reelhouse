import express, { Request, Response } from 'express';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import mime from 'mime-types';
import { initDatabase, sourceRepo, fileRepo, downloadRepo, DATABASE_URL, redactUrl } from './db.js';
import { importSqliteIfNeeded } from './sqliteImport.js';
import { storageService } from './services/storageService.js';
import { buildHtmlReport, writeCsvReport, csvReportFilename } from './services/reportService.js';
import { scannerService } from './services/scannerService.js';
import { metricsService } from './services/metricsService.js';
import { downloadService } from './services/downloadService.js';
import { StorageSource, DownloadBatch } from './types.js';
import { BadRequestError, NotFoundError } from './errors.js';

const app = express();
const server = http.createServer(app);

// The bundled client is served same-origin (or via the Vite dev proxy), so only explicitly
// allowed origins may call the API cross-origin. This server writes to the local disk, so an
// open CORS policy would let any visited web page trigger downloads into arbitrary folders.
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
);

/** Requests without an Origin (non-browser clients) or from the serving host itself are trusted */
function isOriginAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

app.use(cors({ origin: (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)) }));

// Block cross-site state-changing requests, including CORS "simple" requests that skip preflight
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (isOriginAllowed(req.headers.origin, req.headers.host)) return next();
  res.status(403).json({ error: 'Origin not allowed' });
});

// WebSockets ignore CORS, so check the Origin on the handshake to keep other sites from
// subscribing to scan and download events
const wss = new WebSocketServer({
  server,
  path: '/ws',
  verifyClient: ({ origin, req }: { origin: string; req: http.IncomingMessage }) =>
    isOriginAllowed(origin, req.headers.host),
});

app.use(express.json());

// Broadcast to WebSocket clients
const clients = new Set<WebSocket>();
wss.on('connection', (ws) => {
  clients.add(ws);
  ws.on('close', () => clients.delete(ws));
});

function broadcastWs(type: string, data: any) {
  const message = JSON.stringify({ type, data });
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  }
}

// Hook scanner and download events into WebSocket broadcast
scannerService.onProgress((event) => {
  broadcastWs('scan:progress', event);
});

downloadService.onProgress((event) => {
  broadcastWs('download:progress', event);
});

downloadService.onQueueChange((state) => {
  broadcastWs('download:queue', state);
});

const paramId = (req: Request): string => (Array.isArray(req.params.id) ? req.params.id[0] : req.params.id) || '';

const sendError = (res: Response, err: any) => {
  const status = err instanceof BadRequestError ? 400 : err instanceof NotFoundError ? 404 : 500;
  res.status(status).json({ error: err.message });
};

/**
 * Normalize a user-supplied directory path. Empty/missing → undefined; otherwise an absolute path.
 */
function parseDirectoryPath(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new BadRequestError(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('\0')) throw new BadRequestError(`${field} contains invalid characters`);
  return path.resolve(trimmed);
}

/**
 * Read an optional modified-date range (Unix ms) from a request body.
 */
function parseDateRange(body: any): { startDate?: number; endDate?: number } {
  const parse = (value: unknown, field: string) => {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new BadRequestError(`${field} must be a timestamp in milliseconds`);
    return n;
  };
  return { startDate: parse(body?.startDate, 'startDate'), endDate: parse(body?.endDate, 'endDate') };
}

/**
 * Locate an already-downloaded copy of a file: the source's default directory first,
 * then the path recorded when it was downloaded to a custom location.
 */
async function findLocalCopy(source: StorageSource, key: string): Promise<string | undefined> {
  const candidates = [
    source.localPath ? path.join(source.localPath, key) : undefined,
    (await fileRepo.getByKey(source.id, key))?.localFilePath,
  ];
  return candidates.find((p): p is string => Boolean(p) && fs.existsSync(p!));
}

// ---------------- API ROUTES ----------------

// 1. Sources CRUD
app.get('/api/sources', async (_req: Request, res: Response) => {
  try {
    const sources = await sourceRepo.getAll();
    res.json(sources);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/sources/:id', async (req: Request, res: Response) => {
  try {
    const source = await sourceRepo.getById(paramId(req));
    if (!source) return res.status(404).json({ error: 'Source not found' });
    res.json(source);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sources', async (req: Request, res: Response) => {
  try {
    const data = req.body;
    if (!data.name || !data.bucket || !data.provider) {
      return res.status(400).json({ error: 'Name, provider, and bucket are required' });
    }

    const defaultLocalPath = parseDirectoryPath(data.localPath, 'localPath') || '';
    if (defaultLocalPath && !fs.existsSync(defaultLocalPath)) {
      try { fs.mkdirSync(defaultLocalPath, { recursive: true }); } catch {}
    }

    const newSource: StorageSource = {
      id: `src-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      name: data.name,
      provider: data.provider,
      endpoint: data.endpoint || '',
      bucket: data.bucket,
      region: data.region || 'us-east-1',
      accessKey: data.accessKey || '',
      secretKey: data.secretKey || '',
      forcePathStyle: Boolean(data.forcePathStyle),
      cdnUrl: data.cdnUrl || '',
      localPath: defaultLocalPath,
      readOnly: data.readOnly !== false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      scanStatus: 'idle',
      totalFiles: 0,
      totalSize: 0,
      totalVideoDuration: 0,
    };

    await sourceRepo.insert(newSource);
    res.status(201).json(newSource);
  } catch (err: any) {
    sendError(res, err);
  }
});

app.put('/api/sources/:id', async (req: Request, res: Response) => {
  try {
    const existing = await sourceRepo.getById(paramId(req));
    if (!existing) return res.status(404).json({ error: 'Source not found' });

    const data = req.body;
    const updated: StorageSource = {
      ...existing,
      name: data.name ?? existing.name,
      provider: data.provider ?? existing.provider,
      endpoint: data.endpoint ?? existing.endpoint,
      bucket: data.bucket ?? existing.bucket,
      region: data.region ?? existing.region,
      accessKey: data.accessKey ?? existing.accessKey,
      secretKey: data.secretKey ?? existing.secretKey,
      forcePathStyle: data.forcePathStyle !== undefined ? Boolean(data.forcePathStyle) : existing.forcePathStyle,
      cdnUrl: data.cdnUrl ?? existing.cdnUrl,
      localPath:
        data.localPath === undefined ? existing.localPath : parseDirectoryPath(data.localPath, 'localPath') || '',
      readOnly: data.readOnly !== undefined ? Boolean(data.readOnly) : existing.readOnly,
      updatedAt: Date.now(),
    };

    if (updated.localPath && !fs.existsSync(updated.localPath)) {
      try { fs.mkdirSync(updated.localPath, { recursive: true }); } catch {}
    }

    await sourceRepo.update(updated);
    res.json(updated);
  } catch (err: any) {
    sendError(res, err);
  }
});

app.delete('/api/sources/:id', async (req: Request, res: Response) => {
  try {
    await sourceRepo.delete(paramId(req));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Test storage connection before saving
app.post('/api/sources/test', async (req: Request, res: Response) => {
  try {
    const sourceData: StorageSource = {
      id: 'test',
      name: req.body.name || 'test',
      provider: req.body.provider,
      endpoint: req.body.endpoint,
      bucket: req.body.bucket,
      region: req.body.region,
      accessKey: req.body.accessKey,
      secretKey: req.body.secretKey,
      forcePathStyle: Boolean(req.body.forcePathStyle),
      localPath: '',
      readOnly: true,
      createdAt: 0,
      updatedAt: 0,
      scanStatus: 'idle',
      totalFiles: 0,
      totalSize: 0,
      totalVideoDuration: 0,
    };

    const result = await storageService.testConnection(sourceData);
    res.json(result);
  } catch (err: any) {
    res.json({ success: false, message: err.message });
  }
});

// 2. Scanner Trigger & Metrics
app.post('/api/sources/:id/scan', async (req: Request, res: Response) => {
  try {
    const source = await sourceRepo.getById(paramId(req));
    if (!source) return res.status(404).json({ error: 'Source not found' });

    if (scannerService.isScanning(source.id)) {
      return res.status(409).json({ error: 'Scan already in progress' });
    }

    const deepMediaScan = req.body.deepMediaScan !== false;

    // Launch scan in background
    scannerService.startScan(source, { deepMediaScan }).catch((err) => {
      console.error(`Background scan error for ${source.id}:`, err);
    });

    res.json({ success: true, message: 'Scan started in background' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/sources/:id/metrics', async (req: Request, res: Response) => {
  try {
    const metrics = await metricsService.computeMetrics(paramId(req));
    if (!metrics) return res.status(404).json({ error: 'Source not found' });
    res.json(metrics);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 2.1 Export stats: printable HTML report or per-file CSV
app.get('/api/sources/:id/report', async (req: Request, res: Response) => {
  try {
    const id = paramId(req);
    const format = req.query.format === 'csv' ? 'csv' : 'html';
    if (format === 'csv') {
      const filename = await csvReportFilename(id);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      await writeCsvReport(id, res);
      return res.end();
    }
    const { filename, html } = await buildHtmlReport(id);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(html);
  } catch (err: any) {
    // Mid-way through a CSV the headers are already sent: cut the download off instead
    if (res.headersSent) return res.destroy(err);
    sendError(res, err);
  }
});

// 3. Files Browser & Search
app.get('/api/sources/:id/files', async (req: Request, res: Response) => {
  try {
    const { category, search, limit, offset, sortBy, sortOrder, prefix } = req.query;
    const startDate = req.query.startDate ? parseInt(req.query.startDate as string, 10) : undefined;
    const endDate = req.query.endDate ? parseInt(req.query.endDate as string, 10) : undefined;

    const result = await fileRepo.getBySource(paramId(req), {
      category: category as string,
      search: search as string,
      startDate,
      endDate,
      limit: limit ? parseInt(limit as string, 10) : 50,
      offset: offset ? parseInt(offset as string, 10) : 0,
      sortBy: sortBy as string,
      sortOrder: (sortOrder as 'ASC' | 'DESC') || 'ASC',
      prefix: prefix as string,
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3.1 Hierarchical On-Demand Directory Explorer (Click-to-load folder navigation)
app.get('/api/sources/:id/hierarchy', async (req: Request, res: Response) => {
  try {
    const id = paramId(req);
    const prefix = (req.query.prefix as string) || '';
    const category = (req.query.category as string) || 'all';
    const search = (req.query.search as string) || '';
    const startDate = req.query.startDate ? parseInt(req.query.startDate as string, 10) : undefined;
    const endDate = req.query.endDate ? parseInt(req.query.endDate as string, 10) : undefined;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 200;
    const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : 0;
    const sortBy = (req.query.sortBy as string) || 'key';
    const sortOrder = (req.query.sortOrder as 'ASC' | 'DESC') || 'ASC';

    const source = await sourceRepo.getById(id);
    if (!source) {
      return res.status(404).json({ error: 'Source not found' });
    }

    const hierarchy = await fileRepo.getHierarchy(id, {
      prefix,
      category,
      search,
      startDate,
      endDate,
      limit,
      offset,
      sortBy,
      sortOrder,
    });

    res.json(hierarchy);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3.2 Download entire folder with preserved folder structure
app.post('/api/sources/:id/download-folder', async (req: Request, res: Response) => {
  try {
    const id = paramId(req);
    const { folderPrefix = '', onlyMissing = true, destinationDir } = req.body;

    const source = await sourceRepo.getById(id);
    if (!source) {
      return res.status(404).json({ error: 'Source not found' });
    }

    const { batch, tasks } = await downloadService.enqueueFolder(
      id,
      folderPrefix,
      Boolean(onlyMissing),
      parseDirectoryPath(destinationDir, 'destinationDir'),
      parseDateRange(req.body)
    );
    res.json({ batch, tasksCount: tasks.length });
  } catch (err: any) {
    sendError(res, err);
  }
});

// 4. File Streaming & Range Proxy (Supports seamless Video/Audio seeking & Image preview)
app.get('/api/sources/:id/stream', async (req: Request, res: Response) => {
  try {
    const source = await sourceRepo.getById(paramId(req));
    if (!source) return res.status(404).send('Source not found');

    const key = req.query.key as string;
    if (!key) return res.status(400).send('File key is required');

    // Check if file is already on local on-premise disk
    const localFilePath = await findLocalCopy(source, key);
    if (localFilePath) {
      return res.sendFile(path.resolve(localFilePath));
    }

    // Stream from S3 with Range headers
    const rangeHeader = req.headers.range;
    const { stream, contentLength, contentType, contentRange, acceptRanges } =
      await storageService.getObjectStream(source, key, rangeHeader);

    const detectedMime = mime.lookup(key) || contentType || 'application/octet-stream';
    res.setHeader('Content-Type', detectedMime);

    if (acceptRanges) {
      res.setHeader('Accept-Ranges', acceptRanges);
    } else {
      res.setHeader('Accept-Ranges', 'bytes');
    }

    if (rangeHeader && contentRange) {
      res.status(206);
      res.setHeader('Content-Range', contentRange);
      if (contentLength !== undefined) {
        res.setHeader('Content-Length', contentLength);
      }
    } else if (contentLength !== undefined) {
      res.setHeader('Content-Length', contentLength);
    }

    stream.pipe(res);
  } catch (err: any) {
    console.error('Stream error:', err);
    res.status(500).send(err.message || 'Error streaming file');
  }
});

// 5. Raw Text / Code Content for preview
app.get('/api/sources/:id/raw', async (req: Request, res: Response) => {
  try {
    const source = await sourceRepo.getById(paramId(req));
    if (!source) return res.status(404).send('Source not found');

    const key = req.query.key as string;
    if (!key) return res.status(400).send('Key required');

    // If local exists, read local
    const localFilePath = await findLocalCopy(source, key);
    if (localFilePath) {
      const content = fs.readFileSync(localFilePath, 'utf8');
      return res.json({ content });
    }

    // Remote range read up to 256KB for preview
    const buffer = await storageService.getObjectRangeBuffer(source, key, 'bytes=0-262143');
    res.json({ content: buffer.toString('utf8') });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Direct / Presigned URL
app.get('/api/sources/:id/preview-url', async (req: Request, res: Response) => {
  try {
    const source = await sourceRepo.getById(paramId(req));
    if (!source) return res.status(404).json({ error: 'Source not found' });

    const key = req.query.key as string;
    if (!key) return res.status(400).json({ error: 'Key required' });

    if (source.cdnUrl) {
      const resolved = storageService.getResolvedUrl(source, key);
      return res.json({ url: resolved, type: 'cdn' });
    }

    const presigned = await storageService.getPresignedUrl(source, key, 3600);
    res.json({ url: presigned, type: 'presigned' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Download Endpoints
app.get('/api/downloads', async (_req: Request, res: Response) => {
  try {
    const tasks = await downloadRepo.getAll();
    res.json(tasks);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/downloads', async (req: Request, res: Response) => {
  try {
    const { sourceId, keys, key } = req.body;
    if (!sourceId) return res.status(400).json({ error: 'sourceId required' });
    const destinationDir = parseDirectoryPath(req.body.destinationDir, 'destinationDir');

    if (Array.isArray(keys) && keys.length > 0) {
      const result = await downloadService.enqueueBatch(sourceId, keys, destinationDir);
      return res.json(result);
    } else if (key) {
      const task = await downloadService.enqueue(sourceId, key, destinationDir);
      return res.json({ task });
    }

    res.status(400).json({ error: 'Provide key or keys array' });
  } catch (err: any) {
    sendError(res, err);
  }
});

app.post('/api/downloads/missing', async (req: Request, res: Response) => {
  try {
    const { sourceId, destinationDir } = req.body;
    if (!sourceId) return res.status(400).json({ error: 'sourceId required' });

    const result = await downloadService.enqueueAllMissing(
      sourceId,
      parseDirectoryPath(destinationDir, 'destinationDir'),
      parseDateRange(req.body)
    );
    res.json(result);
  } catch (err: any) {
    sendError(res, err);
  }
});

// System Helper: Suggest clean default on-premise download path per source
app.get('/api/system/default-download-path', async (req: Request, res: Response) => {
  try {
    const sourceName = (req.query.sourceName as string) || 'source';
    const sanitized = sourceName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const suggestedPath = path.resolve(process.cwd(), 'downloads', sanitized);
    res.json({ suggestedPath });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** Strip trailing / and \ (a loop rather than a regex, which could backtrack on long input) */
function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 1 && (value[end - 1] === '/' || value[end - 1] === '\\')) end--;
  return value.slice(0, end);
}

/**
 * The only folders the browse, folder-info and open-folder endpoints may touch (with everything inside
 * them): each source's download folder, folders recent downloads went to, the default downloads
 * folder, and any extra roots in REELHOUSE_BROWSE_ROOTS (e.g. host folders mounted into Docker).
 */
async function allowedRoots(): Promise<Array<{ label: string; path: string }>> {
  const entries: Array<{ label: string; path: string }> = [];
  for (const source of await sourceRepo.getAll()) {
    if (source.localPath?.trim()) entries.push({ label: source.name, path: path.resolve(source.localPath) });
  }
  entries.push({ label: 'Reelhouse downloads', path: path.resolve(process.cwd(), 'downloads') });
  for (const extra of (process.env.REELHOUSE_BROWSE_ROOTS || '').split(path.delimiter)) {
    const trimmed = extra.trim();
    if (trimmed) entries.push({ label: path.basename(trimmed) || trimmed, path: path.resolve(trimmed) });
  }
  for (const dir of await downloadRepo.recentDestinationRoots()) {
    entries.push({ label: `Recent: ${path.basename(dir) || dir}`, path: path.resolve(dir) });
  }

  const seen = new Set<string>();
  return entries.filter((e) => {
    const key = process.platform === 'win32' ? e.path.toLowerCase() : e.path;
    if (seen.has(key) || !fs.existsSync(e.path)) return false;
    seen.add(key);
    return true;
  });
}

const isInside = (child: string, root: string): boolean => {
  const [c, r] = process.platform === 'win32' ? [child.toLowerCase(), root.toLowerCase()] : [child, root];
  const base = trimTrailingSeparators(r);
  return c === base || c.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
};

/**
 * Find a user-supplied path inside the allowed roots. The result is rebuilt from the root and the names
 * actually found on disk, one segment at a time, so the requested string itself never reaches the
 * filesystem and can't point outside the roots. Returns the requested path (for display) and the
 * matching location on disk, or null when part of the path doesn't exist yet.
 */
async function locateInsideRoots(
  value: unknown,
  roots: Array<{ path: string }>
): Promise<{ requested: string; found: string | null }> {
  const requested = parseDirectoryPath(value, 'path');
  if (!requested) throw new BadRequestError('path required');
  const root = roots.find((r) => isInside(requested, r.path));
  if (!root) {
    throw new BadRequestError(
      `${requested} is outside the folders Reelhouse may browse. Add it to REELHOUSE_BROWSE_ROOTS to allow it.`
    );
  }

  const sameName = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  let current = root.path;
  for (const segment of path.relative(root.path, requested).split(path.sep).filter(Boolean)) {
    const entries = await fs.promises.readdir(current, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    const match = entries.find((e) => sameName(e.name, segment));
    if (!match) return { requested, found: null };
    current = path.join(current, match.name);
  }
  return { requested, found: current };
}

// System Helper: list subfolders of an allowed folder for the download location picker (read-only)
app.get('/api/system/browse', async (req: Request, res: Response) => {
  try {
    const roots = await allowedRoots();
    let dir = roots[0]?.path;
    if (req.query.path) {
      const { requested, found } = await locateInsideRoots(req.query.path, roots);
      if (!found) throw new NotFoundError(`Folder not found: ${requested}`);
      dir = found;
    }
    if (!dir) throw new NotFoundError('No folders available to browse');
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err: any) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw new NotFoundError(`Folder not found: ${dir}`);
      if (err.code === 'EACCES' || err.code === 'EPERM') throw new BadRequestError(`No permission to open ${dir}`);
      throw err;
    }
    const folders = dirents
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('$'))
      .map((d) => ({ name: d.name, path: path.join(dir, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    // Going up stops at the allowed roots
    const parent = path.dirname(dir);
    const canGoUp = parent !== dir && roots.some((r) => isInside(parent, r.path));
    res.json({ path: dir, parent: canGoUp ? parent : null, folders, quickAccess: roots, hostPath: toHostPath(dir) });
  } catch (err: any) {
    sendError(res, err);
  }
});

/**
 * Where a server path lives on the machine the user sits at. In Docker, REELHOUSE_HOST_PATHS maps
 * container folders to host folders ("/app/downloads=E:/Projects/reelhouse/downloads", several
 * separated by ";"). Without a mapping, a server running on Windows already uses host paths.
 */
function toHostPath(serverPath: string): string | null {
  for (const pair of (process.env.REELHOUSE_HOST_PATHS || '').split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const from = trimTrailingSeparators(pair.slice(0, eq).trim());
    const to = trimTrailingSeparators(pair.slice(eq + 1).trim());
    if (!from || !to) continue;
    if (serverPath !== from && !serverPath.startsWith(from + '/')) continue;
    const mapped = to + serverPath.slice(from.length);
    // Show drive-letter paths the way Explorer does
    return /^[A-Za-z]:/.test(to) ? mapped.replaceAll('/', '\\') : mapped;
  }
  return process.platform === 'win32' ? serverPath : null;
}

// System Helper: the host-side path of a folder or file, and whether this server can open it in Explorer
app.get('/api/system/folder-info', async (req: Request, res: Response) => {
  try {
    const { requested, found } = await locateInsideRoots(req.query.path, await allowedRoots());
    const stat = found ? await fs.promises.stat(found).catch(() => null) : null;
    const target = found ?? requested;
    res.json({
      path: target,
      exists: Boolean(stat),
      isFile: Boolean(stat?.isFile()),
      hostPath: toHostPath(target),
      canOpen: process.platform === 'win32',
    });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Fixed location rather than a PATH lookup, so a planted explorer.exe can't be picked up
const EXPLORER_EXE = path.join(process.env.SystemRoot || String.raw`C:\Windows`, 'explorer.exe');

// System Helper: open a folder in Windows Explorer (a file opens its folder with the file selected).
// Only possible when the server runs directly on Windows, not inside a container.
app.post('/api/system/open-folder', async (req: Request, res: Response) => {
  try {
    if (process.platform !== 'win32') {
      throw new BadRequestError('Opening folders only works when Reelhouse runs directly on Windows. Copy the path instead.');
    }
    const { requested, found: target } = await locateInsideRoots(req.body?.path, await allowedRoots());
    const stat = target ? await fs.promises.stat(target).catch(() => null) : null;
    if (!target || !stat) throw new NotFoundError(`Not found: ${requested}`);
    // A resolved Windows path starts with a drive letter, so it can't be mistaken for an Explorer switch.
    // No shell: the path is passed as a single argument and never interpreted.
    const args = stat.isFile() ? [`/select,${target}`] : [target];
    const child = spawn(EXPLORER_EXE, args, { detached: true, stdio: 'ignore' });
    child.on('error', (err) => console.error('Failed to open Explorer:', err.message));
    child.unref();
    res.json({ success: true });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Checkpoint & Date Range Downloads
app.get('/api/sources/:id/checkpoint', async (req: Request, res: Response) => {
  try {
    const source = await sourceRepo.getById(paramId(req));
    if (!source) return res.status(404).json({ error: 'Source not found' });
    res.json({
      lastCheckpointMtime: source.lastCheckpointMtime || null,
      now: Date.now(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sources/:id/checkpoint', async (req: Request, res: Response) => {
  try {
    const { timestamp } = req.body;
    await sourceRepo.updateCheckpoint(paramId(req), timestamp ? Number(timestamp) : 0);
    res.json({ success: true, timestamp });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/sources/:id/date-range-preview', async (req: Request, res: Response) => {
  try {
    const { startDate, endDate, onlyMissing } = req.query;
    const files = await fileRepo.getByDateRange(paramId(req), {
      startDate: startDate ? parseInt(startDate as string, 10) : undefined,
      endDate: endDate ? parseInt(endDate as string, 10) : undefined,
      onlyMissing: onlyMissing === 'true' || onlyMissing === '1',
    });
    const totalSize = files.reduce((acc, f) => acc + f.size, 0);
    res.json({
      count: files.length,
      totalSize,
      files: files.slice(0, 100),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sources/:id/download-range', async (req: Request, res: Response) => {
  try {
    const { startDate, endDate, onlyMissing, updateCheckpoint, destinationDir } = req.body;
    const result = await downloadService.enqueueDateRange({
      sourceId: paramId(req),
      startDate: startDate ? Number(startDate) : undefined,
      endDate: endDate ? Number(endDate) : undefined,
      onlyMissing: Boolean(onlyMissing),
      updateCheckpoint: Boolean(updateCheckpoint),
      destinationDir: parseDirectoryPath(destinationDir, 'destinationDir'),
    });
    res.json(result);
  } catch (err: any) {
    sendError(res, err);
  }
});

// Download Action History (Batches & Tasks)
app.get('/api/history/batches', async (req: Request, res: Response) => {
  try {
    const { sourceId, limit } = req.query;
    const batches = await downloadRepo.getBatches(
      sourceId as string,
      limit ? parseInt(limit as string, 10) : 50
    );
    res.json(batches);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/batches/:id', async (req: Request, res: Response) => {
  try {
    const batch = await downloadRepo.getBatchById(paramId(req));
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const tasks = await downloadRepo.getBatchTasks(paramId(req));
    res.json({ batch, tasks });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/tasks', async (req: Request, res: Response) => {
  try {
    const { sourceId, search, status, limit, offset } = req.query;
    const result = await downloadRepo.getHistory({
      sourceId: sourceId as string,
      search: search as string,
      status: status as string,
      limit: limit ? parseInt(limit as string, 10) : 50,
      offset: offset ? parseInt(offset as string, 10) : 0,
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Queue controls: pausing interrupts running transfers and requeues them; clearing cancels everything unfinished
app.get('/api/downloads/queue', (_req: Request, res: Response) => {
  res.json(downloadService.getQueueState());
});

app.post('/api/downloads/queue/pause', (_req: Request, res: Response) => {
  res.json(downloadService.pause());
});

app.post('/api/downloads/queue/resume', (_req: Request, res: Response) => {
  res.json(downloadService.resume());
});

app.post('/api/downloads/queue/clear', async (_req: Request, res: Response) => {
  try {
    const result = await downloadService.clearQueue();
    res.json({ ...result, ...downloadService.getQueueState() });
  } catch (err: any) {
    sendError(res, err);
  }
});

app.post('/api/downloads/:id/cancel', async (req: Request, res: Response) => {
  try {
    const success = await downloadService.cancel(paramId(req));
    res.json({ success });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Demo Seed Helper (Allows immediate interactive trial with realistic mock CDN assets)
app.post('/api/demo/seed', async (_req: Request, res: Response) => {
  try {
    const demoSourceId = 'demo-cdn-store';
    let demoSource = await sourceRepo.getById(demoSourceId);

    const downloadsDir = path.resolve(process.cwd(), 'downloads', 'demo-cdn-store');
    if (!fs.existsSync(downloadsDir)) {
      fs.mkdirSync(downloadsDir, { recursive: true });
    }

    if (!demoSource) {
      demoSource = {
        id: demoSourceId,
        name: 'Global Edge Video & Media CDN',
        provider: 'r2',
        endpoint: 'https://demo-account.r2.cloudflarestorage.com',
        bucket: 'media-assets-prod',
        region: 'auto',
        cdnUrl: 'https://media.globaledge-cdn.net',
        localPath: downloadsDir,
        readOnly: true,
        createdAt: Date.now() - 30 * 86400000,
        updatedAt: Date.now(),
        scanStatus: 'completed',
        totalFiles: 0,
        totalSize: 0,
        totalVideoDuration: 0,
      };
      await sourceRepo.insert(demoSource);
    }

    // Populate realistic sample files across categories and video durations
    const sampleFiles: Array<any> = [
      // Videos (varying durations: shorts, standard, 4k movies)
      {
        key: 'videos/2026/keynote-product-launch-4k.mp4',
        size: 4294967296, // 4 GB
        duration: 5430, // 1h 30m 30s
        width: 3840,
        height: 2160,
        codec: 'hevc',
        bitrate: 6320000,
        lastModified: Date.now() - 2 * 86400000,
        category: 'video',
        extension: 'mp4',
      },
      {
        key: 'videos/courses/module-01-system-architecture.mp4',
        size: 1572864000, // 1.46 GB
        duration: 2840, // 47m 20s
        width: 1920,
        height: 1080,
        codec: 'h264',
        bitrate: 4430000,
        lastModified: Date.now() - 12 * 86400000,
        category: 'video',
        extension: 'mp4',
      },
      {
        key: 'videos/courses/module-02-distributed-caching.mkv',
        size: 1932735283, // 1.8 GB
        duration: 3510, // 58m 30s
        width: 1920,
        height: 1080,
        codec: 'h264',
        bitrate: 4400000,
        lastModified: Date.now() - 10 * 86400000,
        category: 'video',
        extension: 'mkv',
      },
      {
        key: 'videos/ads/summer-promo-teaser-30s.mp4',
        size: 68157440, // 65 MB
        duration: 30, // 30s
        width: 3840,
        height: 2160,
        codec: 'hevc',
        bitrate: 18000000,
        lastModified: Date.now() - 5 * 86400000,
        category: 'video',
        extension: 'mp4',
      },
      {
        key: 'videos/shorts/feature-highlight-reel.webm',
        size: 36700160, // 35 MB
        duration: 48, // 48s
        width: 1080,
        height: 1920,
        codec: 'vp9',
        bitrate: 6100000,
        lastModified: Date.now() - 1 * 86400000,
        category: 'video',
        extension: 'webm',
      },
      {
        key: 'videos/interviews/cto-fireside-chat.mp4',
        size: 2791728742, // 2.6 GB
        duration: 4920, // 1h 22m
        width: 2560,
        height: 1440,
        codec: 'h264',
        bitrate: 4500000,
        lastModified: Date.now() - 25 * 86400000,
        category: 'video',
        extension: 'mp4',
      },
      {
        key: 'videos/tutorials/onboarding-walkthrough.mp4',
        size: 429916160, // 410 MB
        duration: 720, // 12 mins
        width: 1920,
        height: 1080,
        codec: 'h264',
        bitrate: 4770000,
        lastModified: Date.now() - 40 * 86400000,
        category: 'video',
        extension: 'mp4',
      },
      {
        key: 'videos/archive/2025-annual-summit-livestream.mov',
        size: 8589934592, // 8 GB
        duration: 10800, // 3h 00m
        width: 1920,
        height: 1080,
        codec: 'prores',
        bitrate: 6360000,
        lastModified: Date.now() - 120 * 86400000,
        category: 'video',
        extension: 'mov',
      },

      // Audio
      {
        key: 'podcasts/ep42-edge-computing-frontiers.mp3',
        size: 89128960, // 85 MB
        duration: 3720, // 1h 2m
        codec: 'mp3',
        bitrate: 192000,
        lastModified: Date.now() - 8 * 86400000,
        category: 'audio',
        extension: 'mp3',
      },
      {
        key: 'audio/soundtracks/hero-ambient-score.wav',
        size: 52428800, // 50 MB
        duration: 195, // 3m 15s
        codec: 'pcm',
        bitrate: 1411200,
        lastModified: Date.now() - 45 * 86400000,
        category: 'audio',
        extension: 'wav',
      },

      // Images
      {
        key: 'images/marketing/hero-banner-ultrawide.webp',
        size: 2450000,
        width: 3840,
        height: 1600,
        lastModified: Date.now() - 4 * 86400000,
        category: 'image',
        extension: 'webp',
      },
      {
        key: 'images/brand/logo-mark-vector.svg',
        size: 34200,
        lastModified: Date.now() - 150 * 86400000,
        category: 'image',
        extension: 'svg',
      },
      {
        key: 'images/photos/datacenter-cluster-hall.jpg',
        size: 8940000,
        width: 6000,
        height: 4000,
        lastModified: Date.now() - 20 * 86400000,
        category: 'image',
        extension: 'jpg',
      },

      // Documents & PDFs
      {
        key: 'docs/specifications/cdn-caching-spec-v3.pdf',
        size: 14200000,
        lastModified: Date.now() - 15 * 86400000,
        category: 'document',
        extension: 'pdf',
      },
      {
        key: 'docs/reports/quarterly-bandwidth-analysis.xlsx',
        size: 5120000,
        lastModified: Date.now() - 35 * 86400000,
        category: 'document',
        extension: 'xlsx',
      },

      // Archives
      {
        key: 'backups/database-snapshot-2026-03.tar.gz',
        size: 12884901888, // 12 GB
        lastModified: Date.now() - 3 * 86400000,
        category: 'archive',
        extension: 'tar.gz',
      },

      // Code & Configs
      {
        key: 'config/edge-routing-rules.json',
        size: 45000,
        lastModified: Date.now() - 1 * 86400000,
        category: 'code',
        extension: 'json',
      },
      {
        key: 'scripts/cache-purge-invalidation.py',
        size: 12500,
        lastModified: Date.now() - 60 * 86400000,
        category: 'code',
        extension: 'py',
      },
    ];

    const toInsert = sampleFiles.map((sf, index) => {
      // Simulate that a couple of files are already downloaded to on-prem box
      const isSynced = index === 1 || index === 3;
      return {
        id: `${demoSourceId}:${sf.key}`,
        sourceId: demoSourceId,
        key: sf.key,
        size: sf.size,
        etag: `etag-${Math.random().toString(36).substring(2, 9)}`,
        lastModified: sf.lastModified,
        contentType: sf.category === 'video' ? `video/${sf.extension}` : `application/${sf.extension}`,
        extension: sf.extension,
        category: sf.category,
        duration: sf.duration || 0,
        width: sf.width,
        height: sf.height,
        codec: sf.codec,
        bitrate: sf.bitrate,
        localStatus: isSynced ? 'synced' : 'missing',
        localSize: isSynced ? sf.size : undefined,
        localMtime: isSynced ? sf.lastModified : undefined,
        scannedAt: Date.now(),
      };
    });

    await fileRepo.upsertBatch(toInsert as any);

    const totalFiles = toInsert.length;
    const totalSize = toInsert.reduce((acc, f) => acc + f.size, 0);
    const totalVideoDuration = toInsert.reduce((acc, f) => acc + (f.duration || 0), 0);

    const updated = {
      ...demoSource,
      totalFiles,
      totalSize,
      totalVideoDuration,
      lastScannedAt: Date.now(),
      scanStatus: 'completed' as const,
      updatedAt: Date.now(),
    };
    await sourceRepo.update(updated);

    res.json({ success: true, message: 'Demo CDN library seeded successfully', source: updated });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Serve frontend static build if present
const CLIENT_DIST = path.resolve(process.cwd(), 'client', 'dist');
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  app.use((req: Request, res: Response, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api') && !req.path.startsWith('/ws')) {
      return res.sendFile(path.join(CLIENT_DIST, 'index.html'));
    }
    next();
  });
}

const PORT = process.env.PORT || 3001;

// Schema and the one-time SQLite import must be done before serving requests
async function start(): Promise<void> {
  await initDatabase();
  await importSqliteIfNeeded();
  server.listen(PORT, () => {
    console.log(`[Reelhouse Server] Using Postgres at ${redactUrl(DATABASE_URL)}`);
    console.log(`[Reelhouse Server] Running at http://localhost:${PORT}`);
    console.log(`[Reelhouse Server] WebSocket ready at ws://localhost:${PORT}/ws`);
  });
}

start().catch((err) => {
  console.error('[Reelhouse Server] Failed to start:', err.message);
  process.exit(1);
});
