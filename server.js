import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import { customAlphabet, nanoid } from 'nanoid';
import { createRequire } from 'module';
import { ZipArchive } from 'archiver';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const busboy = require('busboy');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const MAX_BYTES = Number(process.env.MAX_BYTES || 1024 * 1024 * 1024); // 1 GB per drop
const MAX_FILES = Number(process.env.MAX_FILES || 500);
const MAX_TOTAL_DISK = Number(process.env.MAX_TOTAL_DISK || 2 * 1024 * 1024 * 1024); // 2 GB instance cap
const MAX_CHUNK = Number(process.env.MAX_CHUNK || 2 * 1024 * 1024); // 2 MB — safer on slow links vs ~100s proxy timeout
const CHUNK_TIMEOUT_MS = Number(process.env.CHUNK_TIMEOUT_MS || 90 * 1000);
const TTL_MS = Number(process.env.TTL_MS || 24 * 60 * 60 * 1000);
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const TMP_DIR = path.join(UPLOAD_DIR, 'tmp');
const THUMB_DIR = path.join(UPLOAD_DIR, 'thumbs');
const META_FILE = path.join(UPLOAD_DIR, 'meta.json');
const CODE_LEN = 6;
const genCode = customAlphabet('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', CODE_LEN);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif', '.svg']);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(THUMB_DIR, { recursive: true });

let sharp = null;
try {
  sharp = (await import('sharp')).default;
} catch {
  console.warn('sharp unavailable; thumbnails will be skipped');
}

/** @typedef {{ name:string, stored:string, size:number }} DropFile */
/** @typedef {{ name:string, size:number, received:number, tmp:string }} Pending */
/** @typedef {{ code:string, files:DropFile[], created:number, expires:number, pending:Record<string,Pending> }} Drop */

/** @type {Record<string, Drop>} */
let store = {};

const writeLocks = new Map();

function withLock(id, fn) {
  const prev = writeLocks.get(id) || Promise.resolve();
  let release;
  const curr = new Promise((r) => { release = r; });
  const tail = prev.then(() => curr);
  writeLocks.set(id, tail);
  return prev.then(() => fn()).finally(() => {
    release();
    if (writeLocks.get(id) === tail) writeLocks.delete(id);
  });
}

function loadMeta() {
  try {
    if (fs.existsSync(META_FILE)) {
      const raw = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
      store = raw || {};
      for (const entry of Object.values(store)) {
        if (!entry.pending) entry.pending = {};
        if (!Array.isArray(entry.files)) entry.files = [];
        for (const [id, p] of Object.entries(entry.pending)) {
          const tmpPath = path.join(TMP_DIR, p.tmp || '');
          try {
            p.received = fs.statSync(tmpPath).size;
          } catch {
            delete entry.pending[id];
          }
        }
      }
    }
  } catch {
    store = {};
  }
}

function saveMeta() {
  const tmp = META_FILE + '.tmp';
  const slim = {};
  for (const [code, entry] of Object.entries(store)) {
    slim[code] = {
      code: entry.code,
      files: entry.files,
      created: entry.created,
      expires: entry.expires,
      pending: entry.pending || {},
    };
  }
  fs.writeFileSync(tmp, JSON.stringify(slim));
  fs.renameSync(tmp, META_FILE);
}

function usedBytes() {
  let n = 0;
  for (const entry of Object.values(store)) {
    for (const f of entry.files || []) n += f.size || 0;
    for (const p of Object.values(entry.pending || {})) n += p.received || 0;
  }
  return n;
}

function dropBytes(entry) {
  let n = 0;
  for (const f of entry.files || []) n += f.size || 0;
  for (const p of Object.values(entry.pending || {})) n += p.received || 0;
  return n;
}

function unlinkQuiet(p) {
  try { fs.unlinkSync(p); } catch {}
}

function removeEntry(code) {
  const entry = store[code];
  if (!entry) return;
  for (const f of entry.files || []) {
    unlinkQuiet(path.join(UPLOAD_DIR, f.stored));
    unlinkQuiet(path.join(THUMB_DIR, f.stored + '.jpg'));
  }
  for (const p of Object.values(entry.pending || {})) {
    unlinkQuiet(path.join(TMP_DIR, p.tmp));
  }
  delete store[code];
}

function purgeExpired() {
  const now = Date.now();
  let changed = false;
  for (const code of Object.keys(store)) {
    if (store[code].expires <= now) {
      removeEntry(code);
      changed = true;
    }
  }
  try {
    for (const name of fs.readdirSync(TMP_DIR)) {
      const p = path.join(TMP_DIR, name);
      const st = fs.statSync(p);
      if (now - st.mtimeMs > TTL_MS) unlinkQuiet(p);
    }
  } catch {}
  if (changed) saveMeta();
}

loadMeta();
purgeExpired();
setInterval(purgeExpired, 5 * 60 * 1000).unref();

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function publicBase(req) {
  const proto = req.get('x-forwarded-proto') || req.protocol;
  const host = req.get('x-forwarded-host') || req.get('host');
  return `${proto}://${host}`;
}

function publicLimits() {
  return {
    maxBytes: MAX_BYTES,
    maxMb: Math.round(MAX_BYTES / (1024 * 1024)),
    maxFiles: MAX_FILES,
    maxChunk: MAX_CHUNK,
    chunkTimeoutMs: CHUNK_TIMEOUT_MS,
    ttlHours: Math.round(TTL_MS / (60 * 60 * 1000)),
    ttlMs: TTL_MS,
  };
}

function sanitizeName(name) {
  let n = String(name || 'file').replace(/\\/g, '/');
  try { n = decodeURIComponent(n); } catch {}
  n = n.split('/').filter((p) => p && p !== '.' && p !== '..').join('/');
  n = n.replace(/[\x00-\x1f]/g, '_');
  if (!n || n === 'meta.json') n = 'file';
  if (n.length > 400) {
    const ext = path.extname(n);
    n = n.slice(0, 400 - ext.length) + ext;
  }
  return n;
}

function uniqueZipName(used, name) {
  let n = sanitizeName(name);
  if (!used.has(n.toLowerCase())) {
    used.add(n.toLowerCase());
    return n;
  }
  const ext = path.extname(n);
  const base = n.slice(0, n.length - ext.length);
  let i = 2;
  while (used.has(`${base} (${i})${ext}`.toLowerCase())) i++;
  n = `${base} (${i})${ext}`;
  used.add(n.toLowerCase());
  return n;
}

function isImageName(name) {
  return IMAGE_EXT.has(path.extname(name || '').toLowerCase());
}

async function makeQr(link) {
  try {
    return await QRCode.toDataURL(link, { margin: 1, width: 280 });
  } catch {
    return '';
  }
}

function getEntry(req, res) {
  purgeExpired();
  const code = String(req.params.code || '').toUpperCase();
  const entry = store[code];
  if (!entry) {
    res.status(404).json({ error: 'Код не найден или срок истёк' });
    return null;
  }
  return entry;
}

function filePayload(entry) {
  return entry.files.map((f, i) => ({
    name: f.name,
    size: f.size,
    index: i,
    image: isImageName(f.name),
  }));
}

function pendingStatus(pending, uploadId) {
  return {
    uploadId,
    received: pending.received,
    size: pending.size,
    complete: pending.received === pending.size && pending.size >= 0,
    name: pending.name,
  };
}

function HttpError(status, error, extra) {
  const err = new Error(error);
  err.status = status;
  err.payload = { error, ...extra };
  return err;
}

function syncPendingFromDisk(pending) {
  const tmpPath = path.join(TMP_DIR, pending.tmp);
  try {
    pending.received = fs.statSync(tmpPath).size;
  } catch {
    pending.received = 0;
  }
  return tmpPath;
}

function finalizePending(entry, pending, uploadId) {
  const tmpPath = path.join(TMP_DIR, pending.tmp);
  const already = entry.files.find((f) => f.stored && pending.stored && f.stored === pending.stored);
  if (already) {
    return {
      complete: true,
      uploadId,
      received: pending.size,
      index: entry.files.indexOf(already),
      name: already.name,
      size: already.size,
      totalFiles: entry.files.length,
      totalBytes: dropBytes(entry),
    };
  }
  const stored = `${Date.now()}-${nanoid(10)}`;
  const dest = path.join(UPLOAD_DIR, stored);
  fs.renameSync(tmpPath, dest);
  const file = { name: pending.name, stored, size: pending.size };
  entry.files.push(file);
  delete entry.pending[uploadId];
  saveMeta();
  return {
    complete: true,
    uploadId,
    received: pending.size,
    index: entry.files.length - 1,
    name: file.name,
    size: file.size,
    totalFiles: entry.files.length,
    totalBytes: dropBytes(entry),
  };
}

function preparePending(entry, { name, totalSize, offset, uploadId }) {
  name = sanitizeName(name);
  if (!Number.isFinite(totalSize) || totalSize < 0) {
    throw HttpError(400, 'Не указан размер файла');
  }
  if (totalSize > MAX_BYTES) {
    throw HttpError(400, `Файл слишком большой (лимит ${Math.round(MAX_BYTES / (1024 * 1024))} МБ)`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw HttpError(400, 'Некорректный offset');
  }
  if (entry.files.length >= MAX_FILES) {
    throw HttpError(400, `Слишком много файлов (лимит ${MAX_FILES})`);
  }

  uploadId = String(uploadId || '').replace(/[^A-Za-z0-9_-]/g, '');
  let pending = uploadId ? entry.pending[uploadId] : null;
  if (pending) syncPendingFromDisk(pending);

  if (!pending) {
    if (offset !== 0) {
      throw HttpError(410, 'Сессия загрузки сброшена (сервер перезапустился). Начните заново', { restart: true });
    }
    if (dropBytes(entry) + totalSize > MAX_BYTES) {
      throw HttpError(400, `Превышен лимит пакета ${Math.round(MAX_BYTES / (1024 * 1024))} МБ`);
    }
    if (usedBytes() + totalSize > MAX_TOTAL_DISK) {
      throw HttpError(507, 'На сервере временно нет места, попробуйте позже');
    }
    uploadId = nanoid(16);
    pending = { name, size: totalSize, received: 0, tmp: `${entry.code}-${uploadId}` };
    entry.pending[uploadId] = pending;
    saveMeta();
  }

  if (pending.size !== totalSize) {
    throw HttpError(400, 'Размер файла не совпадает', { received: pending.received, uploadId });
  }
  pending.name = name;

  if (offset < pending.received) {
    return { pending, uploadId, skip: true };
  }
  if (offset > pending.received) {
    throw HttpError(409, 'Неверный порядок частей файла', { received: pending.received, uploadId });
  }
  return { pending, uploadId, skip: false };
}

function chunkResponse(entry, pending, uploadId, completePayload) {
  if (pending.received === pending.size) {
    return completePayload || finalizePending(entry, pending, uploadId);
  }
  return {
    complete: false,
    uploadId,
    received: pending.received,
    name: pending.name,
    size: pending.size,
    totalFiles: entry.files.length,
    totalBytes: dropBytes(entry),
  };
}

function writeChunkToDisk(tmpPath, offset, stream) {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(tmpPath, { flags: offset === 0 ? 'w' : 'a' });
    let settled = false;
    const done = (err, size) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(size);
    };
    ws.on('error', (err) => done(err));
    stream.on('error', (err) => {
      try { ws.destroy(); } catch {}
      done(err);
    });
    stream.on('limit', () => {
      try { stream.unpipe(ws); } catch {}
      try { ws.destroy(); } catch {}
      const err = HttpError(400, `Часть файла больше ${Math.round(MAX_CHUNK / (1024 * 1024))} МБ`);
      done(err);
      try { stream.resume(); } catch {}
    });
    ws.on('finish', () => {
      try {
        done(null, fs.statSync(tmpPath).size);
      } catch (err) {
        done(err);
      }
    });
    stream.pipe(ws);
    if (typeof stream.resume === 'function') stream.resume();
  });
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, ...publicLimits(), usedBytes: usedBytes() });
});

app.get('/api/config', (_req, res) => {
  res.json(publicLimits());
});

app.get('/api/ping', (_req, res) => {
  res.json({ ok: true, ts: Date.now() });
});

app.post('/api/session', async (req, res) => {
  purgeExpired();
  if (usedBytes() >= MAX_TOTAL_DISK) {
    return res.status(507).json({ error: 'На сервере временно нет места, попробуйте позже' });
  }
  let code = genCode();
  while (store[code]) code = genCode();
  const now = Date.now();
  store[code] = { code, files: [], pending: {}, created: now, expires: now + TTL_MS };
  saveMeta();
  const link = `${publicBase(req)}/d/${code}`;
  const qrDataUrl = await makeQr(link);
  res.json({ code, link, qrDataUrl, expiresAt: store[code].expires, ...publicLimits() });
});

app.get('/api/status/:code/:uploadId', (req, res) => {
  const entry = getEntry(req, res);
  if (!entry) return;
  const uploadId = String(req.params.uploadId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const pending = entry.pending[uploadId];
  if (!pending) return res.status(404).json({ error: 'Загрузка не найдена', restart: true });
  syncPendingFromDisk(pending);
  res.json(pendingStatus(pending, uploadId));
});

async function handlePreparedWrite(entry, pending, uploadId, offset, stream, res) {
  const lockId = `${entry.code}:${uploadId}`;
  try {
    const payload = await withLock(lockId, async () => {
      // Re-check after waiting for lock (a retry may have finished the same chunk)
      syncPendingFromDisk(pending);
      if (offset < pending.received || offset > pending.received) {
        try { if (stream && typeof stream.resume === 'function') stream.resume(); } catch {}
        if (offset < pending.received) return chunkResponse(entry, pending, uploadId);
        throw HttpError(409, 'Неверный порядок частей файла', { received: pending.received, uploadId });
      }
      const tmpPath = path.join(TMP_DIR, pending.tmp);
      const received = await writeChunkToDisk(tmpPath, offset, stream);
      pending.received = received;
      if (received > pending.size) {
        unlinkQuiet(tmpPath);
        delete entry.pending[uploadId];
        saveMeta();
        throw HttpError(400, 'Получено больше данных, чем размер файла');
      }
      saveMeta();
      console.log(`chunk code=${entry.code} id=${uploadId} received=${received}/${pending.size}`);
      return chunkResponse(entry, pending, uploadId);
    });
    if (!res.headersSent) res.json(payload);
  } catch (err) {
    const status = err.status || 500;
    const payload = err.payload || { error: err.message || 'Ошибка загрузки' };
    console.error(`chunk fail code=${entry.code} id=${uploadId} offset=${offset}:`, payload.error);
    if (!res.headersSent) res.status(status).json(payload);
  }
}

app.post('/api/file/:code', (req, res) => {
  const entry = getEntry(req, res);
  if (!entry) return;

  req.setTimeout(CHUNK_TIMEOUT_MS + 15_000);
  res.setTimeout(CHUNK_TIMEOUT_MS + 15_000);

  const ct = String(req.headers['content-type'] || '');
  const isRaw = ct.includes('application/octet-stream') || req.get('x-file-size');

  if (isRaw && !ct.includes('multipart/')) {
    let name = req.get('x-file-name') || 'file';
    try { name = decodeURIComponent(name); } catch {}
    const totalSize = Number(req.get('x-file-size'));
    const offset = Number(req.get('x-offset') || 0);
    const uploadIdHdr = req.get('x-upload-id') || '';
    let prepared;
    try {
      prepared = preparePending(entry, { name, totalSize, offset, uploadId: uploadIdHdr });
    } catch (err) {
      const status = err.status || 400;
      return res.status(status).json(err.payload || { error: err.message });
    }
    if (prepared.skip) {
      req.resume();
      try { return res.json(chunkResponse(entry, prepared.pending, prepared.uploadId)); }
      catch (err) {
        const status = err.status || 500;
        return res.status(status).json(err.payload || { error: err.message });
      }
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_CHUNK + 64) {
      return res.status(400).json({ error: `Часть файла больше ${Math.round(MAX_CHUNK / (1024 * 1024))} МБ` });
    }
    return handlePreparedWrite(entry, prepared.pending, prepared.uploadId, offset, req, res);
  }

  let bb;
  try {
    bb = busboy({
      headers: req.headers,
      limits: { files: 1, fileSize: MAX_CHUNK, fields: 20, fieldSize: 16 * 1024 },
    });
  } catch {
    return res.status(400).json({ error: 'Некорректный запрос загрузки' });
  }

  const fields = {};
  let fileStream = null;
  let started = false;
  let settled = false;

  const fail = (err) => {
    if (settled) return;
    settled = true;
    const status = err.status || 400;
    const payload = err.payload || { error: err.message || 'Ошибка загрузки' };
    try { req.unpipe(bb); bb.destroy(); } catch {}
    if (!res.headersSent) res.status(status).json(payload);
  };

  const startWrite = (stream, info) => {
    if (started) return;
    started = true;
    let prepared;
    try {
      prepared = preparePending(entry, {
        name: fields.name || info.filename || 'file',
        totalSize: Number(fields.size),
        offset: Number(fields.offset || 0),
        uploadId: fields.uploadId || '',
      });
    } catch (err) {
      try { stream.resume(); } catch {}
      return fail(err);
    }
    const offset = Number(fields.offset || 0);
    if (prepared.skip) {
      try { stream.resume(); } catch {}
      settled = true;
      try { return res.json(chunkResponse(entry, prepared.pending, prepared.uploadId)); }
      catch (err) { return fail(err); }
    }
    handlePreparedWrite(entry, prepared.pending, prepared.uploadId, offset, stream, res)
      .then(() => { settled = true; })
      .catch((err) => fail(err));
  };

  bb.on('field', (name, val) => { fields[name] = val; });
  bb.on('file', (_name, stream, info) => {
    fileStream = stream;
    stream.pause();
    if (fields.size != null) startWrite(stream, info);
    else bb.once('file-fields-ready', () => startWrite(stream, info));
  });
  bb.on('field', () => {
    if (fields.size != null) bb.emit('file-fields-ready');
  });
  bb.on('fieldsLimit', () => fail(HttpError(400, 'Слишком много полей')));
  bb.on('filesLimit', () => fail(HttpError(400, 'В запросе допустим один файл')));
  bb.on('error', () => fail(HttpError(400, 'Ошибка разбора загрузки')));
  bb.on('finish', () => {
    if (settled || started) return;
    if (!fileStream) {
      const totalSize = Number(fields.size);
      const offset = Number(fields.offset || 0);
      if (totalSize === 0 && offset === 0) {
        try {
          const prepared = preparePending(entry, {
            name: fields.name || 'file',
            totalSize: 0,
            offset: 0,
            uploadId: fields.uploadId || '',
          });
          const tmpPath = path.join(TMP_DIR, prepared.pending.tmp);
          fs.writeFileSync(tmpPath, '');
          prepared.pending.received = 0;
          const payload = chunkResponse(entry, prepared.pending, prepared.uploadId);
          settled = true;
          return res.json(payload);
        } catch (err) {
          return fail(err);
        }
      }
      fail(HttpError(400, 'Файл не получен'));
    }
  });
  req.pipe(bb);
});

app.get('/api/info/:code', (req, res) => {
  const entry = getEntry(req, res);
  if (!entry) return;
  res.json({
    code: entry.code,
    expiresAt: entry.expires,
    files: filePayload(entry),
  });
});

function sendDownload(req, res) {
  const entry = getEntry(req, res);
  if (!entry) return;
  const idx = req.params.index != null ? Number(req.params.index) : 0;
  if (!Number.isInteger(idx) || idx < 0 || idx >= entry.files.length) {
    return res.status(404).json({ error: 'Файл не найден' });
  }
  const file = entry.files[idx];
  const full = path.join(UPLOAD_DIR, file.stored);
  if (!fs.existsSync(full)) {
    return res.status(404).json({ error: 'Файл отсутствует на сервере' });
  }
  res.download(full, path.basename(file.name));
}

app.get('/api/download/:code', sendDownload);
app.get('/api/download/:code/:index', sendDownload);

app.get('/api/zip/:code', (req, res) => {
  const entry = getEntry(req, res);
  if (!entry) return;
  if (!entry.files.length) {
    return res.status(404).json({ error: 'Нет файлов для скачивания' });
  }
  const zipName = `filedrop-${entry.code}.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
  res.setHeader('Cache-Control', 'no-store');

  const archive = new ZipArchive({ store: true, highWaterMark: 1024 * 1024 });
  archive.on('error', (err) => {
    console.error('zip error', err);
    if (!res.headersSent) res.status(500).json({ error: 'Ошибка сборки архива' });
    else res.destroy();
  });
  req.on('close', () => { try { archive.destroy(); } catch {} });
  archive.pipe(res);
  const used = new Set();
  for (const f of entry.files) {
    const full = path.join(UPLOAD_DIR, f.stored);
    if (!fs.existsSync(full)) continue;
    archive.file(full, { name: uniqueZipName(used, f.name) });
  }
  archive.finalize();
});

app.get('/api/thumb/:code/:index', async (req, res) => {
  const entry = getEntry(req, res);
  if (!entry) return;
  const idx = Number(req.params.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= entry.files.length) {
    return res.status(404).json({ error: 'Файл не найден' });
  }
  const file = entry.files[idx];
  if (!isImageName(file.name)) {
    return res.status(404).json({ error: 'Нет превью' });
  }
  const dest = path.join(THUMB_DIR, file.stored + '.jpg');
  const src = path.join(UPLOAD_DIR, file.stored);
  if (!fs.existsSync(src)) return res.status(404).json({ error: 'Файл отсутствует на сервере' });

  if (!fs.existsSync(dest)) {
    if (!sharp) return res.status(404).json({ error: 'Превью недоступно' });
    try {
      await sharp(src)
        .rotate()
        .resize(128, 128, { fit: 'cover' })
        .jpeg({ quality: 70 })
        .toFile(dest);
    } catch (err) {
      return res.status(404).json({ error: 'Не удалось создать превью' });
    }
  }
  res.type('image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(dest).pipe(res);
});

app.get('/d/:code', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`filedrop listening on ${PORT}, max=${MAX_BYTES} files=${MAX_FILES} chunk=${MAX_CHUNK} ttl=${TTL_MS}`);
});
