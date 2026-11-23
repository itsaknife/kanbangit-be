function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ??
      character,
  );
}

export function invitationEmail(input: {
  projectName: string;
  inviterName: string;
  url: string;
  expiresAt: Date;
}) {
  const url = new URL(input.url);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid invitation URL');
  const date = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  }).format(input.expiresAt);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(input.expiresAt);
  const deadline = `${time}, ${date} (giờ Việt Nam, UTC+7)`;
  const text = `${input.inviterName} mời bạn tham gia Project ${input.projectName} trên KanbanGit.\n\nChấp nhận lời mời: ${url.href}\n\nĐăng nhập bằng tài khoản có email đã xác minh trùng với email nhận lời mời.\nHết hạn: ${deadline}.\n\nNếu không mong đợi lời mời này, bạn có thể bỏ qua email.`;
  const name = escapeHtml(input.projectName),
    inviter = escapeHtml(input.inviterName),
    href = escapeHtml(url.href);
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Lời mời KanbanGit</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;color:#18181b;font-family:Arial,Helvetica,sans-serif;line-height:1.6">
<div style="display:none;max-height:0;overflow:hidden">Bạn được mời tham gia ${name} trên KanbanGit.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px">
<tr><td style="padding:24px 28px;border-bottom:1px solid #e4e4e7;font-size:18px;font-weight:bold"><span style="color:#059669">▣</span> KanbanGit</td></tr>
<tr><td style="padding:28px"><p style="margin:0 0 8px;color:#71717a;font-size:12px;letter-spacing:1px">LỜI MỜI THAM GIA PROJECT</p>
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.35;overflow-wrap:anywhere">Cùng làm việc trên ${name}</h1>
<p style="margin:0 0 24px;font-size:15px"><strong>${inviter}</strong> đã mời bạn tham gia Project <strong>${name}</strong>. Tham gia để theo dõi Issue và cộng tác cùng mọi người.</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#059669" style="border-radius:6px"><a href="${href}" style="display:inline-block;padding:12px 20px;color:#ffffff;text-decoration:none;font-size:14px;font-weight:bold">Chấp nhận lời mời &rarr;</a></td></tr></table>
<p style="margin:24px 0 8px;font-size:13px;color:#52525b">Đăng nhập bằng tài khoản có email đã xác minh trùng với email nhận lời mời.</p>
<p style="margin:0;font-size:13px;color:#52525b"><strong>Hết hạn:</strong> ${escapeHtml(deadline)}</p>
<hr style="border:0;border-top:1px solid #e4e4e7;margin:24px 0">
<p style="margin:0 0 8px;font-size:12px;color:#71717a">Nếu nút không hoạt động, sao chép liên kết dưới đây vào trình duyệt:</p>
<a href="${href}" style="font-size:12px;color:#059669;word-break:break-all">${href}</a>
</td></tr><tr><td style="padding:16px 28px;border-top:1px solid #e4e4e7;font-size:12px;color:#71717a">Nếu không mong đợi lời mời này, bạn có thể bỏ qua email.</td></tr>
</table><p style="font-size:11px;color:#71717a">KanbanGit · Quản lý công việc cùng nhau</p></td></tr></table></body></html>`;
  return { text, html };
}
