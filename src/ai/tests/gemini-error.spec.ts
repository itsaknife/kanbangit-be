import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '@google/genai';

import { ConfigService } from '@nestjs/config';

import { geminiErrorDiagnostic, geminiErrorLog } from '../utils/gemini-error.js';

import { GeminiService } from '../services/gemini.service.js';

describe('Gemini production diagnostics', () => {
  it.each([
    [400, 'User location is not supported for the API use.', 'REGION_UNSUPPORTED'],
    [403, 'Requests from IP address secret-ip are blocked.', 'KEY_RESTRICTED'],
    [403, 'Permission denied', 'ACCESS_DENIED'],
    [400, 'API key not valid', 'INVALID_CREDENTIALS'],
    [404, 'Model not found', 'MODEL_UNAVAILABLE'],
    [429, 'Quota exceeded', 'QUOTA_EXCEEDED'],
    [503, 'Overloaded', 'PROVIDER_UNAVAILABLE'],
    [400, 'Invalid parameter', 'INVALID_REQUEST'],
  ])('categorizes HTTP %s without logging raw content', (status, message, reason) => {
    const error = new ApiError({
      status,
      message: JSON.stringify({
        error: {
          code: status,
          message,
          status: status === 403 ? 'PERMISSION_DENIED' : 'UNAVAILABLE',
        },
      }),
    });
    expect(geminiErrorDiagnostic(error)).toMatchObject({ httpStatus: status, reason });
  });
  it('extracts allowlisted Node network causes and aborts', () => {
    expect(
      geminiErrorDiagnostic(
        new Error('fetch failed', {
          cause: Object.assign(Error('secret host'), { code: 'ENOTFOUND' }),
        }),
      ),
    ).toMatchObject({ reason: 'NETWORK_ERROR', networkCode: 'ENOTFOUND' });
    expect(
      geminiErrorDiagnostic(
        new Error('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
      ),
    ).toMatchObject({ reason: 'TIMEOUT' });
    expect(
      geminiErrorDiagnostic(Object.assign(Error('timeout'), { name: 'TimeoutError' })),
    ).toMatchObject({ reason: 'TIMEOUT' });
  });
  it('never logs prompts, keys, URLs, arbitrary status/code or injected configuration', () => {
    const secret = 'PRIVATE-KEY-AND-ISSUE-TEXT';
    const log = geminiErrorLog(
      {
        status: 403,
        code: secret,
        message: JSON.stringify({
          error: {
            status: secret,
            message: `Requests from referer ${secret} are blocked https://api.test?key=${secret}`,
          },
        }),
        cause: { code: secret },
      },
      'text',
      'gemini-3.5-flash-lite',
    );
    expect(log).toContain('reason=KEY_RESTRICTED');
    expect(log).not.toContain(secret);
    expect(log).not.toContain('https://');
    expect(geminiErrorLog(Error(secret), secret, secret + '\n')).not.toContain(secret);
  });
  it('retains public 503/429 behavior and logs the operation/model safely', async () => {
    const service = new GeminiService(
      new ConfigService({ GEMINI_API_KEY: 'test', GEMINI_MODEL: 'model' }) as never,
    );
    const log = vi
      .spyOn((service as unknown as { logger: { error(message: string): void } }).logger, 'error')
      .mockImplementation(() => {});
    const generateContent = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError({ status: 403, message: 'User location is not supported' }),
      )
      .mockRejectedValueOnce({ status: 429, message: 'Quota' });
    (service as unknown as { client: unknown }).client = { models: { generateContent } };
    await expect(service.generateText('private system', 'private issue')).rejects.toMatchObject({
      status: 503,
      message: 'Dịch vụ AI tạm thời không phản hồi',
    });
    expect(log.mock.calls[0][0]).toContain('operation=text model=model reason=REGION_UNSUPPORTED');
    await expect(service.generateText('private system', 'private issue')).rejects.toMatchObject({
      status: 429,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });
});
