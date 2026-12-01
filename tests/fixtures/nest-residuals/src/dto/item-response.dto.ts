export class ItemViewDto {
  id: string;
  title: string;
  count: number;
}

export interface PaginatedItems<T> {
  items: T[];
  total: number;
}
