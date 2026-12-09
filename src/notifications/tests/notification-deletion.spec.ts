import 'reflect-metadata';

import { describe, it, expect, vi } from 'vitest';

import { plainToInstance } from 'class-transformer';

import { validate } from 'class-validator';

import { NotificationsController } from '../controllers/notifications.controller.js';

import { DeleteNotificationsDto } from '../dto/delete-notifications.dto.js';

import type { User } from '../../generated/prisma/client.js';

import { Test } from '@nestjs/testing';

import { ValidationPipe } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import request from 'supertest';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

const a = '11111111-1111-4111-8111-111111111111',
  b = '22222222-2222-4222-8222-222222222222';

function fixture() {
  const rows = [
    { id: a, userId: 'me', inApp: true, eventKey: 'deadline-once' },
    { id: b, userId: 'other', inApp: true, eventKey: 'mention-once' },
  ];
  const outbox = [{ notificationId: a, status: 'PENDING' }];
  const updateMany = vi.fn(
    async ({
      where,
      data,
    }: {
      where: { userId: string; id?: string | { in: string[] }; inApp: boolean };
      data: { inApp: boolean };
    }) => {
      const matched = rows.filter(
        (r) =>
          r.userId === where.userId &&
          r.inApp === where.inApp &&
          (!where.id ||
            (typeof where.id === 'string' ? r.id === where.id : where.id.in.includes(r.id))),
      );
      matched.forEach((r) => Object.assign(r, data));
      return { count: matched.length };
    },
  );
  const prisma = { notification: { updateMany, deleteMany: vi.fn() } };
  return {
    rows,
    outbox,
    prisma,
    controller: new NotificationsController(prisma as never),
    user: { id: 'me' } as User,
  };
}

describe('dismiss in-app notifications', () => {
  it('enforces guarded HTTP routes, UUID validation and nonempty SELECTED bodies before mutation', async () => {
    const f = fixture();
    const module = await Test.createTestingModule({
      controllers: [NotificationsController],
      providers: [{ provide: PrismaService, useValue: f.prisma }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context.switchToHttp().getRequest();
          req.user = f.user;
          return req.headers.authorization === 'test';
        },
      })
      .compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    try {
      const api = request(app.getHttpServer());
      expect((await api.delete('/notifications').send({ scope: 'ALL' })).status).toBe(403);
      expect(
        (
          await api
            .delete('/notifications')
            .set('Authorization', 'test')
            .send({ scope: 'SELECTED', ids: [] })
        ).status,
      ).toBe(400);
      expect((await api.delete('/notifications/bad').set('Authorization', 'test')).status).toBe(
        400,
      );
      expect(f.prisma.notification.updateMany).not.toHaveBeenCalled();
      expect((await api.delete(`/notifications/${b}`).set('Authorization', 'test')).status).toBe(
        404,
      );
      expect(
        (
          await api
            .delete('/notifications')
            .set('Authorization', 'test')
            .send({ scope: 'SELECTED', ids: [a] })
        ).body,
      ).toEqual({ count: 1 });
      expect(f.rows[1].inApp).toBe(true);
    } finally {
      await app.close();
    }
  });
  it('dismisses only the current user row and preserves event deduplication and email outbox', async () => {
    const f = fixture();
    await expect(f.controller.removeMany(f.user, { scope: 'SELECTED', ids: [] })).rejects.toThrow();
    expect(await f.controller.remove(f.user, a)).toEqual({ id: a });
    expect(f.rows[0]).toMatchObject({ inApp: false, eventKey: 'deadline-once' });
    expect(f.outbox).toEqual([{ notificationId: a, status: 'PENDING' }]);
    expect(f.prisma.notification.deleteMany).not.toHaveBeenCalled();
    await expect(f.controller.remove(f.user, b)).rejects.toThrow('Không tìm thấy');
    expect(f.rows[1].inApp).toBe(true);
  });
  it('ignores IDs belonging to others in bulk-selected requests', async () => {
    const f = fixture();
    expect(await f.controller.removeMany(f.user, { scope: 'SELECTED', ids: [a, b] })).toEqual({
      count: 1,
    });
    expect(f.rows[1].inApp).toBe(true);
    expect(f.prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { userId: 'me', inApp: true, id: { in: [a, b] } },
      data: { inApp: false },
    });
  });
  it('clears all own notifications, including rows beyond the 100-item display limit', async () => {
    const f = fixture();
    for (let i = 0; i < 110; i++)
      f.rows.push({ id: String(i), userId: 'me', inApp: true, eventKey: `event-${i}` });
    expect(await f.controller.removeMany(f.user, { scope: 'ALL' })).toEqual({ count: 111 });
    expect(f.rows.filter((r) => r.userId === 'me').every((r) => !r.inApp)).toBe(true);
    expect(f.rows[1].inApp).toBe(true);
  });
  it('never treats an empty or missing selection as clear-all', async () => {
    for (const input of [
      { scope: 'SELECTED' },
      { scope: 'SELECTED', ids: [] },
      { scope: 'SELECTED', ids: ['bad'] },
      { scope: 'SELECTED', ids: [a, a] },
      { scope: 'OTHER' },
    ])
      expect(await validate(plainToInstance(DeleteNotificationsDto, input))).not.toHaveLength(0);
    expect(await validate(plainToInstance(DeleteNotificationsDto, { scope: 'ALL' }))).toHaveLength(
      0,
    );
    expect(
      await validate(plainToInstance(DeleteNotificationsDto, { scope: 'SELECTED', ids: [a] })),
    ).toHaveLength(0);
    const f = fixture();
    await expect(f.controller.removeMany(f.user, { scope: 'ALL', ids: [a] })).rejects.toThrow();
    expect(f.prisma.notification.updateMany).not.toHaveBeenCalled();
  });
});
