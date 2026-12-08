export interface WeekRange {
  /** Thứ Hai đầu tuần, yyyy-MM-dd (giờ địa phương). */
  weekStart: string;
  /** Chủ nhật cuối tuần, yyyy-MM-dd (giờ địa phương). */
  weekEnd: string;
  /** Thời điểm bắt đầu tuần (UTC). */
  startUtc: Date;
  /** Thời điểm bắt đầu tuần kế tiếp (UTC), không tính vào tuần này. */
  endUtc: Date;
}
