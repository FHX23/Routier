import { Injectable } from '@nestjs/common';
import { ItemViewDto, PaginatedItems } from './dto/item-response.dto';

@Injectable()
export class ItemsService {
  async findAll(): Promise<PaginatedItems<ItemViewDto>> {
    return { items: [], total: 0 };
  }

  async findOne(id: string): Promise<ItemViewDto> {
    return { id, title: 'Sample', count: 1 };
  }
}
