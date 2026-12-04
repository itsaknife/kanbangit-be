import { GoogleGenAI } from '@google/genai';
import { geminiErrorDiagnostic, geminiErrorLog } from './gemini-error.js';
import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { Repository } from '../generated/prisma/client.js';

/** Số chiều của vector, phải khớp với cột vector(768) trong database. */
export const EMBEDDING_DIMENSIONS = 768;

export type EmbeddingPurpose = 'document' | 'query';

/** Mọi lời gọi tới Gemini đều đi qua đây: sinh văn bản, sinh JSON, và tạo embedding. */
@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);
  private client: GoogleGenAI | null = null;

  constructor(private readonly config: ConfigService<Env, true>) {}

  get isConfigured(): boolean {
    return Boolean(this.config.get('GEMINI_API_KEY', { infer: true }));
  }

  assertProjectAllowed(project: Pick<Repository, 'providerType' | 'isPrivate'>): void {
    if (!this.isConfigured)
      throw new ServiceUnavailableException('Chưa cấu hình GEMINI_API_KEY cho backend');
    if (
      (project.providerType !== 'GITHUB' || project.isPrivate !== false) &&
      !this.config.get('AI_ALLOW_NON_PUBLIC_PROJECTS', { infer: true })
    )
      throw new ServiceUnavailableException(
        'AI chưa được bật cho dữ liệu Project không công khai; quản trị viên cần xác minh chính sách dữ liệu trước khi bật',
      );
  }

  async generateText(systemInstruction: string, prompt: string): Promise<string> {
    const model = this.config.get('GEMINI_MODEL', { infer: true });
    const response = await this.call('text', model, () =>
      this.ai().models.generateContent({
        model,
        contents: prompt,
        config: { systemInstruction, temperature: 0.3 },
      }),
    );
    const text = response.text?.trim();
    if (!text) throw new ServiceUnavailableException('AI không trả về nội dung, hãy thử lại');
    return text;
  }

  /** Yêu cầu LLM trả về JSON đúng theo `schema` (JSON Schema). */
  async generateJson<T>(systemInstruction: string, prompt: string, schema: object): Promise<T> {
    const model = this.config.get('GEMINI_MODEL', { infer: true });
    const response = await this.call('json', model, () =>
      this.ai().models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction,
          temperature: 0,
          responseMimeType: 'application/json',
          responseJsonSchema: schema,
        },
      }),
    );
    try {
      return JSON.parse(response.text ?? '') as T;
    } catch {
      this.logger.warn('LLM trả về JSON không hợp lệ');
      throw new ServiceUnavailableException('AI trả về kết quả không đọc được, hãy thử lại');
    }
  }

  /** Đổi các đoạn văn bản thành vector. `document` cho issue đã lưu, `query` cho issue đang kiểm tra. */
  async embed(texts: string[], purpose: EmbeddingPurpose): Promise<number[][]> {
    const model = this.config.get('GEMINI_EMBEDDING_MODEL', { infer: true });
    // gemini-embedding-2 không nhận tham số taskType, loại tác vụ được ghi ngay trong nội dung
    const supportsTaskType = !model.includes('embedding-2');
    const contents =
      supportsTaskType || purpose === 'document'
        ? texts
        : texts.map((text) => `task: search result | query: ${text}`);

    const response = await this.call('embedding', model, () =>
      this.ai().models.embedContent({
        model,
        contents,
        config: {
          outputDimensionality: EMBEDDING_DIMENSIONS,
          ...(supportsTaskType && {
            taskType: purpose === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
          }),
        },
      }),
    );
    return (response.embeddings ?? []).map((item) => item.values ?? []);
  }

  private ai(): GoogleGenAI {
    const apiKey = this.config.get('GEMINI_API_KEY', { infer: true });
    if (!apiKey) throw new ServiceUnavailableException('Chưa cấu hình GEMINI_API_KEY cho backend');
    this.client ??= new GoogleGenAI({ apiKey });
    return this.client;
  }

  /** Đổi lỗi của Gemini thành lỗi HTTP dễ hiểu (đặc biệt là hết lượt gọi của gói miễn phí). */
  private async call<T>(
    operation: 'text' | 'json' | 'embedding',
    model: string,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(geminiErrorLog(error, operation, model));
      if (geminiErrorDiagnostic(error).reason === 'QUOTA_EXCEEDED') {
        throw new HttpException(
          'Đã hết lượt gọi AI miễn phí tạm thời, hãy thử lại sau ít phút',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new ServiceUnavailableException('Dịch vụ AI tạm thời không phản hồi');
    }
  }
}
