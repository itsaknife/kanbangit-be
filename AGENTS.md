# KanbanGit Backend — hướng dẫn cho coding agent

## Mục tiêu đồ án

KanbanGit là ứng dụng cộng tác quản lý công việc cho nhóm phát triển phần mềm. Backend phục vụ Project nội bộ KanbanGit và Project kết nối GitHub; cung cấp Issue/Kanban, thành viên/Team, worklog, comment/attachment, notification, realtime, dashboard và AI có phạm vi theo Project. GitHub là một provider tích hợp, không phải định nghĩa của toàn bộ sản phẩm. Pull Request, review code và merge branch ngoài phạm vi trừ khi người dùng yêu cầu.

## Nguồn sự thật và trạng thái

- Đọc toàn bộ [`../KanbanGit-Implementation-Spec-v1.4.md`](../KanbanGit-Implementation-Spec-v1.4.md) và [`../docs/m1/milestone-v1.4.md`](../docs/m1/milestone-v1.4.md) trước thay đổi nghiệp vụ/schema/API.
- Spec v1.4 là nguồn nghiệp vụ và contract chi tiết; milestone cùng implementation reports ghi quyết định bổ sung, trạng thái, kiểm chứng và phần còn mở. Ưu tiên yêu cầu mới nhất, sau đó xác minh source, schema và cấu hình thật. Không suy ra hoàn tất từ checkbox cũ.
- M0–M8 được ghi nhận đã triển khai với mức nghiệm thu khác nhau; M9 còn integration/polish và kiểm thử thực tế. AI Assistant là phần mở rộng M11–M13, đã có implementation nhưng còn hardening/nghiệm thu. Đọc report liên quan để biết migration/deploy/test nào còn mở.
- Chỉ thực hiện phạm vi được giao. Không tự chạy migration, `db:push`, SQL ghi dữ liệu, deploy hoặc tác vụ phá hủy nếu không có yêu cầu rõ ràng.

## Stack và cấu trúc

- Node.js, TypeScript strict, ESM; NestJS 12/Express; PostgreSQL; Prisma 7 với `@prisma/adapter-pg` và `pg`; pgvector; Octokit/webhooks; JWT/cookie; Socket.IO; class-validator/transformer; Google GenAI; Vitest, Supertest và Oxlint. Xác minh package/config hiện tại trước khi thêm hoặc đổi dependency.
- Schema nguồn: `prisma/schema.prisma`; môi trường được kiểm tra trong `src/config/env.ts` và `.env.example`. Không in secret/token trong log hoặc response.
- Feature modules hiện có ở `src/`: `access`, `ai`, `assistant`, `auth`, `collaboration`, `comments`, `common`, `config`, `dashboard`, `github`, `health`, `issues`, `mail`, `notifications`, `prisma`, `project-members`, `realtime`, `repositories`, `sync`, `teams`, `trackers`, `webhooks`, `worklogs` và `tests`.
- Tuân thủ [`docs/BACKEND-STRUCTURE.md`](docs/BACKEND-STRUCTURE.md): module theo feature; controller/service/DTO/types/constants/utils/tests ở thư mục con tương ứng; `*.module.ts` ở gốc feature. Chỉ logic dùng chung nhiều feature vào `common/` hoặc `utils` dùng chung theo cấu trúc đang có. Không sửa `src/generated/`.
- Controller nhận/validate request và gọi service; nghiệp vụ ở service. Dùng DI/module hiện có, DTO validation và global `ValidationPipe`; không tạo guard/filter/client/pool song song trước khi kiểm tra cơ chế sẵn có.

## Domain và quyền bắt buộc

- Domain chính là `Project` với provider `KANBANGIT` hoặc `GITHUB`. Các route `/projects/:projectId/...` là canonical; route legacy `/repositories/...` có thể là alias tương thích. Không đổi tên model/API hoặc xóa alias hàng loạt.
- Project `KANBANGIT` không gọi GitHub API, không có GitHub repository/issue ID, SyncJob hay webhook. Project `GITHUB` mới dùng tích hợp GitHub. Kiểm tra provider trước mọi luồng external I/O.
- OAuth Google/GitHub dùng một User và AuthIdentity; không tự liên kết/merge chỉ vì email trùng. Tên provider là giá trị mặc định khi có; không ghi đè display name tùy chỉnh KanbanGit. Không lưu/đưa token ra DTO công khai.
- Role là Owner/Member. Cả hai thao tác Issue theo spec; xóa Issue: Owner luôn có quyền, Member cần grant `canDeleteIssues` riêng theo Project. BE là nơi quyết định quyền, kể cả khi FE đã ẩn control. Team/Tracker/Project administration và settings Owner-only phải được kiểm tra riêng theo từng endpoint.
- Member xem được tiến độ tổng hợp Project và dữ liệu cá nhân được cho phép; không trả worklog/workload/tracker analytics của người khác. Project Settings cho Member chỉ expose preference/history cá nhân và read-only state theo spec.
- Team, Project membership và lời mời là hai khái niệm khác nhau. Thêm collaborator vào GitHub Project đồng thời cần xử lý membership/invitation KanbanGit như spec; đồng bộ thành viên GitHub là thao tác rõ ràng, không tự chạy khi mở Team.

## Issue, thời gian và cộng tác

- Issue có UUID KanbanGit ổn định và GitHub number nullable. Dùng đầy đủ 9 trạng thái Spec; không quay về ba trạng thái legacy. Priority có mức `low`, `normal`, `high`, `immediate`, `urgent`; default `normal`; board/list sắp theo priority. Tracker là entity độc lập với GitHub Label; Label hiện chưa dùng/để trống.
- Sub-issue tối đa 3 cấp. Chỉ áp dụng semantics cascade close/delete đúng mục Spec; xóa mềm Issue, giữ lịch sử/GitHub issue theo quy định. Estimate theo bước 0,5 giờ. Worklog và date sử dụng timezone `Asia/Ho_Chi_Minh`/UTC+7; API date giữ contract ISO. Enforce mọi ràng buộc phía BE, không dựa vào FE.
- Comment nội bộ không sync GitHub. Attachment tối đa 2 MB, validate nội dung/metadata, authorize theo Project; production binary ở private Supabase Storage, metadata ở PostgreSQL. Local filesystem chỉ theo cấu hình dev/test hoặc storage bền vững đã provision. Avatar là luồng lưu trữ riêng.
- Realtime dùng gateway/event contracts hiện hữu. Emit sau commit khi thích hợp; xử lý idempotency, reconnect, thứ tự event và scope room Project. Không nhân đôi socket/event hoặc phát dữ liệu ngoài quyền.

## GitHub Sync và vận hành

- Đồng bộ outbound là async queue/outbox, có retry/dedup và trạng thái rõ ràng; webhook chiều vào có signature/dedup và tiếp tục hoạt động khi outbound pause.
- `githubSyncEnabled` mặc định true chỉ áp dụng GitHub Project. Pause giữ pending changes trong queue, không coi là lỗi và không xóa backlog; công việc đã bắt đầu có thể hoàn tất. Resume tiếp tục backlog. Manual retry khi pause phải bị từ chối. Không đưa setting này lên Project KANBANGIT.
- Worker dùng credential GitHub owner đã kết nối; token mất hiệu lực có thể làm job trì hoãn đến khi khôi phục. Không giả vờ sync thành công khi provider từ chối.
- Tuân thủ ngân sách DB của Spec 22.5: pool Prisma dùng chung theo `DATABASE_POOL_MAX` (mặc định 3, 1–10); pool session lock SyncWorker theo `SYNC_WORKER_CONCURRENCY` (mặc định 1, 1–5). Tổng connection của mọi process/replica/local/tool phải nằm trong giới hạn database. Không tạo pool cho từng service/cleanup. Giữ direct/session pool cho advisory session lock; không tự chuyển sang transaction pooler. Luôn release client trong `finally`, destroy session lỗi giữ lock; đóng pool theo lifecycle.
- Attachment production, Gmail/Gemini quota, Render ephemeral disk, GitHub token, webhook URL/CORS và migration là các điểm deploy nhạy cảm. Kiểm tra env/config thật; không ghi secret/log sensitive data. Không tuyên bố đã migrate hay chuyển file nếu chưa xác minh môi trường.

## Notifications và dashboard

- Notification/preferences/retention theo User + Project, không phải account-global. Assignment/status chỉ assignee (không tự gửi cho actor); mention gửi đúng người được nhắc. Issue unassigned gần hạn/đến hạn gửi các thành viên active của Project; overdue chỉ gửi assignee. Email các category mặc định OFF, in-app ON; lời mời email không thuộc các category này.
- Xóa/retention notification theo chính sách không được xóa receipt/event hash, Mention ledger hoặc trạng thái outbox cần cho dedup. Dọn vật lý cần batch/lease/transaction như spec; không dựa vào một UI operation xóa ledger.
- Dashboard Member giới hạn theo assignee hiện tại và quyền cá nhân, nhưng được xem aggregate project progress. Owner có dashboard analytics đầy đủ hơn. Dựng lịch sử progress từ Status History; dữ liệu lịch sử thiếu phải biểu thị thiếu, tuyệt đối không suy diễn.

## AI và Assistant

- AI modules: Progress Summary, Duplicate Issue Detection và Assistant. Mỗi cờ theo Project độc lập. `AI_ALLOW_NON_PUBLIC_PROJECTS` chỉ là chính sách cho phép chia sẻ dữ liệu với provider; không tự bật module. AI lỗi/quota/region không được làm hỏng CRUD bình thường.
- Summary lấy facts từ DB, hỗ trợ khoảng ngày; phân biệt hoạt động trong kỳ với snapshot cuối kỳ. Không bịa trạng thái/assignee/lịch sử/milestone không có trong dữ liệu. Giữ báo cáo đã lưu khi provider lỗi.
- Duplicate detection dùng vector retrieval trong cùng Project rồi model xếp/giải thích ứng viên. Là gợi ý, không phải sự thật và không chặn tạo Issue khi AI lỗi/tắt.
- Assistant là Gemini function calling tới tool allowlist, không phải agent truy cập DB/GitHub tự do. Tool hiện theo spec: `search_issues`, `get_project_summary`, `create_issue`, `update_issue`, `change_issue_status`; không có delete tool. Backend validate/route yêu cầu, giới hạn Project/role/tool arguments, preview mutation và yêu cầu confirm. Confirm kiểm tra lại quyền, trạng thái, snapshot/version và idempotency rồi gọi service nghiệp vụ hiện có; không tạo CRUD riêng.
- Có classifier/rule guard để từ chối prompt ngoài phạm vi hoặc vượt quyền trước khi thực thi tool; model output không phải ranh giới bảo mật. Không thể hứa chặn prompt injection tuyệt đối: mọi tool phải tự authorize/validate, dữ liệu Issue là untrusted, không bao giờ gửi credentials/secrets vào context.
- Conversation/message lưu PostgreSQL riêng User + Project, không localStorage. Retention cá nhân 7/14/30 ngày, mặc định 30; chỉ turn thành công được lưu; lỗi/hủy không ghi lịch sử. RequestId/replay/cancel phải idempotent. Preview action 10 phút; pending cancel atomically `PENDING → CANCELED`; xóa hội thoại làm sạch payload/result mọi trạng thái, chỉ giữ receipt metadata chống replay; không rollback mutation đã xác nhận. Owner không xem lịch sử Member. `aiAssistantEnabled` riêng theo Project; Member dùng nếu bật và quản lý history riêng.
- Dùng Prisma parameterized query cho SQL raw/vector, scope tất cả truy vấn theo project/user đúng nghiệp vụ. Không tự thêm framework agent/MCP hoặc gọi Gemini khi chỉ cần CRUD/history/config.

## Quy trình thay đổi

1. Đọc AGENTS, spec/milestone/report liên quan; truy vết route/controller → DTO/guard → service → Prisma/GitHub/Gemini/storage/realtime trước khi sửa.
2. Đối chiếu API contract, role/provider, data lifecycle, migration, worker/retry, concurrency và side effects. Nêu kế hoạch ngắn trước khi sửa nếu task nhiều module hoặc yêu cầu.
3. Giữ module nhỏ, typed, cohesive; kiểm tra đầu vào không tin cậy bằng DTO/class-validator; lỗi dùng Nest exception chuẩn, không trả stack/internal detail. Không nuốt lỗi hoặc log dữ liệu nhạy cảm.
4. Khi schema đổi: cập nhật Prisma schema, migration SQL, generated client qua script; không tự sửa generated code. Migration phải có chiến lược dữ liệu cũ/rollback phù hợp và được ghi trong spec đúng mục khi người dùng yêu cầu. Không chạy trên DB thật nếu chưa được yêu cầu rõ ràng.
5. Thêm/cập nhật test cho regression khi có harness và thay đổi hành vi cần bảo vệ. Không chạy test/build/lint nếu người dùng không yêu cầu kiểm chứng; nếu chạy thì báo đúng lệnh/kết quả và test opt-in/skipped.
6. Bảo toàn sửa đổi không liên quan. Kết thúc báo file/API/schema/migration/quyền/kiểm chứng/giới hạn; không tự chuyển milestone hay deploy.

## Lệnh dự án

Chạy từ `kanbangit-be/`; xác minh `package.json` trước khi dùng:

```bash
npm run start:dev
npm run build
npm run typecheck
npm run lint
npm test
npm run db:validate
npm run db:generate
npm run db:migrate
```

`db:migrate` áp dụng migration lên database trong `DATABASE_URL`; chỉ chạy khi được yêu cầu và đã xác nhận đúng môi trường. `db:push` và `db:vector-index` cũng có thể thay đổi database; không dùng để né migration review.
