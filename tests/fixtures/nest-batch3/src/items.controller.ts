import { Body, Controller, Get, ParseBoolPipe, ParseIntPipe, Post, Query } from '@nestjs/common';
import { AuthProtected } from './decorators.js';
import { CreateBatch3ItemDto } from './items.dto.js';

class FilterDto {
  search?: string;
}

@Controller('batch3')
export class Batch3Controller {
  @AuthProtected()
  @Post()
  create(@Body() dto: CreateBatch3ItemDto) {
    return dto;
  }

  @Get()
  list(
    @Query('limit', ParseIntPipe) limit?: number,
    @Query('active', ParseBoolPipe) active?: boolean,
    @Query('page') page: number = 1,
    @Query() filters?: FilterDto,
  ) {
    return { limit, active, page, filters };
  }
}
