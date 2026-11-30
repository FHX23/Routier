import { Body, Controller, Get, Param, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { UpdateStateDto } from './dto/update-state.dto';
import { ItemsService } from './items.service';

class OptionalJwtAuthGuard {}

@Controller('items')
export class ItemsController {
  constructor(private readonly itemsService: ItemsService) {}

  @Get()
  findAll() {
    return this.itemsService.findAll();
  }

  @Get(':id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  findOne(@Param('id') id: string) {
    return this.itemsService.findOne(id);
  }

  @Patch(':id/state')
  updateState(@Param('id') id: string, @Body() dto: UpdateStateDto) {
    return { id, state: dto.state };
  }
}
