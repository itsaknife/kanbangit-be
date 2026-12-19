import { statusNames } from '../constants/notifications-service.constants.js';

interface NotificationEmailIssue {
  id: string;
  issueCode: string;
  title: string;
  status: string;
  priority: string;
  endDate: Date | null;
}

interface NotificationEmailProject {
  id: string;
  displayName: string | null;
  fullName: string;
}

interface NotificationEmailContent {
  title: string;
  message: string;
  type: string;
}

const notificationTypeNames: Record<string, string> = {
  ASSIGNMENT: 'Phân công',
  DEADLINE: 'Nhắc hạn',
  MENTION: 'Được nhắc đến',
  STATUS: 'Thay đổi trạng thái',
};

const priorityNames: Record<string, string> = {
  low: 'Thấp',
  normal: 'Bình thường',
  high: 'Cao',
  urgent: 'Khẩn cấp',
  immediate: 'Ngay lập tức',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character] ?? character;
  });
}

function formatEndDate(value: Date | null): string | null {
  if (!value) return null;
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(value);
}

export function notificationEmail(
  notification: NotificationEmailContent,
  project: NotificationEmailProject,
  issue: NotificationEmailIssue | null,
  frontendUrl: string,
): { text: string; html: string } {
  const projectName = project.displayName?.trim() || project.fullName;
  const targetUrl = new URL(
    issue
      ? `/projects/${encodeURIComponent(project.id)}/issues/${encodeURIComponent(issue.id)}`
      : `/projects/${encodeURIComponent(project.id)}/issues`,
    frontendUrl,
  ).toString();
  const typeName = notificationTypeNames[notification.type] ?? 'Thông báo';
  const statusName = issue
    ? (statusNames[issue.status as keyof typeof statusNames] ?? issue.status)
    : null;
  const priorityName = issue ? (priorityNames[issue.priority] ?? issue.priority) : null;
  const endDate = formatEndDate(issue?.endDate ?? null);
  const text = [
    'KanbanGit',
    typeName,
    '',
    notification.title,
    notification.message,
    '',
    `Project: ${projectName}`,
    ...(issue
      ? [
          `Issue: ${issue.issueCode} — ${issue.title}`,
          `Trạng thái: ${statusName}`,
          `Ưu tiên: ${priorityName}`,
          ...(endDate ? [`Hạn hoàn thành: ${endDate}`] : []),
        ]
      : []),
    '',
    `Mở ${issue ? 'Issue' : 'Project'}: ${targetUrl}`,
  ].join('\n');

  const detail = issue
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px">
        <tr><td style="padding:16px 18px">
          <div style="font-size:12px;font-weight:700;letter-spacing:.04em;color:#64748b">${escapeHtml(issue.issueCode)}</div>
          <div style="padding-top:5px;font-size:17px;font-weight:700;line-height:1.45;color:#0f172a">${escapeHtml(issue.title)}</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;border-collapse:collapse">
            <tr>
              <td width="50%" valign="top" style="padding:8px 10px;border:1px solid #e2e8f0;background:#ffffff;font-size:11px;color:#64748b">Trạng thái<br><strong style="display:inline-block;padding-top:4px;font-size:12px;color:#334155">${escapeHtml(statusName ?? '')}</strong></td>
              <td width="50%" valign="top" style="padding:8px 10px;border:1px solid #e2e8f0;background:#ffffff;font-size:11px;color:#64748b">Ưu tiên<br><strong style="display:inline-block;padding-top:4px;font-size:12px;color:#334155">${escapeHtml(priorityName ?? '')}</strong></td>
            </tr>
          </table>
          ${
            endDate
              ? `<div style="padding-top:12px;font-size:13px;color:#475569">Hạn hoàn thành: <strong style="color:#0f172a">${escapeHtml(endDate)}</strong></div>`
              : ''
          }
        </td></tr>
      </table>`
    : '';

  const html = `<!doctype html>
<html lang="vi">
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#0f172a">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(notification.message)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#f1f5f9">
      <tr><td align="center" style="padding:32px 16px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;border-collapse:separate;border-spacing:0;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden">
          <tr><td style="padding:22px 28px;background:#0f172a;color:#ffffff">
            <div style="font-size:18px;font-weight:700;letter-spacing:-.02em">KanbanGit</div>
            <div style="padding-top:5px;font-size:13px;color:#cbd5e1">${escapeHtml(projectName)}</div>
          </td></tr>
          <tr><td style="padding:28px">
            <div style="display:inline-block;padding:5px 9px;border-radius:999px;background:#eff6ff;color:#1d4ed8;font-size:12px;font-weight:700">${escapeHtml(typeName)}</div>
            <h1 style="margin:14px 0 8px;font-size:21px;line-height:1.35;color:#0f172a">${escapeHtml(notification.title)}</h1>
            <p style="margin:0;font-size:15px;line-height:1.65;color:#475569">${escapeHtml(notification.message)}</p>
            ${detail}
            <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:24px;border-collapse:collapse">
              <tr><td bgcolor="#2563eb" style="border-radius:8px">
                <a href="${escapeHtml(targetUrl)}" style="display:inline-block;padding:12px 18px;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;border-radius:8px">Mở ${issue ? 'Issue' : 'Project'}</a>
              </td></tr>
            </table>
            <p style="margin:22px 0 0;font-size:12px;line-height:1.6;color:#64748b">Nếu nút không mở được, sao chép liên kết này vào trình duyệt:<br><a href="${escapeHtml(targetUrl)}" style="color:#2563eb;word-break:break-all">${escapeHtml(targetUrl)}</a></p>
          </td></tr>
          <tr><td style="padding:16px 28px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#94a3b8">Bạn nhận được email này theo tùy chọn thông báo của Project.</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;

  return { text, html };
}
