import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '@nestjs/config';

import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import {
  createAttachmentStore,
  LocalAttachmentStore,
  SupabaseAttachmentStore,
} from '../adapters/attachment-object-store.js';

import { CommentsService } from '../services/comments.service.js';

import type { CollaborationAccess } from '../../collaboration/services/collaboration-access.service.js';

import type { User } from '../../generated/prisma/client.js';

const key = '11111111-1111-4111-8111-111111111111';

const config = () =>
  new ConfigService({
    NODE_ENV: 'production',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'server-secret',
    SUPABASE_ATTACHMENT_BUCKET: 'attachments',
  });

const privateBucket = () => Response.json({ public: false });

afterEach(() => vi.unstubAllGlobals());

describe('Supabase attachment storage', () => {
  it('uses Supabase by default in production and local storage in development', () => {
    expect(createAttachmentStore(config())).toBeInstanceOf(SupabaseAttachmentStore);
    expect(
      createAttachmentStore(
        new ConfigService({ NODE_ENV: 'development', ATTACHMENT_STORAGE_DRIVER: 'local' }),
      ),
    ).toBeInstanceOf(LocalAttachmentStore);
  });
  it('requires credentials and rejects unknown drivers and unsafe URLs/bucket names', () => {
    expect(() => createAttachmentStore(new ConfigService({ NODE_ENV: 'production' }))).toThrow(
      'SUPABASE_URL',
    );
    expect(() =>
      createAttachmentStore(new ConfigService({ ATTACHMENT_STORAGE_DRIVER: 'other' })),
    ).toThrow('DRIVER');
    for (const [field, value] of [
      ['SUPABASE_URL', 'http://example.supabase.co'],
      ['SUPABASE_URL', 'https://user:password@example.supabase.co'],
      ['SUPABASE_URL', 'https://example.supabase.co/other'],
      ['SUPABASE_SERVICE_ROLE_KEY', ''],
      ['SUPABASE_ATTACHMENT_BUCKET', '../other'],
    ]) {
      const c = config();
      c.set(field, value);
      expect(() => createAttachmentStore(c)).toThrow(field);
    }
  });
  it('uploads without overwrite using private storage and backend credentials', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(privateBucket())
      .mockResolvedValueOnce(Response.json({ Key: key }));
    vi.stubGlobal('fetch', fetcher);
    await createAttachmentStore(config()).put(key, Buffer.from('text'), 'text/plain');
    const [url, options] = fetcher.mock.calls[1];
    expect(url).toBe(`https://example.supabase.co/storage/v1/object/attachments/${key}`);
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('error');
    expect(options.headers).toMatchObject({
      Authorization: 'Bearer server-secret',
      apikey: 'server-secret',
      'x-upsert': 'false',
      'Content-Type': 'text/plain',
    });
    expect(Buffer.from(options.body).toString()).toBe('text');
  });
  it('refuses a public bucket before accessing any object', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ public: true }));
    vi.stubGlobal('fetch', fetcher);
    await expect(createAttachmentStore(config()).get(key)).rejects.toThrow('private');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('downloads binary content and rejects invalid keys before calling storage', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(privateBucket())
      .mockResolvedValueOnce(new Response(new Uint8Array([0, 1, 255])));
    vi.stubGlobal('fetch', fetcher);
    const store = createAttachmentStore(config());
    expect(await store.get(key)).toEqual(Buffer.from([0, 1, 255]));
    await expect(store.get('../other')).rejects.toThrow('Storage key');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    [404, {}],
    [400, { statusCode: '404' }],
    [400, { code: 'NoSuchKey' }],
  ])('maps missing object %s to 404; removal is idempotent', async (status, body) => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(privateBucket())
      .mockResolvedValueOnce(Response.json(body, { status }))
      .mockResolvedValueOnce(privateBucket())
      .mockResolvedValueOnce(Response.json(body, { status }));
    vi.stubGlobal('fetch', fetcher);
    const store = createAttachmentStore(config());
    await expect(store.get(key)).rejects.toBeInstanceOf(NotFoundException);
    await expect(store.remove(key)).resolves.toBeUndefined();
    expect(fetcher.mock.calls[3][1].method).toBe('DELETE');
  });
  it.each([401, 403, 429, 500])(
    'does not mistake provider error %s for missing file or expose its body',
    async (status) => {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(privateBucket())
        .mockResolvedValueOnce(Response.json({ message: 'server-secret' }, { status }));
      vi.stubGlobal('fetch', fetcher);
      const error = await createAttachmentStore(config())
        .get(key)
        .catch((e) => e);
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(error.message).not.toContain('server-secret');
    },
  );
  it('sanitizes network failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network server-secret')));
    await expect(createAttachmentStore(config()).get(key)).rejects.toThrow(
      'tạm thời không khả dụng',
    );
  });
});

describe('attachment authorization and compensation', () => {
  const user = { id: 'viewer' } as User;
  const file = {
    originalname: 'notes.txt',
    mimetype: 'text/plain',
    size: 4,
    buffer: Buffer.from('text'),
  };
  function service(tx: object, canManage = true) {
    const access = {
      transaction: vi.fn(async (_u, _r, callback) => callback(tx, { id: 'viewer' })),
      canManage: () => canManage,
    } as unknown as CollaborationAccess;
    return new CommentsService(access, config());
  }
  it('does not access storage when project membership is denied', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const access = {
      transaction: vi.fn().mockRejectedValue(new ForbiddenException()),
    } as unknown as CollaborationAccess;
    const comments = new CommentsService(access, config());
    await expect(comments.upload(user, 'project', 'comment', file)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(comments.download(user, 'project', 'attachment')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(comments.removeAttachment(user, 'project', 'attachment')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not upload or delete objects for another comment author', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const comments = service(
      { comment: { findFirst: async () => ({ authorId: 'other' }) } },
      false,
    );
    await expect(comments.upload(user, 'project', 'comment', file)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('removes a newly uploaded object if metadata creation rolls back', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(privateBucket())
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(privateBucket())
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    const comments = service({
      comment: { findFirst: async () => ({ authorId: 'viewer' }) },
      attachment: { create: vi.fn().mockRejectedValue(new Error('metadata failure')) },
    });
    await expect(comments.upload(user, 'project', 'comment', file)).rejects.toThrow(
      'metadata failure',
    );
    expect(fetcher.mock.calls[3][1].method).toBe('DELETE');
    expect(fetcher.mock.calls[3][0]).toBe(fetcher.mock.calls[1][0]);
  });
  it('does not delete an existing object when the upload itself fails', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(privateBucket())
      .mockResolvedValueOnce(Response.json({}, { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    const create = vi.fn();
    const comments = service({
      comment: { findFirst: async () => ({ authorId: 'viewer' }) },
      attachment: { create },
    });
    await expect(comments.upload(user, 'project', 'comment', file)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(create).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
