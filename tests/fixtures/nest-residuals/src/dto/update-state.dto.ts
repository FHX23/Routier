import { ApiProperty } from '@nestjs/swagger';
import { ItemState } from '@prisma/client';
import { IsIn } from 'class-validator';

export const ALLOWED_ITEM_STATES = [ItemState.DRAFT, ItemState.ACTIVE] as const;

export class UpdateStateDto {
  @ApiProperty({ enum: ALLOWED_ITEM_STATES })
  @IsIn(ALLOWED_ITEM_STATES)
  state: (typeof ALLOWED_ITEM_STATES)[number];
}
