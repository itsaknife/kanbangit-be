import 'reflect-metadata';

import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '@nestjs/config';

import { ValidationPipe } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import { Test } from '@nestjs/testing';

import request from 'supertest';

import { AccessService } from '../../access/services/access.service.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import { AiController } from '../controllers/ai.controller.js';

import { DuplicateService } from '../services/duplicate.service.js';

import { EmbeddingService } from '../services/embedding.service.js';

import { WeeklySummaryService } from '../services/weekly-summary.service.js';

const id = '11111111-1111-4111-8111-111111111111';

const user = { id: 'owner' } as User;

function fixture(providerType = 'KANBANGIT') {
  const project = { id, providerType, isPrivate: false, aiDuplicateDetectionEnabled: true };
  const member = { userId: 'owner', role: 'OWNER', isActive: true };
  const db = {
    repository: {
      findUnique: vi.fn(async () => project),
      update: vi.fn(async ({ data }) => Object.assign(project, data)),
    },
    repositoryMember: { findUnique: vi.fn(async () => member) },
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(async (operation) => operation(db)),
  };
  const embeddings = { queueRepo: vi.fn(), embedQuery: vi.fn(async () => Array(768).fill(1)) };
  const gemini = {
    assertProjectAllowed: vi.fn(),
    generateJson: vi.fn(async () => ({ duplicates: [] })),
  };
  const realtime = { emitCollaborationChanged: vi.fn() };
  const service = new DuplicateService(
    new AccessService({} as never, db as never),
    db as never,
    embeddings as never,
    gemini as never,
    new ConfigService({ DUPLICATE_MIN_SIMILARITY: 0 }) as never,
    realtime as never,
  );
  return { project, member, db, embeddings, gemini, realtime, service };
}

describe('Project duplicate detection setting', () => {
  it.each(['GITHUB', 'KANBANGIT'])(
    'Owner can disable and enable %s without calling Gemini',
    async (provider) => {
      const f = fixture(provider);
      expect(await f.service.setEnabled(user, id, false)).toEqual({
        aiDuplicateDetectionEnabled: false,
      });
      expect(f.embeddings.queueRepo).not.toHaveBeenCalled();
      expect(await f.service.setEnabled(user, id, true)).toEqual({
        aiDuplicateDetectionEnabled: true,
      });
      expect(f.embeddings.queueRepo).toHaveBeenCalledWith(id, true);
      expect(f.realtime.emitCollaborationChanged).toHaveBeenCalledTimes(2);
      expect(f.gemini.assertProjectAllowed).not.toHaveBeenCalled();
    },
  );
  it.each(['Member', 'inactive', 'outsider'])(
    'rejects %s before writes or background work',
    async (reason) => {
      const f = fixture();
      if (reason === 'Member') f.member.role = 'MEMBER';
      if (reason === 'inactive') f.member.isActive = false;
      await expect(
        f.service.setEnabled(reason === 'outsider' ? ({ id: 'other' } as User) : user, id, false),
      ).rejects.toMatchObject({ status: 403 });
      expect(f.db.repository.update).not.toHaveBeenCalled();
      expect(f.embeddings.queueRepo).not.toHaveBeenCalled();
    },
  );
  it('does not start indexing or publish if saving fails', async () => {
    const f = fixture();
    f.db.repository.update.mockRejectedValueOnce(Error('DB unavailable'));
    await expect(f.service.setEnabled(user, id, true)).rejects.toThrow('DB unavailable');
    expect(f.embeddings.queueRepo).not.toHaveBeenCalled();
    expect(f.realtime.emitCollaborationChanged).not.toHaveBeenCalled();
  });
  it('skips disabled checks before privacy/key validation, embedding or candidate lookup', async () => {
    const f = fixture();
    f.project.aiDuplicateDetectionEnabled = false;
    const result = await f.service.check(user, id, { title: 'Draft' });
    expect(result).toEqual({
      isDuplicate: false,
      candidates: [],
      skipped: true,
      reason: 'DISABLED',
    });
    expect(f.gemini.assertProjectAllowed).not.toHaveBeenCalled();
    expect(f.embeddings.embedQuery).not.toHaveBeenCalled();
    expect(f.db.$queryRaw).not.toHaveBeenCalled();
    expect(f.gemini.generateJson).not.toHaveBeenCalled();
    await expect(
      f.service.check({ id: 'outsider' } as User, id, { title: 'Draft' }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it.each(['embedding', 'LLM'])('drops warnings if disabled during %s', async (stage) => {
    const f = fixture();
    f.db.$queryRaw.mockResolvedValue([
      { id: 'candidate', title: 'Title', body: '', similarity: 1 },
    ] as never);
    if (stage === 'embedding')
      f.embeddings.embedQuery.mockImplementation(async () => {
        f.project.aiDuplicateDetectionEnabled = false;
        return Array(768).fill(1);
      });
    else
      f.gemini.generateJson.mockImplementation(async () => {
        f.project.aiDuplicateDetectionEnabled = false;
        return { duplicates: [] };
      });
    expect(await f.service.check(user, id, { title: 'Draft' })).toMatchObject({ skipped: true });
    if (stage === 'embedding') expect(f.gemini.generateJson).not.toHaveBeenCalled();
  });
  it('validates HTTP auth, UUID and a strict boolean while leaving summary routes separate', async () => {
    const f = fixture();
    const module = await Test.createTestingModule({
      controllers: [AiController],
      providers: [
        { provide: DuplicateService, useValue: f.service },
        { provide: WeeklySummaryService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest();
          req.user = user;
          return req.headers.authorization === 'owner';
        },
      })
      .compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    try {
      const api = request(app.getHttpServer()),
        url = `/projects/${id}/ai/duplicate-detection`;
      expect((await api.patch(url).send({ enabled: false })).status).toBe(403);
      for (const body of [
        {},
        { enabled: 'false' },
        { enabled: null },
        { enabled: 0 },
        { enabled: true, role: 'OWNER' },
      ])
        expect((await api.patch(url).set('Authorization', 'owner').send(body)).status).toBe(400);
      expect(
        (
          await api
            .patch('/projects/bad/ai/duplicate-detection')
            .set('Authorization', 'owner')
            .send({ enabled: false })
        ).status,
      ).toBe(400);
      const response = await api.patch(url).set('Authorization', 'owner').send({ enabled: false });
      expect(response.status).toBe(200);
      expect(response.body.aiDuplicateDetectionEnabled).toBe(false);
    } finally {
      await app.close();
    }
  });
});

describe('Duplicate embedding pause/resume', () => {
  function worker() {
    const project = { providerType: 'KANBANGIT', aiDuplicateDetectionEnabled: true };
    const db = {
      repository: { findUnique: vi.fn(async () => project) },
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ id: 'issue', title: 'Title', body: '' }])
        .mockResolvedValue([]),
      $executeRaw: vi.fn(),
    };
    const gemini = {
      isConfigured: true,
      assertProjectAllowed: vi.fn(),
      embed: vi.fn(async () => [Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0))]),
    };
    const service = new EmbeddingService(db as never, gemini as never);
    const run = () =>
      (service as unknown as { embedPending(id: string): Promise<void> }).embedPending(id);
    return { project, db, gemini, service, run };
  }
  it('does not query or send disabled Project text, but still invalidates stale vectors', async () => {
    const f = worker();
    f.project.aiDuplicateDetectionEnabled = false;
    await f.run();
    await f.service.invalidate('issue');
    expect(f.db.$queryRaw).not.toHaveBeenCalled();
    expect(f.gemini.embed).not.toHaveBeenCalled();
    expect(f.gemini.assertProjectAllowed).not.toHaveBeenCalled();
    expect(f.db.$executeRaw).toHaveBeenCalledTimes(1);
  });
  it('rechecks settings after selecting a batch, before sending content', async () => {
    const f = worker();
    f.db.$queryRaw.mockReset().mockImplementation(async () => {
      f.project.aiDuplicateDetectionEnabled = false;
      return [{ id: 'issue', title: 'Title', body: '' }];
    });
    await f.run();
    expect(f.gemini.embed).not.toHaveBeenCalled();
  });
  it('stops after an in-flight batch when disabled and does not bypass provider policy', async () => {
    const f = worker();
    f.gemini.embed.mockImplementationOnce(async () => {
      f.project.aiDuplicateDetectionEnabled = false;
      return [Array(768).fill(1)];
    });
    await f.run();
    expect(f.gemini.embed).toHaveBeenCalledTimes(1);
    f.project.aiDuplicateDetectionEnabled = true;
    f.gemini.assertProjectAllowed.mockImplementationOnce(() => {
      throw Error('Privacy blocked');
    });
    await expect(f.run()).rejects.toThrow('Privacy blocked');
    expect(f.gemini.embed).toHaveBeenCalledTimes(1);
  });
  it('retains a resume request while the previous disabled run is finishing', async () => {
    const f = worker();
    let finish!: (project: typeof f.project) => void;
    f.db.repository.findUnique.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.service.queueRepo(id);
    f.service.queueRepo(id, true);
    finish({ ...f.project, aiDuplicateDetectionEnabled: false });
    await vi.waitFor(() => expect(f.gemini.embed).toHaveBeenCalledTimes(1));
  });
});
