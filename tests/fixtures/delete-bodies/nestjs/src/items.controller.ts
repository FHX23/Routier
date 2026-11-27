import { Body, Controller, Delete } from '@nestjs/common';

class DeleteItemDto {
  reason!: string;
}

@Controller('items')
export class ItemsController {
  @Delete()
  remove(@Body() dto: DeleteItemDto) {
    return { deleted: true, reason: dto.reason };
  }
}
