import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsUUID,
  ValidateIf,
} from 'class-validator';

export class DeleteNotificationsDto {
  @IsIn(['ALL', 'SELECTED']) scope!: 'ALL' | 'SELECTED';
  @ValidateIf(
    (value: DeleteNotificationsDto) => value.scope === 'SELECTED' || value.ids !== undefined,
  )
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  ids?: string[];
}
