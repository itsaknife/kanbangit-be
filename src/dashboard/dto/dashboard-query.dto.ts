import { IsIn, IsOptional, Matches } from 'class-validator';

export class DashboardQuery {
  @IsOptional() @IsIn(['all', 'week', 'month', 'custom']) period?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @IsIn(['all', 'week', 'month', 'custom']) progressPeriod?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) progressFrom?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) progressTo?: string;
  @IsOptional() @IsIn(['day', 'week', 'month']) groupBy?: 'day' | 'week' | 'month';
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) weekStart?: string;
}
