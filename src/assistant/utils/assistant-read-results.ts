export interface AssistantIssueSearchRow {
  id: string;
  issueCode: string;
  title: string;
  body: string | null;
  status: string;
  priority: string;
  progress: number;
  trackerId: string;
  trackerName: string | null;
  assignees: string[];
  endDate: string | null;
  estimateMinutes: number | null;
}

export interface AssistantIssueSearchResult {
  data: AssistantIssueSearchRow[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

interface StatusCount {
  status: string;
  count: number;
}

interface DeadlineIssue {
  issueCode: string;
  title: string;
  endDate: string;
}

export interface AssistantProjectSummary {
  role: 'OWNER' | 'MEMBER';
  progress: { total: number; completed: number; percentage: number };
  personalProgress: { total: number; completed: number; percentage: number };
  time: { totalMinutes: number };
  statuses: StatusCount[];
  deadlines: {
    scope: 'PROJECT' | 'PERSONAL';
    upcomingTotal: number;
    upcoming: DeadlineIssue[];
    overdueTotal: number;
    overdue: DeadlineIssue[];
  };
  ownerDetails?: {
    counters: {
      total: number;
      open: number;
      completed: number;
      unassigned: number;
      canceled: number;
    };
    workload: Array<{ name: string; total: number }>;
    unassignedTotal: number;
    trackers: Array<{ name: string; count: number; percentage: number }>;
  };
}

const statusLabels: Record<string, { vi: string; en: string }> = {
  todo: { vi: 'Cần làm', en: 'To do' },
  in_progress: { vi: 'Đang thực hiện', en: 'In progress' },
  done: { vi: 'Hoàn thành', en: 'Done' },
  verified: { vi: 'Đã xác minh', en: 'Verified' },
  closed: { vi: 'Đã đóng', en: 'Closed' },
  reopen: { vi: 'Mở lại', en: 'Reopened' },
  rejected: { vi: 'Từ chối', en: 'Rejected' },
  paused: { vi: 'Tạm dừng', en: 'Paused' },
  canceled: { vi: 'Đã hủy', en: 'Canceled' },
};

const priorityLabels: Record<string, { vi: string; en: string }> = {
  low: { vi: 'Thấp', en: 'Low' },
  normal: { vi: 'Bình thường', en: 'Normal' },
  high: { vi: 'Cao', en: 'High' },
  urgent: { vi: 'Khẩn cấp', en: 'Urgent' },
  immediate: { vi: 'Tức thì', en: 'Immediate' },
};

function isVietnamese(language: string) {
  return language.toLowerCase().startsWith('vi');
}

function escapeMarkdown(value: string) {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_{}[\]()#+|<>]/g, '\\$&');
}

function formatDate(value: string | null, vi: boolean) {
  if (!value) return vi ? 'Chưa đặt' : 'Not set';
  const date = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return date ? `${date[3]}/${date[2]}/${date[1].slice(-2)}` : value;
}

function formatProgress(total: number, completed: number, percentage: number, vi: boolean) {
  const percent = Number.isInteger(percentage) ? String(percentage) : percentage.toFixed(1);
  return vi
    ? `${completed}/${total} Issue hoàn thành (${percent}%)`
    : `${completed}/${total} issues complete (${percent}%)`;
}

function formatMinutes(minutes: number, vi: boolean) {
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;
  if (hours === 0) return vi ? `${remaining} phút` : `${remaining}m`;
  if (remaining === 0) return vi ? `${hours} giờ` : `${hours}h`;
  return vi ? `${hours} giờ ${remaining} phút` : `${hours}h ${remaining}m`;
}

function formatDeadlineList(issues: DeadlineIssue[], vi: boolean) {
  if (issues.length === 0) return vi ? '- Không có Issue.' : '- None.';
  return issues
    .map(
      (issue) =>
        `- **${escapeMarkdown(issue.issueCode)}** — ${escapeMarkdown(issue.title)} · ${formatDate(issue.endDate, vi)}`,
    )
    .join('\n');
}

export function formatIssueSearchResults(result: AssistantIssueSearchResult, language: string) {
  const vi = isVietnamese(language);
  const { data, pagination } = result;
  if (data.length === 0 && pagination.total > 0)
    return vi
      ? `Trang ${pagination.page} không có kết quả. Tổng cộng có ${pagination.total} Issue; hãy xem trang trước hoặc chọn trang trong phạm vi kết quả.`
      : `No results on page ${pagination.page}. There are ${pagination.total} matching issues; use a page within the available results.`;
  if (data.length === 0)
    return vi
      ? 'Không tìm thấy Issue phù hợp. Hãy thử mã Issue chính xác hoặc một phần tiêu đề khác.'
      : 'No matching issues found. Try an exact issue code or different title text.';

  const heading = vi
    ? `Tìm thấy ${pagination.total} Issue · Hiển thị ${data.length} kết quả (trang ${pagination.page}/${Math.max(1, pagination.totalPages)})`
    : `Found ${pagination.total} issue${pagination.total === 1 ? '' : 's'} · Showing ${data.length} results (page ${pagination.page}/${Math.max(1, pagination.totalPages)})`;
  const rows = data.map((issue) => {
    const status = statusLabels[issue.status]?.[vi ? 'vi' : 'en'] ?? issue.status;
    const priority = priorityLabels[issue.priority]?.[vi ? 'vi' : 'en'] ?? issue.priority;
    const assignees = issue.assignees.length
      ? issue.assignees.map(escapeMarkdown).join(', ')
      : vi
        ? 'Chưa phân công'
        : 'Unassigned';
    const details = [
      vi
        ? `Tracker: ${issue.trackerName ?? 'Không rõ'}`
        : `Tracker: ${issue.trackerName ?? 'Unknown'}`,
      vi ? `Trạng thái: ${status}` : `Status: ${status}`,
      vi ? `Ưu tiên: ${priority}` : `Priority: ${priority}`,
      vi ? `Phụ trách: ${assignees}` : `Assignee: ${assignees}`,
      vi ? `Tiến độ: ${issue.progress}%` : `Progress: ${issue.progress}%`,
      `${vi ? 'Hạn' : 'Due'}: ${formatDate(issue.endDate, vi)}`,
      issue.estimateMinutes === null
        ? null
        : `${vi ? 'Ước lượng' : 'Estimate'}: ${formatMinutes(issue.estimateMinutes, vi)}`,
    ]
      .filter((value): value is string => value !== null)
      .join(' · ');
    const description = issue.body?.trim()
      ? `\n  ${vi ? 'Mô tả' : 'Description'}: ${escapeMarkdown(issue.body.trim().slice(0, 240))}${issue.body.trim().length > 240 ? '…' : ''}`
      : '';
    return `- **${escapeMarkdown(issue.issueCode)} — ${escapeMarkdown(issue.title)}**\n  ${details}${description}`;
  });
  const more =
    pagination.total > pagination.page * pagination.limit
      ? vi
        ? '\n\nCòn kết quả khác. Bạn có thể yêu cầu xem trang tiếp theo hoặc thu hẹp tìm kiếm.'
        : '\n\nMore results are available. Ask for the next page or narrow the search.'
      : '';
  return `## ${heading}\n\n${rows.join('\n\n')}${more}`;
}

export function formatProjectSummary(summary: AssistantProjectSummary, language: string) {
  const vi = isVietnamese(language);
  const statusLine = summary.statuses
    .filter(({ count }) => count > 0)
    .map(({ status, count }) => `${statusLabels[status]?.[vi ? 'vi' : 'en'] ?? status}: ${count}`)
    .join(' · ');
  const lines = [
    vi ? '## Tổng quan Project' : '## Project summary',
    vi
      ? `- **Tiến độ toàn Project:** ${formatProgress(summary.progress.total, summary.progress.completed, summary.progress.percentage, true)}.`
      : `- **Project progress:** ${formatProgress(summary.progress.total, summary.progress.completed, summary.progress.percentage, false)}.`,
    summary.role === 'OWNER'
      ? vi
        ? `- **Phân bố trạng thái toàn Project:** ${statusLine || 'Chưa có Issue'}.`
        : `- **Project status breakdown:** ${statusLine || 'No issues'}.`
      : vi
        ? `- **Trạng thái Issue được giao cho bạn:** ${statusLine || 'Chưa có Issue được giao'}.`
        : `- **Your assigned issue statuses:** ${statusLine || 'No assigned issues'}.`,
    vi
      ? `- **Tiến độ cá nhân:** ${formatProgress(summary.personalProgress.total, summary.personalProgress.completed, summary.personalProgress.percentage, true)}.`
      : `- **Your progress:** ${formatProgress(summary.personalProgress.total, summary.personalProgress.completed, summary.personalProgress.percentage, false)}.`,
    vi
      ? `- **Thời gian đã ghi${summary.role === 'OWNER' ? ' trong Project' : ' của bạn'}:** ${formatMinutes(summary.time.totalMinutes, true)}.`
      : `- **Logged time${summary.role === 'OWNER' ? ' in the project' : ' by you'}:** ${formatMinutes(summary.time.totalMinutes, false)}.`,
    vi
      ? `- **Hạn của ${summary.deadlines.scope === 'PROJECT' ? 'Project' : 'Issue được giao'}:** ${summary.deadlines.upcomingTotal} sắp tới, ${summary.deadlines.overdueTotal} quá hạn.`
      : `- **Deadlines (${summary.deadlines.scope === 'PROJECT' ? 'project' : 'your assigned issues'}):** ${summary.deadlines.upcomingTotal} upcoming, ${summary.deadlines.overdueTotal} overdue.`,
  ];

  if (summary.deadlines.upcoming.length > 0)
    lines.push(
      `${vi ? '**Sắp đến hạn**' : '**Upcoming**'}\n${formatDeadlineList(summary.deadlines.upcoming, vi)}`,
    );
  if (summary.deadlines.overdue.length > 0)
    lines.push(
      `${vi ? '**Quá hạn**' : '**Overdue**'}\n${formatDeadlineList(summary.deadlines.overdue, vi)}`,
    );

  if (summary.role === 'OWNER' && summary.ownerDetails) {
    const { counters, workload, unassignedTotal, trackers } = summary.ownerDetails;
    lines.push(
      vi
        ? `- **Chỉ số Issue:** ${counters.total} tổng · ${counters.open} đang mở · ${counters.completed} hoàn thành · ${counters.unassigned} chưa phân công · ${counters.canceled} đã hủy.`
        : `- **Issue counts:** ${counters.total} total · ${counters.open} open · ${counters.completed} completed · ${counters.unassigned} unassigned · ${counters.canceled} canceled.`,
    );
    if (workload.length > 0)
      lines.push(
        `${vi ? '**Workload thành viên (5 người đầu)**' : '**Member workload (top 5)**'}\n${workload
          .slice(0, 5)
          .map(({ name, total }) => `- ${escapeMarkdown(name)}: ${total}`)
          .join('\n')}`,
      );
    lines.push(
      vi
        ? `- **Chưa phân công:** ${unassignedTotal} Issue.`
        : `- **Unassigned workload:** ${unassignedTotal} issues.`,
    );
    if (trackers.length > 0)
      lines.push(
        `${vi ? '**Theo Tracker (5 đầu)**' : '**By tracker (top 5)**'}\n${trackers
          .slice(0, 5)
          .map(
            ({ name, count, percentage }) => {
              const percent = Number.isInteger(percentage)
                ? String(percentage)
                : percentage.toFixed(1);
              return `- ${escapeMarkdown(name)}: ${count} (${percent}%)`;
            },
          )
          .join('\n')}`,
      );
  }
  return lines.join('\n\n');
}
