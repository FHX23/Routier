import { Body, Controller, Delete, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBadRequestResponse, ApiCreatedResponse, ApiOkResponse } from '@nestjs/swagger';
import { IsBoolean, IsNumber, IsString, IsUUID, Min } from 'class-validator';

export class ProductDto {
  @IsUUID()
  id!: string;

  @IsString()
  name!: string;

  @IsNumber()
  @Min(1)
  price!: number;

  @IsBoolean()
  inStock!: boolean;
}

export class CreateProductDto {
  @IsString()
  name!: string;

  @IsNumber()
  @Min(1)
  price!: number;
}

export class ProblemDto {
  @IsString()
  reason!: string;
}

@Controller('products')
export class ProductsController {
  @Get()
  async findAll(): Promise<ProductDto[]> {
    return [];
  }

  @Post()
  @ApiCreatedResponse({ type: ProductDto, description: 'Product created' })
  @ApiBadRequestResponse({ type: ProblemDto })
  async create(@Body() _dto: CreateProductDto) {
    return {};
  }

  @Get('featured')
  @ApiOkResponse({ type: [ProductDto] })
  featured() {
    return [];
  }

  @Delete(':id')
  @HttpCode(204)
  remove(): void {}
}
