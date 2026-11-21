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
const MAX_CHUNK = Number(process.env.MAX_CHUNK || 8 * 1024 * 1024); // 8 MB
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
/** @typedef {{ code:string, files:DropFile[], created:number, expires:number, pending:Record<string,{name:string,size:number,received:number,tmp:string}> }} Drop */

/** @type {Record<string, Drop>} */
let store = {};

function loadMeta() {
  try {
    if (fs.existsSync(META_FILE)) {
      const raw = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
      store = raw || {};
      for (const entry of Object.values(store)) {
        if (!entry.pending) entry.pending = {};
        if (!Array.isArray(entry.files)) entry.files = [];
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
    ttlHours: Math.round(TTL_MS / (60 * 60 * 1000)),
    ttlMs: TTL_MS,
  };
}

function sanitizeName(name) {
  let n = String(name || 'file').replace(/\\/g, '/');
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

app.get('/health', (_req, res) => {
  res.json({ ok: true, ...publicLimits(), usedBytes: usedBytes() });
});

app.get('/api/config', (_req, res) => {
  res.json(publicLimits());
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

app.post('/api/file/:code', (req, res) => {
  const entry = getEntry(req, res);
  if (!entry) return;

  let bb;
  try {
    bb = busboy({
      headers: req.headers,
      limits: { files: 1, fileSize: MAX_CHUNK, fields: 20, fieldSize: 16 * 1024 },
    });
  } catch (err) {
    return res.status(400).json({ error: 'Некорректный запрос загрузки' });
  }

  const fields = {};
  let fileStream = null;
  let fileTooLarge = false;
  let settled = false;

  const fail = (status, error, cleanup) => {
    if (settled) return;
    settled = true;
    try { if (cleanup) cleanup(); } catch {}
    try { req.unpipe(bb); bb.destroy(); } catch {}
    if (!res.headersSent) res.status(status).json({ error });
  };

  bb.on('field', (name, val) => { fields[name] = val; });

  bb.on('file', (_name, stream, info) => {
    fileStream = stream;
    stream.pause();
    stream.on('limit', () => { fileTooLarge = true; stream.unpipe(); stream.resume(); });

    const onFields = () => {
      const name = sanitizeName(fields.name || info.filename || 'file');
      const totalSize = Number(fields.size);
      const offset = Number(fields.offset || 0);
      let uploadId = String(fields.uploadId || '').replace(/[^A-Za-z0-9_-]/g, '');

      if (!Number.isFinite(totalSize) || totalSize < 0) {
        return fail(400, 'Не указан размер файла', () => stream.resume());
      }
      if (totalSize > MAX_BYTES) {
        return fail(400, `Файл слишком большой (лимит ${Math.round(MAX_BYTES / (1024 * 1024))} МБ)`, () => stream.resume());
      }
      if (!Number.isInteger(offset) || offset < 0) {
        return fail(400, 'Некорректный offset', () => stream.resume());
      }

      if (entry.files.length >= MAX_FILES) {
        return fail(400, `Слишком много файлов (лимит ${MAX_FILES})`, () => stream.resume());
      }

      let pending = uploadId ? entry.pending[uploadId] : null;
      if (!pending) {
        if (offset !== 0) {
          return fail(400, 'Сначала отправьте начало файла', () => stream.resume());
        }
        if (dropBytes(entry) + totalSize > MAX_BYTES) {
          return fail(400, `Превышен лимит пакета ${Math.round(MAX_BYTES / (1024 * 1024))} МБ`, () => stream.resume());
        }
        if (usedBytes() + totalSize > MAX_TOTAL_DISK) {
          return fail(507, 'На сервере временно нет места, попробуйте позже', () => stream.resume());
        }
        uploadId = nanoid(16);
        pending = { name, size: totalSize, received: 0, tmp: `${entry.code}-${uploadId}` };
        entry.pending[uploadId] = pending;
      }

      if (pending.size !== totalSize || sanitizeName(pending.name) !== name) {
        if (pending.size !== totalSize) {
          return fail(400, 'Размер файла не совпадает', () => stream.resume());
        }
      }
      if (offset !== pending.received) {
        return fail(409, 'Неверный порядок частей файла', () => stream.resume());
      }

      const tmpPath = path.join(TMP_DIR, pending.tmp);
      const ws = fs.createWriteStream(tmpPath, { flags: offset === 0 ? 'w' : 'a' });
      stream.pipe(ws);
      stream.resume();

      ws.on('error', () => fail(500, 'Ошибка записи на диск', () => { try { stream.unpipe(ws); } catch {} stream.resume(); }));
      stream.on('error', () => fail(500, 'Ошибка загрузки', () => { try { ws.destroy(); } catch {} }));

      ws.on('finish', () => {
        if (settled) return;
        if (fileTooLarge) {
          return fail(400, `Часть файла больше ${Math.round(MAX_CHUNK / (1024 * 1024))} МБ`);
        }
        let received;
        try {
          received = fs.statSync(tmpPath).size;
        } catch {
          return fail(500, 'Ошибка записи на диск');
        }
        pending.received = received;
        pending.name = name;

        if (received > pending.size) {
          unlinkQuiet(tmpPath);
          delete entry.pending[uploadId];
          return fail(400, 'Получено больше данных, чем размер файла');
        }

        if (received === pending.size) {
          const stored = `${Date.now()}-${nanoid(10)}`;
          const dest = path.join(UPLOAD_DIR, stored);
          try {
            fs.renameSync(tmpPath, dest);
          } catch {
            return fail(500, 'Ошибка сохранения файла');
          }
          delete entry.pending[uploadId];
          entry.files.push({ name, stored, size: pending.size });
          saveMeta();
          settled = true;
          return res.json({
            complete: true,
            uploadId,
            received,
            index: entry.files.length - 1,
            name,
            size: pending.size,
            totalFiles: entry.files.length,
            totalBytes: dropBytes(entry),
          });
        }

        settled = true;
        res.json({
          complete: false,
          uploadId,
          received,
          name,
          size: pending.size,
          totalFiles: entry.files.length,
          totalBytes: dropBytes(entry),
        });
      });
    };

    // Fields may arrive after the file in some clients; wait a tick for busboy fields
    // In typical FormData, fields are sent first if we append them first. Still, buffer until 'finish' of fields.
    if (fields.size != null) onFields();
    else bb.once('file-fields-ready', onFields);
  });

  bb.on('fieldsLimit', () => fail(400, 'Слишком много полей'));
  bb.on('filesLimit', () => fail(400, 'В запросе допустим один файл'));
  bb.on('error', () => fail(400, 'Ошибка разбора загрузки'));
  bb.on('finish', () => {
    if (!fileStream && fields.size != null && Number(fields.size) === 0) {
      // empty file, no file part
      const fake = { filename: fields.name || 'file' };
      // reuse logic via a tiny empty write — handled below if no stream
    }
    if (!fileStream) {
      // Allow 0-byte file without a file part
      const name = sanitizeName(fields.name || 'file');
      const totalSize = Number(fields.size);
      const offset = Number(fields.offset || 0);
      if (totalSize === 0 && offset === 0 && !settled) {
        if (entry.files.length >= MAX_FILES) return fail(400, `Слишком много файлов (лимит ${MAX_FILES})`);
        if (dropBytes(entry) > MAX_BYTES) return fail(400, 'Превышен лимит пакета');
        const stored = `${Date.now()}-${nanoid(10)}`;
        fs.writeFileSync(path.join(UPLOAD_DIR, stored), '');
        entry.files.push({ name, stored, size: 0 });
        saveMeta();
        settled = true;
        return res.json({
          complete: true,
          received: 0,
          index: entry.files.length - 1,
          name,
          size: 0,
          totalFiles: entry.files.length,
          totalBytes: dropBytes(entry),
        });
      }
      if (!settled) fail(400, 'Файл не получен');
    }
  });

  // If fields finish before we start writing, signal the file handler
  const maybeReady = () => {
    if (fields.size != null) bb.emit('file-fields-ready');
  };
  bb.on('field', maybeReady);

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
  console.log(`filedrop listening on ${PORT}, max=${MAX_BYTES} files=${MAX_FILES} ttl=${TTL_MS}`);
});
