import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '@nestjs/config';

import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';

import { tmpdir } from 'node:os';

import { join, resolve } from 'node:path';

import { attachmentStorageFile, attachmentStorageRoot } from '../utils/attachment-storage.js';

import { CommentsService } from '../services/comments.service.js';

import type { CollaborationAccess } from '../../collaboration/services/collaboration-access.service.js';

import type { Prisma, RepositoryMember, User } from '../../generated/prisma/client.js';

describe('durable attachment root', () => {
  const temporaryRoots: string[] = [];
  afterEach(async () => {
    for (const root of temporaryRoots.splice(0)) {
      for (const file of await readdir(root)) await unlink(attachmentStorageFile(root, file));
      await rmdir(root);
    }
  });
  it('requires explicit absolute production storage and rejects relative paths', () => {
    expect(() => attachmentStorageRoot(undefined, 'production')).toThrow('ATTACHMENT_STORAGE_PATH');
    expect(() => attachmentStorageRoot('uploads', 'production')).toThrow('tuyệt đối');
    expect(() => attachmentStorageRoot('../uploads', 'development')).toThrow('tuyệt đối');
    expect(attachmentStorageRoot(undefined, 'test')).toBe(
      join(process.cwd(), 'uploads', 'attachments'),
    );
    expect(attachmentStorageRoot(resolve('persistent'), 'production')).toBe(resolve('persistent'));
  });
  it.each(['../secret', '/etc/passwd', '..\\secret', 'other.txt'])(
    'rejects non-UUID storage key %s',
    (key) => {
      expect(() => attachmentStorageFile(resolve('persistent'), key)).toThrow('Storage key');
    },
  );
  it('preserves upload across service recreation and cleans up after metadata failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kanbangit-attachments-'));
    temporaryRoots.push(root);
    let metadata: { storageKey: string; id: string; commentId: string } | undefined;
    const tx = {
      comment: {
        findFirst: vi.fn(async () => ({ id: 'comment', issueId: 'issue', authorId: 'author' })),
      },
      attachment: {
        create: vi.fn(async ({ data }: { data: { storageKey: string; commentId: string } }) => {
          metadata = { id: 'attachment', ...data };
          return metadata;
        }),
        findFirst: vi.fn(async () => metadata),
        delete: vi.fn(),
      },
    };
    const access = {
      transaction: vi.fn(
        async (
          _user: User,
          _repo: string,
          action: (client: Prisma.TransactionClient, viewer: RepositoryMember) => unknown,
        ) =>
          action(tx as unknown as Prisma.TransactionClient, { id: 'author' } as RepositoryMember),
      ),
      canManage: vi.fn(() => true),
    } as unknown as CollaborationAccess;
    const config = new ConfigService({
      ATTACHMENT_STORAGE_DRIVER: 'local',
      ATTACHMENT_STORAGE_PATH: root,
      NODE_ENV: 'production',
    });
    const first = new CommentsService(access, config);
    const user = { id: 'user' } as User;
    const buffer = Buffer.from('persistent contents');
    const file = { originalname: 'notes.txt', mimetype: 'text/plain', buffer, size: buffer.length };
    await first.upload(user, 'project', 'comment', file);
    const key = metadata!.storageKey;
    expect(await readFile(attachmentStorageFile(root, key))).toEqual(buffer);
    const afterRestart = new CommentsService(access, config);
    expect((await afterRestart.download(user, 'project', 'attachment')).buffer).toEqual(buffer);
    tx.attachment.create.mockRejectedValueOnce(new Error('metadata failed'));
    await expect(afterRestart.upload(user, 'project', 'comment', file)).rejects.toThrow(
      'metadata failed',
    );
    expect(await readdir(root)).toEqual([key]);
    await afterRestart.removeAttachment(user, 'project', 'attachment');
    expect(await readdir(root)).toEqual([]);
  });
});
