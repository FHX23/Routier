import { applyDecorators, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty } from 'class-validator';

class JwtAuthGuard {}

export function IsRequiredEmail() {
  return applyDecorators(
    IsEmail(),
    IsNotEmpty(),
    ApiProperty({ example: 'contact@example.org' }),
  );
}

export function AuthProtected() {
  return applyDecorators(UseGuards(JwtAuthGuard), ApiBearerAuth());
}
