import { ConflictException } from '@nestjs/common';

export function conflict(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002')
    throw new ConflictException({
      code: 'RESOURCE_CONFLICT',
      message: 'Tên Team đã được sử dụng trong Project',
    });
  throw error;
}
