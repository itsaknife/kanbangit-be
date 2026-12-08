import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/types/env.types.js';

import { MailService } from '../services/mail.service.js';

const credentials = {
  GMAIL_CLIENT_ID: 'sender-client',
  GMAIL_CLIENT_SECRET: 'secret',
  GMAIL_REFRESH_TOKEN: 'refresh',
  GMAIL_SENDER_EMAIL: 'sender@example.test',
};

const service = (values: Record<string, string> = credentials) =>
  new MailService(new ConfigService(values) as ConfigService<Env, true>);

const token = (value = 'access') => ({
  ok: true,
  json: async () => ({
    access_token: value,
    expires_in: 3600,
    scope: 'https://www.googleapis.com/auth/gmail.send',
  }),
});

const sent = () => ({ ok: true, json: async () => ({ id: 'gmail-message' }) });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Gmail API system mail', () => {
  it('sends HTML and plain text as independent UTF-8 MIME alternatives', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(sent());
    vi.stubGlobal('fetch', fetcher);
    await service().send(
      'member@example.test',
      'Lời mời',
      'Văn bản dự phòng',
      'invite-id',
      '<h1>Xin chào</h1>',
    );
    const mime = Buffer.from(JSON.parse(fetcher.mock.calls[1][1].body).raw, 'base64url').toString(
      'utf8',
    );
    expect(mime).toContain('Content-Type: multipart/alternative; boundary="kanbangit_');
    expect(mime).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(mime).toContain('Content-Type: text/html; charset=UTF-8');
    expect(mime).toContain(Buffer.from('Văn bản dự phòng').toString('base64'));
    expect(mime).toContain(Buffer.from('<h1>Xin chào</h1>').toString('base64'));
  });
  it('does not send when any sender credential is missing, or only login credentials exist', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    for (const key of Object.keys(credentials)) {
      const partial = { ...credentials };
      delete partial[key as keyof typeof credentials];
      expect(service(partial).configured).toBe(false);
      await expect(service(partial).send('member@example.test', 'Hi', 'text')).rejects.toThrow(
        'Chưa cấu hình',
      );
    }
    expect(
      service({ GOOGLE_CLIENT_ID: 'login', GOOGLE_CLIENT_SECRET: 'login-secret' }).configured,
    ).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('refreshes over HTTPS and sends valid base64url MIME with Vietnamese headers/body', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(sent());
    vi.stubGlobal('fetch', fetcher);
    const subject = 'Lời mời tham gia dự án KanbanGit '.repeat(5),
      body = 'Xin chào!\nhttps://example.test/#token=private';
    await service().send('member@example.test', subject, body, 'event-1');
    expect(fetcher.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/token');
    expect(fetcher.mock.calls[0][1].body.get('grant_type')).toBe('refresh_token');
    expect(fetcher.mock.calls[0][1].body.get('client_id')).toBe('sender-client');
    expect(fetcher.mock.calls[1][0]).toBe(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    );
    expect(fetcher.mock.calls[1][1].headers.Authorization).toBe('Bearer access');
    const raw = JSON.parse(fetcher.mock.calls[1][1].body).raw;
    expect(raw).not.toMatch(/[+/=]/);
    const mime = Buffer.from(raw, 'base64url').toString('utf8');
    expect(mime).toContain('From: KanbanGit <sender@example.test>\r\nTo: member@example.test');
    const header = mime.split('\r\n\r\n')[0];
    const decoded = [...header.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
      .map((m) => Buffer.from(m[1], 'base64').toString('utf8'))
      .join('');
    expect(decoded).toBe(subject);
    expect(Buffer.from(mime.split('\r\n\r\n')[1], 'base64').toString('utf8')).toBe(body);
  });
  it('shares concurrent refresh and reuses a cached access token', async () => {
    const fetcher = vi
      .fn()
      .mockImplementation(async (url) => (url.includes('oauth2') ? token() : sent()));
    vi.stubGlobal('fetch', fetcher);
    const mail = service();
    await Promise.all([
      mail.send('a@example.test', 'a', 'a'),
      mail.send('b@example.test', 'b', 'b'),
    ]);
    await mail.send('a@example.test', 'c', 'c');
    expect(fetcher.mock.calls.filter((c) => c[0].includes('oauth2'))).toHaveLength(1);
  });
  it('refreshes cached access tokens before expiry', async () => {
    vi.useFakeTimers();
    const fetcher = vi
      .fn()
      .mockImplementation(async (url) => (url.includes('oauth2') ? token() : sent()));
    vi.stubGlobal('fetch', fetcher);
    const mail = service();
    await mail.send('a@example.test', 'a', 'a');
    vi.setSystemTime(Date.now() + 3600000);
    await mail.send('a@example.test', 'b', 'b');
    expect(fetcher.mock.calls.filter((c) => c[0].includes('oauth2'))).toHaveLength(2);
  });
  it('refreshes and retries exactly once on a Gmail 401', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(token('old'))
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce(token('new'))
      .mockResolvedValueOnce(sent());
    vi.stubGlobal('fetch', fetcher);
    await service().send('a@example.test', 'a', 'a');
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[3][1].headers.Authorization).toBe('Bearer new');
  });
  it.each([403, 429, 500])(
    'lets the existing outbox retry HTTP %s without sending twice immediately',
    async (status) => {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(token())
        .mockResolvedValueOnce({ ok: false, status });
      vi.stubGlobal('fetch', fetcher);
      await expect(service().send('a@example.test', 'a', 'private')).rejects.toThrow(
        'Gmail API chưa thể',
      );
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );
  it('does not expose OAuth errors and can retry a failed refresh later', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(Error('secret refresh token private'))
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(sent());
    vi.stubGlobal('fetch', fetcher);
    const mail = service();
    await expect(mail.send('a@example.test', 'a', 'a')).rejects.toThrow('Gmail API chưa thể');
    await expect(mail.send('a@example.test', 'a', 'a')).resolves.toBeUndefined();
  });
  it('rejects malformed OAuth responses without sending mail', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'access', expires_in: '3600' }),
    });
    vi.stubGlobal('fetch', fetcher);
    await expect(service().send('a@example.test', 'a', 'a')).rejects.toThrow('Gmail API chưa thể');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects header injection before any network request', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(service().send('a@example.test\r\nBcc: b@example.test', 'a', 'a')).rejects.toThrow(
      'không hợp lệ',
    );
    await expect(service().send('a@example.test', 'a\r\nBcc: b@example.test', 'a')).rejects.toThrow(
      'không hợp lệ',
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('retains a stable Message-ID per event without claiming Gmail idempotency', async () => {
    const fetcher = vi
      .fn()
      .mockImplementation(async (url) => (url.includes('oauth2') ? token() : sent()));
    vi.stubGlobal('fetch', fetcher);
    const mail = service();
    await mail.send('a@example.test', 'a', 'a', 'event');
    await mail.send('a@example.test', 'a', 'a', 'event');
    const ids = fetcher.mock.calls
      .filter((c) => c[0].includes('gmail.googleapis'))
      .map(
        (c) =>
          Buffer.from(JSON.parse(c[1].body).raw, 'base64url')
            .toString()
            .match(/Message-ID: (.+)/)?.[1],
      );
    expect(ids[0]).toBe(ids[1]);
  });
});
