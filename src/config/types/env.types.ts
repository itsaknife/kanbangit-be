export interface Env {
  NODE_ENV: string;
  PORT: number;
  /** Địa chỉ giao diện web, dùng cho CORS và chuyển hướng sau khi đăng nhập. */
  FRONTEND_URL: string;
  /** Địa chỉ backend mà trình duyệt truy cập được, dùng làm callback của GitHub OAuth. */
  API_URL: string;
  /** Địa chỉ công khai mà GitHub gửi webhook tới (khi chạy ở máy cá nhân là kênh smee.io hoặc ngrok). */
  WEBHOOK_URL: string;
  DATABASE_URL: string;
  /** Bật SSL khi nối database (Supabase cần bật, Postgres cài trên máy thì tắt). */
  DATABASE_SSL: boolean;
  DATABASE_POOL_MAX: number;
  SYNC_WORKER_CONCURRENCY: number;
  SYNC_WORKER_ENABLED: boolean;
  NOTIFICATION_WORKER_ENABLED: boolean;
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  GMAIL_SENDER_EMAIL?: string;
  ATTACHMENT_STORAGE_PATH?: string;
  ATTACHMENT_STORAGE_DRIVER?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  SUPABASE_ATTACHMENT_BUCKET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  GITHUB_WEBHOOK_SECRET: string;
  JWT_SECRET: string;
  /** Khóa 32 byte dạng hex (64 ký tự) để mã hóa token GitHub trong database. */
  TOKEN_ENCRYPTION_KEY: string;
  /** Lệch múi giờ so với UTC tính bằng phút, dùng để chia tuần cho dashboard (Việt Nam = 420). */
  TZ_OFFSET_MINUTES: number;
  GEMINI_API_KEY?: string;
  AI_ALLOW_NON_PUBLIC_PROJECTS: boolean;
  GEMINI_MODEL: string;
  GEMINI_EMBEDDING_MODEL: string;
  /** Độ giống tối thiểu (0 đến 1) để một issue được xem là ứng viên trùng. */
  DUPLICATE_MIN_SIMILARITY: number;
}
