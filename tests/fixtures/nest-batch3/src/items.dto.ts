import { TicketPriority } from '@prisma/client';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  Equals,
  IsArray,
  IsDateString,
  IsEnum,
  IsHexadecimal,
  IsIn,
  IsInt,
  IsUUID,
  Length,
  Max,
  MinLength,
} from 'class-validator';
import { ALLOWED_CHANNELS, ItemKind } from './constants.js';
import { IsRequiredEmail } from './decorators.js';

export class CreateBatch3ItemDto {
  @Max(10_000_000)
  @IsInt()
  budget!: number;

  @IsEnum(TicketPriority)
  priority!: TicketPriority;

  @IsIn(ALLOWED_CHANNELS)
  channel!: string;

  @IsIn([ItemKind.ALPHA, ItemKind.BETA])
  kind!: ItemKind;

  @IsArray()
  @ArrayMaxSize(2)
  @IsUUID('4', { each: true })
  tagIds!: string[];

  @IsArray()
  @IsIn(ALLOWED_CHANNELS, { each: true })
  @MinLength(3, { each: true })
  channels!: string[];

  @IsHexadecimal()
  @Length(24, 24)
  objectId!: string;

  @Equals('v1')
  apiVersion!: string;

  @IsDateString({ strict: true })
  scheduledAt!: string;

  @IsRequiredEmail()
  contactEmail!: string;

  @ApiProperty({ example: 'note-1', required: false })
  note!: string;

  @ApiPropertyOptional({ enum: ['draft', 'published'] })
  state?: string;
}
