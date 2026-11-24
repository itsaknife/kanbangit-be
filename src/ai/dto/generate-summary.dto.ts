import { IsOptional, Matches } from 'class-validator';

export class GenerateSummaryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;

  /** Legacy week input; omit all fields for this week. Mutually exclusive with from/to. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'weekStart phải có dạng yyyy-MM-dd' })
  weekStart?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  weekEnd?: string;
}
