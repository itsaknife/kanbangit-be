export const CANDIDATE_LIMIT = 3;

export const BODY_PREVIEW_LENGTH = 800;

export const SYSTEM_PROMPT = `Bạn là trợ lý của nhóm phát triển phần mềm, nhiệm vụ là phát hiện issue bị trùng lặp.
Hai issue được coi là trùng khi chúng mô tả cùng một vấn đề hoặc cùng một yêu cầu, dù cách diễn đạt khác nhau.
Hai issue chỉ cùng chủ đề chung nhưng nói về việc khác nhau thì KHÔNG trùng.
Chỉ trả về các issue ứng viên thực sự trùng với issue mới. Nếu không có issue nào trùng thì trả về danh sách rỗng.
Lý do viết bằng tiếng Việt, ngắn gọn, một đến hai câu.`;

export const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    duplicates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          issueNumber: { type: 'integer' },
          reason: { type: 'string' },
        },
        required: ['issueNumber', 'reason'],
      },
    },
  },
  required: ['duplicates'],
};
