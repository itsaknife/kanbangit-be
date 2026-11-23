import { isAbsolute, join, resolve } from 'node:path';

export function attachmentStorageRoot(
  configured: string | undefined,
  environment: string | undefined,
) {
  const path = configured?.trim();
  if (path && !isAbsolute(path))
    throw new Error('ATTACHMENT_STORAGE_PATH phải là đường dẫn tuyệt đối.');
  if (!path && environment === 'production')
    throw new Error('Production cần cấu hình ATTACHMENT_STORAGE_PATH trên ổ lưu trữ bền vững.');
  return path ? resolve(path) : join(process.cwd(), 'uploads', 'attachments');
}

export function attachmentStorageFile(root: string, key: string) {
  // Storage keys are generated UUIDs; never interpret persisted metadata as a path.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key))
    throw new Error('Storage key không hợp lệ.');
  return join(root, key);
}
