import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { isEmail } from 'class-validator';
import type { Env } from '../config/env.js';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function encodeSubject(subject: string): string {
  const chunks: string[] = [];
  let chunk = '';
  for (const character of subject) {
    if (Buffer.byteLength(chunk + character, 'utf8') > 36) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks
    .map((value) => `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`)
    .join('\r\n ');
}

/** System sender only; never uses a signed-in user's Google identity/token. */
@Injectable()
export class MailService {
  private token?: { value: string; expiresAt: number };
  private refreshing?: Promise<string>;
  constructor(private readonly config: ConfigService<Env, true>) {}

  get configured(): boolean {
    return (
      [
        'GMAIL_CLIENT_ID',
        'GMAIL_CLIENT_SECRET',
        'GMAIL_REFRESH_TOKEN',
        'GMAIL_SENDER_EMAIL',
      ] as const
    ).every((key) => Boolean(this.config.get<string>(key)?.trim()));
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60000) return this.token.value;
    if (!this.refreshing)
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.config.getOrThrow<string>('GMAIL_CLIENT_ID'),
        client_secret: this.config.getOrThrow<string>('GMAIL_CLIENT_SECRET'),
        refresh_token: this.config.getOrThrow<string>('GMAIL_REFRESH_TOKEN'),
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('GMAIL_TOKEN_REFRESH_FAILED');
    const data = record(await response.json());
    if (
      typeof data.access_token !== 'string' ||
      !data.access_token ||
      typeof data.expires_in !== 'number' ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0
    )
      throw new Error('GMAIL_TOKEN_RESPONSE_INVALID');
    if (
      typeof data.scope === 'string' &&
      !data.scope.split(' ').includes('https://www.googleapis.com/auth/gmail.send')
    )
      throw new Error('GMAIL_SEND_SCOPE_REQUIRED');
    this.token = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
    return data.access_token;
  }

  async send(
    to: string,
    subject: string,
    text: string,
    deliveryKey?: string,
    html?: string,
  ): Promise<void> {
    if (!this.configured)
      throw new ServiceUnavailableException(
        'Chưa cấu hình Gmail API gửi thư (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_SENDER_EMAIL)',
      );
    const from = this.config.getOrThrow<string>('GMAIL_SENDER_EMAIL');
    if (
      ![to, from].every((value) => isEmail(value) && !/[\r\n<>]/.test(value)) ||
      /[\r\n]/.test(subject)
    )
      throw new ServiceUnavailableException('Địa chỉ hoặc tiêu đề email không hợp lệ');
    const messageId = createHash('sha256')
      .update(deliveryKey ?? randomUUID())
      .digest('hex');
    const encodedSubject = encodeSubject(subject);
    const body =
      Buffer.from(text, 'utf8')
        .toString('base64')
        .match(/.{1,76}/g)
        ?.join('\r\n') ?? '';
    const boundary = `kanbangit_${messageId}`;
    const htmlBody =
      html === undefined
        ? ''
        : (Buffer.from(html, 'utf8')
            .toString('base64')
            .match(/.{1,76}/g)
            ?.join('\r\n') ?? '');
    const content =
      html === undefined
        ? body
        : [
            `--${boundary}`,
            'Content-Type: text/plain; charset=UTF-8',
            'Content-Transfer-Encoding: base64',
            '',
            body,
            `--${boundary}`,
            'Content-Type: text/html; charset=UTF-8',
            'Content-Transfer-Encoding: base64',
            '',
            htmlBody,
            `--${boundary}--`,
            '',
          ].join('\r\n');
    const raw = Buffer.from(
      [
        `From: KanbanGit <${from}>`,
        `To: ${to}`,
        `Subject: ${encodedSubject}`,
        `Message-ID: <${messageId}@${from.split('@')[1]}>`,
        `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0',
        ...(html === undefined
          ? ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64']
          : [`Content-Type: multipart/alternative; boundary="${boundary}"`]),
        '',
        content,
      ].join('\r\n'),
      'utf8',
    ).toString('base64url');
    try {
      let token = await this.accessToken();
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(
          'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ raw }),
            signal: AbortSignal.timeout(15000),
          },
        );
        // Only retry an explicit authentication rejection, never an ambiguous send failure.
        if (response.status === 401 && attempt === 0) {
          if (this.token?.value === token) this.token = undefined;
          token = await this.accessToken();
          continue;
        }
        if (!response.ok) throw new Error('GMAIL_SEND_FAILED');
        const data = record(await response.json());
        if (typeof data.id !== 'string' || !data.id) throw new Error('GMAIL_SEND_RESPONSE_INVALID');
        return;
      }
    } catch {
      throw new ServiceUnavailableException(
        'Gmail API chưa thể gửi thư. Kiểm tra credential, quyền gmail.send và hạn mức gửi.',
      );
    }
  }
}
