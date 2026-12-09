import { Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';

import { accountSessionEvents } from '../../auth/constants/account-session-events.constants.js';

import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { OnGatewayInit } from '@nestjs/websockets';

import type { Server, Socket } from 'socket.io';

import { AccessService } from '../../access/services/access.service.js';

import { SessionService } from '../../auth/services/session.service.js';

import { SOCKET_EVENTS } from '../../common/constants/socket-events.js';
import { repoRoom } from '../../common/utils/repo-room.js';

import type { IssueDto } from '../../common/types/issue.dto.js';

import { SESSION_COOKIE } from '../../common/constants/request.constants.js';

import type { User } from '../../generated/prisma/client.js';

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

/**
 * Đẩy thay đổi issue xuống các trình duyệt đang mở.
 * Mỗi repository là một "phòng" (room); chỉ người có quyền với repository mới vào được phòng.
 */
@WebSocketGateway()
export class RealtimeGateway implements OnGatewayInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  private server!: Server;
  private readonly disconnectDeleted = (id: string) => {
    for (const socket of this.server.sockets.sockets.values()) {
      if ((socket.data.user as User | undefined)?.id === id) socket.disconnect(true);
    }
  };
  onModuleDestroy() {
    accountSessionEvents.off('deleted', this.disconnectDeleted);
  }

  constructor(
    private readonly session: SessionService,
    private readonly access: AccessService,
  ) {}

  /** Chặn kết nối của người chưa đăng nhập (đọc cookie phiên giống như HTTP). */
  afterInit(server: Server): void {
    this.server = server;
    accountSessionEvents.on('deleted', this.disconnectDeleted);
    server.use(async (socket, next) => {
      const token = readCookie(socket.handshake.headers.cookie, SESSION_COOKIE);
      const user = await this.session.verify(token);
      if (!user) return next(new Error('Chưa đăng nhập'));
      socket.data.user = user;
      next();
    });
  }

  @SubscribeMessage(SOCKET_EVENTS.subscribeRepo)
  async subscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() repoId: unknown,
  ): Promise<void> {
    if (typeof repoId !== 'string' || !/^[0-9a-f-]{36}$/i.test(repoId)) return;
    try {
      await this.access.requireMember(client.data.user as User, repoId);
      await client.join(repoRoom(repoId));
    } catch (error) {
      this.logger.debug(`Từ chối vào phòng repo ${repoId}: ${(error as Error).message}`);
    }
  }

  @SubscribeMessage(SOCKET_EVENTS.unsubscribeRepo)
  async unsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() repoId: unknown,
  ): Promise<void> {
    if (typeof repoId !== 'string') return;
    await client.leave(repoRoom(repoId));
  }

  emitIssueCreated(repoId: string, issue: IssueDto): void {
    this.server.to(repoRoom(repoId)).emit(SOCKET_EVENTS.issueCreated, { repoId, issue });
  }

  async refreshRepoAccess(repoId: string): Promise<void> {
    const sockets = await this.server.in(repoRoom(repoId)).fetchSockets();
    await Promise.all(
      sockets.map(async (socket) => {
        try {
          await this.access.requireMember(socket.data.user as User, repoId);
        } catch {
          await socket.leave(repoRoom(repoId));
        }
      }),
    );
  }

  emitIssueUpdated(repoId: string, issue: IssueDto): void {
    this.server.to(repoRoom(repoId)).emit(SOCKET_EVENTS.issueUpdated, { repoId, issue });
  }

  emitIssueDeleted(repoId: string, id: string): void {
    this.server.to(repoRoom(repoId)).emit(SOCKET_EVENTS.issueDeleted, { repoId, id });
  }

  emitCollaborationChanged(repoId: string): void {
    // Invalidation only: worklog contents/totals must be fetched with viewer-specific authorization.
    this.server.to(repoRoom(repoId)).emit(SOCKET_EVENTS.collaborationChanged, { repoId });
  }
}
