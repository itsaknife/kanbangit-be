export interface AttachmentObjectStore {
  readonly driver: 'local' | 'supabase';
  put(key: string, bytes: Buffer, mimeType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
}
