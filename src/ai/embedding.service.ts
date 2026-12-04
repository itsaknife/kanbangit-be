import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { EMBEDDING_DIMENSIONS, GeminiService } from './gemini.service.js';

const BATCH_SIZE = 20;
const MAX_TEXT_LENGTH = 2000;

/** Nội dung dùng để tạo vector của một issue: tiêu đề + mô tả (cắt bớt nếu quá dài). */
export function buildIssueText(title: string, body: string | null | undefined): string {
  return `${title}\n\n${body ?? ''}`.trim().slice(0, MAX_TEXT_LENGTH);
}

/** Vector viết dưới dạng chuỗi mà pgvector hiểu, ví dụ "[0.1,0.2,0.3]". */
export function toVectorLiteral(values: number[]): string {
  if (
    values.length !== EMBEDDING_DIMENSIONS ||
    values.some((v) => !Number.isFinite(v)) ||
    !values.some((v) => v !== 0)
  )
    throw new Error('Vector embedding không hợp lệ');
  return `[${values.join(',')}]`;
}

interface PendingIssue {
  id: string;
  title: string;
  body: string | null;
}

/** Tạo và lưu vector cho issue để phục vụ tìm issue gần giống (pgvector). */
@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger(EmbeddingService.name);
  private readonly running = new Set<string>();
  private readonly restart = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly gemini: GeminiService,
  ) {}

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.gemini.embed([text], 'query');
    if (!vector?.length) throw new Error('Không tạo được vector cho nội dung issue');
    return vector;
  }

  /** Xóa vector cũ của issue (khi tiêu đề hoặc mô tả đổi) để lần sau tạo lại. */
  async invalidate(issueId: string): Promise<void> {
    await this.prisma.$executeRaw`UPDATE "Issue" SET embedding = NULL WHERE id = ${issueId}`;
  }

  /**
   * Tạo vector cho các issue của repository chưa có vector, chạy nền (không chờ kết quả).
   * Gói miễn phí có giới hạn lượt gọi nên làm theo từng lô, gặp lỗi thì dừng và để lần sau làm tiếp.
   */
  queueRepo(repoId: string, resume = false): void {
    if (!this.gemini.isConfigured) return;
    if (this.running.has(repoId)) {
      if (resume) this.restart.add(repoId);
      return;
    }
    this.running.add(repoId);
    void this.embedPending(repoId)
      .catch(() =>
        this.logger.warn(`Dừng tạo vector cho Project ${repoId}; sẽ thử lại ở lần cập nhật sau`),
      )
      .finally(() => {
        this.running.delete(repoId);
        if (this.restart.delete(repoId)) this.queueRepo(repoId);
      });
  }

  private async embedPending(repoId: string): Promise<void> {
    for (;;) {
      const project = await this.prisma.repository.findUnique({ where: { id: repoId } });
      if (!project || project.aiDuplicateDetectionEnabled === false) return;
      this.gemini.assertProjectAllowed(project);
      const pending = await this.prisma.$queryRaw<PendingIssue[]>`
        SELECT id, title, body FROM "Issue"
        WHERE "projectId" = ${repoId} AND "deletedAt" IS NULL AND embedding IS NULL
        ORDER BY id LIMIT ${BATCH_SIZE}`;
      if (pending.length === 0) return;
      const current = await this.prisma.repository.findUnique({ where: { id: repoId } });
      if (!current || current.aiDuplicateDetectionEnabled === false) return;

      const vectors = await this.gemini.embed(
        pending.map((issue) => buildIssueText(issue.title, issue.body)),
        'document',
      );
      if (vectors.length !== pending.length)
        throw new Error('Số vector trả về không khớp số issue');

      for (const [index, issue] of pending.entries()) {
        const literal = toVectorLiteral(vectors[index] ?? []);
        await this.prisma
          .$executeRaw`UPDATE "Issue" SET embedding = ${literal}::vector WHERE id = ${issue.id} AND "deletedAt" IS NULL AND title = ${issue.title} AND body IS NOT DISTINCT FROM ${issue.body}`;
      }
    }
  }
}
