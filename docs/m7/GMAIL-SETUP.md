# Gmail API — tài khoản gửi thư hệ thống M7

Cập nhật 20/11/2026 theo yêu cầu dùng Vercel + Render và không cần mua domain gửi mail.

MailService gửi invitation và notification từ **một mailbox Gmail dành cho KanbanGit**, qua HTTPS. Không lấy token Google Login của người dùng, không thêm scope Gmail vào đăng nhập M6. FE, API nghiệp vụ, schema và migration không thay đổi. Không dùng SMTP hoặc App Password.

## 1. Google Cloud

1. Tạo/chọn một Google Cloud project dành cho mail. Trong APIs & Services → Library, bật **Gmail API**.
2. Cấu hình OAuth consent screen (Google Auth Platform → Branding/Audience/Data Access). Nếu dùng Testing, thêm chính tài khoản Gmail gửi thư vào Test users. Chỉ tài khoản gửi cần cấp quyền, người nhận thư không cần là test user của OAuth app này.
3. Tạo OAuth client loại **Web application** dành cho mail; thêm Authorized redirect URI chính xác:
   `https://developers.google.com/oauthplayground`
4. Lưu Client ID và Client secret làm `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`. Đây là credential riêng; không sửa callback `/auth/google/callback` của Google Login đang chạy.

## 2. Cấp quyền cho tài khoản gửi

1. Mở [Google OAuth Playground](https://developers.google.com/oauthplayground/).
2. Trong biểu tượng Settings, bật **Use your own OAuth credentials**, nhập OAuth client ID/secret vừa tạo. Chọn access type **Offline** và yêu cầu consent nếu cần cấp lại refresh token.
3. Nhập duy nhất scope `https://www.googleapis.com/auth/gmail.send`, chọn Authorize APIs và đăng nhập đúng tài khoản Gmail sẽ gửi thư.
4. Exchange authorization code for tokens. Copy **refresh token** vào secret `GMAIL_REFRESH_TOKEN`; không dùng access token ngắn hạn và không gửi token vào chat/log/repository.
5. Đặt `GMAIL_SENDER_EMAIL` bằng địa chỉ chính của tài khoản vừa cấp quyền, ví dụ `kanbangit.demo@gmail.com`. Không nhập `KanbanGit <...>` vào biến này; code tự thêm tên hiển thị KanbanGit. Không cần xác minh domain FE/BE.

Google có thể từ chối cấp quyền nếu consent screen/test user/scope chưa đúng. Không bỏ qua chặn truy cập của Google; kiểm tra cấu hình OAuth client và tài khoản gửi.

## 3. Cấu hình local/Render

```env
GMAIL_CLIENT_ID=your-mail-client.apps.googleusercontent.com
GMAIL_CLIENT_SECRET=your-mail-client-secret
GMAIL_REFRESH_TOKEN=your-sender-refresh-token
GMAIL_SENDER_EMAIL=kanbangit.demo@gmail.com
NOTIFICATION_WORKER_ENABLED=true
```

Local đặt trong `kanbangit-be/.env`; Render đặt trong service → Environment rồi redeploy/restart. Không đưa secret lên Vercel/FE hoặc biến NEXT_PUBLIC_*. Xóa cấu hình RESEND_API_KEY/MAIL_FROM cũ khi không còn dùng. Giữ nguyên GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET cho login.

Nếu thiếu bất kỳ biến Gmail nào: invitation báo chưa cấu hình trước khi tạo lời mời; worker để email outbox chờ. Các chức năng Issue/Team/in-app vẫn dùng luồng hiện có. Transport tự làm mới access token qua refresh_token; khi refresh token bị thu hồi/hết hạn phải cấp quyền lại và thay secret.

## 4. Giới hạn cần biết cho đồ án

- OAuth app External ở **Testing** có refresh token thường hết hạn sau 7 ngày khi yêu cầu Gmail scope. Trước buổi demo cần kiểm tra/cấp lại; muốn vận hành lâu dài phải xử lý publishing/verification theo yêu cầu Google. Chuyển Production không tự động đồng nghĩa đã được Google xác minh.
- Chỉ dùng `gmail.send`, không yêu cầu quyền đọc hộp thư/đọc Sent để dò trùng. Mailbox chịu quota và chính sách gửi của Gmail.
- Gmail API không có idempotency key cho `messages.send`. Message-ID ổn định theo notification/invitation hỗ trợ theo dõi, **không bảo đảm exactly-once**. Nếu Gmail đã nhận thư nhưng response bị mất hoặc process chết trước khi outbox ghi SENT, retry có thể gửi trùng. Ledger Mention và outbox vẫn ngăn tạo event trùng ở phía ứng dụng.
- Transport chỉ retry ngay một lần khi Gmail trả 401 rõ ràng. Timeout, 429 hoặc 5xx trả lỗi đã làm sạch cho retry hiện có ở notification worker; invitation thất bại vẫn bị thu hồi để Owner gửi lại như M7.
- Render Free có thể ngủ khi không có traffic; worker trong process sẽ không chạy lúc service ngủ. Các biến mail không tự bảo đảm scheduler chạy chính xác 08:00 trên gói này. M7 hiện bắt kịp trong ngày sau khi service hoạt động lại.

## 5. Kiểm tra thực tế sau cấu hình

Restart backend, tạo Project local, mời một email bạn kiểm soát, nhận thư và kiểm tra liên kết FE; chấp nhận bằng tài khoản có email verified khớp chính xác. Sau đó kiểm tra một Assignment/Mention gửi cho người khác actor và tắt email preference để kiểm tra không gửi. Không dùng test này để mời/gửi tới người khác khi chưa có sự đồng ý.

Trong lượt chuyển transport, test chỉ mock Google; chưa gửi thư thật hoặc sử dụng secret thật. Không cần chạy migration mới cho thay đổi Gmail này.

Kiểm chứng code ngày 20/11/2026: 12 test transport Gmail pass, suite backend 349 pass/137 opt-in skip; TypeScript, Oxlint, Prettier các file thay đổi và Nest build pass. Test bao gồm MIME tiếng Việt, header injection, credential thiếu, token cache/expiry/concurrent refresh, 401 một lần và 403/429/5xx không gửi lặp tức thì. Không thay đổi FE hoặc các migration M7 đã chuẩn bị trước đó.

## Tham chiếu

- [Gửi MIME/base64url](https://developers.google.com/workspace/gmail/api/guides/sending).
- [Endpoint và scope gmail.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send).
- [OAuth refresh token và thời hạn Testing](https://developers.google.com/identity/protocols/oauth2#expiration).
- [Giới hạn Render Free](https://render.com/docs/free).
