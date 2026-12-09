import { describe, expect, it } from 'vitest';

import { invitationEmail } from '../utils/invitation-email.js';

describe('Invitation presentation', () => {
  const input = {
    projectName: 'Project <script>alert(1)</script>',
    inviterName: 'Owner & team',
    url: 'https://example.test/invitations/p/i#token=secret',
    expiresAt: new Date('2026-11-30T02:55:27.016Z'),
  };
  it('uses Vietnam time and DD/MM/YY across server timezones without changing expiry', () => {
    const before = input.expiresAt.toISOString();
    const message = invitationEmail(input);
    expect(message.text).toContain('09:55, 30/11/26 (giờ Việt Nam, UTC+7)');
    expect(message.html).toContain('09:55, 30/11/26');
    expect(message.text).not.toContain('2026-11-30T02:55');
    expect(input.expiresAt.toISOString()).toBe(before);
  });
  it('escapes project/actor HTML and preserves token fragment in both alternatives', () => {
    const message = invitationEmail(input);
    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain('&lt;script&gt;');
    expect(message.html).toContain('Owner &amp; team');
    expect(message.html).toContain('href="https://example.test/invitations/p/i#token=secret"');
    expect(message.text).toContain(input.url);
    expect(message.html).toContain('Chấp nhận lời mời');
  });
  it('handles Vietnam midnight rollover and rejects unsafe links', () => {
    expect(
      invitationEmail({ ...input, expiresAt: new Date('2026-11-30T18:05:00Z') }).text,
    ).toContain('01:05, 01/12/26');
    expect(() => invitationEmail({ ...input, url: 'javascript:alert(1)' })).toThrow(
      'Invalid invitation URL',
    );
  });
});
