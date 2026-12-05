import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { attachmentStorageFile, attachmentStorageRoot } from './attachment-storage.js';

export interface AttachmentObjectStore {
  readonly driver: 'local' | 'supabase';
  put(key: string, bytes: Buffer, mimeType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
}

export class LocalAttachmentStore implements AttachmentObjectStore {
  readonly driver = 'local';
  constructor(private readonly root: string) {}
  async put(key: string, bytes: Buffer) {
    const path = attachmentStorageFile(this.root, key);
    await mkdir(this.root, { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }
  async get(key: string) {
    try {
      return await readFile(attachmentStorageFile(this.root, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new NotFoundException('Tệp không còn trong bộ lưu trữ');
      throw new ServiceUnavailableException('Không thể đọc bộ lưu trữ tệp');
    }
  }
  async remove(key: string) {
    try {
      await unlink(attachmentStorageFile(this.root, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

// REST keeps the existing backend API and KanbanGit JWT authorization intact.
// The privileged key never reaches the browser or any public object URL.
export class SupabaseAttachmentStore implements AttachmentObjectStore {
  readonly driver = 'supabase';
  private readonly baseUrl: string;
  private readonly bucket: string;
  private readonly secret: string;

  constructor(config: ConfigService) {
    const url = new URL(config.get<string>('SUPABASE_URL') || 'https://invalid.invalid');
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      url.hostname === 'invalid.invalid'
    )
      throw new Error('SUPABASE_URL phải là HTTPS project URL hợp lệ.');
    this.baseUrl = `${url.origin}/storage/v1`;
    this.bucket = config.get<string>('SUPABASE_ATTACHMENT_BUCKET')?.trim() || 'attachments';
    this.secret = config.get<string>('SUPABASE_SERVICE_ROLE_KEY')?.trim() || '';
    if (!/^[a-zA-Z0-9_-]+$/.test(this.bucket))
      throw new Error('SUPABASE_ATTACHMENT_BUCKET không hợp lệ.');
    if (!this.secret) throw new Error('Thiếu SUPABASE_SERVICE_ROLE_KEY cho attachment storage.');
  }

  private objectPath(key: string) {
    // Reuse the UUID constraint, but never build an object path from a filename.
    attachmentStorageFile('/', key);
    return `/object/${this.bucket}/${key}`;
  }

  private async request(path: string, init: RequestInit = {}, missingAllowed = false) {
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        redirect: 'error',
        headers: {
          apikey: this.secret,
          Authorization: `Bearer ${this.secret}`,
          ...init.headers,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) return response;
      const detail = (await response.json().catch(() => ({}))) as {
        statusCode?: string | number;
        code?: string;
      };
      if (
        missingAllowed &&
        (response.status === 404 ||
          String(detail.statusCode) === '404' ||
          detail.code === 'NoSuchKey' ||
          detail.code === 'not_found')
      )
        throw new NotFoundException('Tệp không còn trong bộ lưu trữ');
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
    }
    // Do not expose provider responses, URLs or credentials in logs/errors.
    throw new ServiceUnavailableException('Dịch vụ lưu trữ tệp tạm thời không khả dụng');
  }

  private async ensurePrivateBucket() {
    const response = await this.request(`/bucket/${this.bucket}`);
    const bucket = (await response.json().catch(() => null)) as { public?: boolean } | null;
    if (!bucket || bucket.public !== false)
      throw new ServiceUnavailableException('Bucket attachment phải được cấu hình private');
  }

  async put(key: string, bytes: Buffer, mimeType: string) {
    const path = this.objectPath(key);
    await this.ensurePrivateBucket();
    const response = await this.request(path, {
      method: 'POST',
      headers: { 'Content-Type': mimeType, 'x-upsert': 'false' },
      body: new Uint8Array(bytes),
    });
    await response.body?.cancel().catch(() => undefined);
  }
  async get(key: string) {
    const path = this.objectPath(key);
    await this.ensurePrivateBucket();
    const response = await this.request(path, {}, true);
    try {
      return Buffer.from(await response.arrayBuffer());
    } catch {
      throw new ServiceUnavailableException('Không thể tải tệp từ bộ lưu trữ');
    }
  }
  async remove(key: string) {
    const path = this.objectPath(key);
    await this.ensurePrivateBucket();
    try {
      const response = await this.request(path, { method: 'DELETE' }, true);
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
  }
}

export function createAttachmentStore(config = new ConfigService()): AttachmentObjectStore {
  const environment = config.get<string>('NODE_ENV');
  const driver =
    config.get<string>('ATTACHMENT_STORAGE_DRIVER')?.trim() ||
    (environment === 'production' ? 'supabase' : 'local');
  if (driver === 'supabase') return new SupabaseAttachmentStore(config);
  if (driver !== 'local') throw new Error('ATTACHMENT_STORAGE_DRIVER phải là local hoặc supabase.');
  return new LocalAttachmentStore(
    attachmentStorageRoot(config.get<string>('ATTACHMENT_STORAGE_PATH'), environment),
  );
}
