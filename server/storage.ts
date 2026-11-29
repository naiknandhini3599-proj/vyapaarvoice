import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getSupabaseAdminClient } from './supabase.ts';

export const STORAGE_BUCKET = 'vyapaar-assets';
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

export type AssetFolder = 'products' | 'logos' | 'cards';

const ALLOWED_MIME_MAP: Record<string, { ext: 'jpg' | 'png' | 'webp'; mime: string }> = {
  'image/jpeg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/jpg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/png': { ext: 'png', mime: 'image/png' },
  'image/webp': { ext: 'webp', mime: 'image/webp' },
};

const VALID_FOLDERS = new Set<AssetFolder>(['products', 'logos', 'cards']);

let bucketEnsured = false;

export function getUploadsRootDir(): string {
  const base = process.env.DATA_DIR?.trim() || path.join(process.cwd(), 'data');
  return path.resolve(base, 'uploads');
}

function sniffImageMagic(buffer: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function sanitizeFolder(folder: unknown): AssetFolder {
  if (typeof folder === 'string' && VALID_FOLDERS.has(folder as AssetFolder)) {
    return folder as AssetFolder;
  }
  return 'products';
}

export function decodeAndValidateImagePayload(input: {
  dataUrl?: string;
  base64?: string;
  mimeType?: string;
}): { buffer: Buffer; mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; ext: 'jpg' | 'png' | 'webp' } {
  let declaredMime = (input.mimeType || '').trim().toLowerCase();
  let rawBase64 = (input.base64 || '').trim();

  if (typeof input.dataUrl === 'string' && input.dataUrl.trim()) {
    const trimmed = input.dataUrl.trim();
    const match = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/.exec(trimmed);
    if (!match) {
      throw new Error('Invalid image data URI format.');
    }
    declaredMime = match[1].toLowerCase();
    rawBase64 = match[2];
  }

  if (!rawBase64) {
    throw new Error('Image payload is empty.');
  }

  const mimeMeta = ALLOWED_MIME_MAP[declaredMime];
  if (!mimeMeta) {
    throw new Error('Unsupported image format. Please upload a JPEG, PNG, or WebP image.');
  }

  // Reject excessively large base64 strings before decoding (~1.37x overhead)
  if (rawBase64.length > Math.ceil(MAX_IMAGE_BYTES * 1.45)) {
    throw new Error('Image exceeds maximum allowed size of 5 MB.');
  }

  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error('Image size must be between 1 byte and 5 MB.');
  }

  const sniffed = sniffImageMagic(buffer);
  if (!sniffed) {
    throw new Error('Uploaded file content is not a valid JPEG, PNG, or WebP image.');
  }
  if (sniffed !== mimeMeta.mime) {
    throw new Error('Image file content does not match the declared image format.');
  }

  return {
    buffer,
    mimeType: sniffed,
    ext: ALLOWED_MIME_MAP[sniffed].ext,
  };
}

async function ensureSupabaseBucket(): Promise<boolean> {
  const admin = getSupabaseAdminClient();
  if (!admin) return false;
  if (bucketEnsured) return true;

  try {
    const { data: buckets, error } = await admin.storage.listBuckets();
    if (error) return false;
    const exists = (buckets || []).some((b) => b.id === STORAGE_BUCKET || b.name === STORAGE_BUCKET);
    if (!exists) {
      const { error: createErr } = await admin.storage.createBucket(STORAGE_BUCKET, {
        public: true,
        fileSizeLimit: MAX_IMAGE_BYTES,
        allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
      });
      if (createErr && !/already exists/i.test(createErr.message)) {
        return false;
      }
    }
    bucketEnsured = true;
    return true;
  } catch {
    return false;
  }
}

function sanitizeBusinessSegment(businessId: string): string {
  const clean = businessId.trim();
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) {
    throw new Error('Invalid business scope for media storage.');
  }
  return clean;
}

export async function uploadBusinessAsset(params: {
  businessId: string;
  folder: AssetFolder;
  dataUrl?: string;
  base64?: string;
  mimeType?: string;
  preferLocal?: boolean;
}): Promise<{ url: string; path: string; provider: 'supabase' | 'local'; sizeBytes: number; mimeType: string }> {
  const safeBizId = sanitizeBusinessSegment(params.businessId);
  const safeFolder = sanitizeFolder(params.folder);
  const { buffer, mimeType, ext } = decodeAndValidateImagePayload({
    dataUrl: params.dataUrl,
    base64: params.base64,
    mimeType: params.mimeType,
  });

  const fileName = `${crypto.randomUUID()}.${ext}`;
  const objectPath = `${safeBizId}/${safeFolder}/${fileName}`;

  const admin = !params.preferLocal ? getSupabaseAdminClient() : null;
  if (admin) {
    const ready = await ensureSupabaseBucket();
    if (ready) {
      const { error: uploadErr } = await admin.storage.from(STORAGE_BUCKET).upload(objectPath, buffer, {
        contentType: mimeType,
        cacheControl: '31536000',
        upsert: false,
      });
      if (!uploadErr) {
        const { data: publicData } = admin.storage.from(STORAGE_BUCKET).getPublicUrl(objectPath);
        return {
          url: publicData.publicUrl,
          path: objectPath,
          provider: 'supabase',
          sizeBytes: buffer.length,
          mimeType,
        };
      }
    }
  }

  // Fallback to local filesystem (Demo Mode or when Supabase Storage is unavailable)
  const rootDir = getUploadsRootDir();
  const targetDir = path.resolve(rootDir, safeBizId, safeFolder);
  if (!targetDir.startsWith(rootDir + path.sep)) {
    throw new Error('Resolved upload directory escaped root storage boundary.');
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.resolve(targetDir, fileName);
  if (!targetFile.startsWith(targetDir + path.sep)) {
    throw new Error('Resolved upload file path escaped boundary.');
  }
  fs.writeFileSync(targetFile, buffer);

  return {
    url: `/api/uploads/${encodeURIComponent(safeBizId)}/${encodeURIComponent(safeFolder)}/${encodeURIComponent(fileName)}`,
    path: objectPath,
    provider: 'local',
    sizeBytes: buffer.length,
    mimeType,
  };
}

export function extractStorageObjectPathFromUrl(urlOrPath: string): string | null {
  const raw = urlOrPath.trim();
  if (!raw) return null;
  if (raw.startsWith('/api/uploads/')) {
    return decodeURIComponent(raw.slice('/api/uploads/'.length));
  }
  const marker = `/storage/v1/object/public/${STORAGE_BUCKET}/`;
  const idx = raw.indexOf(marker);
  if (idx !== -1) {
    return decodeURIComponent(raw.slice(idx + marker.length).split('?')[0]);
  }
  if (/^[a-zA-Z0-9_-]{3,80}\/(products|logos|cards)\/[a-zA-Z0-9._-]+$/.test(raw)) {
    return raw;
  }
  return null;
}

export async function deleteBusinessAsset(params: { businessId: string; objectPathOrUrl: string }): Promise<boolean> {
  const safeBizId = sanitizeBusinessSegment(params.businessId);
  const extracted = extractStorageObjectPathFromUrl(params.objectPathOrUrl);
  if (!extracted) {
    throw new Error('Invalid asset path.');
  }
  const normalized = path.posix.normalize(extracted).replace(/^\/+/, '');
  if (!normalized.startsWith(`${safeBizId}/`) || normalized.includes('..') || normalized.includes('\\')) {
    throw new Error('Access denied: cannot delete asset outside your business scope.');
  }

  let deleted = false;
  const admin = getSupabaseAdminClient();
  if (admin) {
    const { error } = await admin.storage.from(STORAGE_BUCKET).remove([normalized]);
    if (!error) deleted = true;
  }

  const rootDir = getUploadsRootDir();
  const localPath = path.resolve(rootDir, normalized);
  if (localPath.startsWith(rootDir + path.sep) && fs.existsSync(localPath)) {
    fs.unlinkSync(localPath);
    deleted = true;
  }

  return deleted;
}

export function resolveSafeLocalUploadFile(params: {
  businessId: string;
  folder: string;
  fileName: string;
}): { filePath: string; contentType: string } | null {
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(params.businessId)) return null;
  if (!VALID_FOLDERS.has(params.folder as AssetFolder)) return null;
  if (!/^[a-zA-Z0-9._-]+\.(jpg|jpeg|png|webp)$/i.test(params.fileName)) return null;

  const rootDir = getUploadsRootDir();
  const resolved = path.resolve(rootDir, params.businessId, params.folder, params.fileName);
  if (!resolved.startsWith(rootDir + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;

  const ext = path.extname(params.fileName).toLowerCase();
  const contentType =
    ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  return { filePath: resolved, contentType };
}
