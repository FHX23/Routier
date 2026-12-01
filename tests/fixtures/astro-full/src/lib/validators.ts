export interface ValidationResult<T> {
  ok: boolean;
  data?: T;
  errors: string[];
}

export type ItemPriority = 'low' | 'medium' | 'high';

export interface ItemStep {
  title: string;
  order: number;
}

export interface ItemInput {
  name: string;
  description: string | null;
  priority: ItemPriority;
  tags: string[];
  steps: ItemStep[];
}

export function validateItem(raw: unknown): ValidationResult<ItemInput> {
  const body = (raw ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof body.name !== 'string' || !body.name.trim()) {
    errors.push('Name is required.');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    data: {
      name: String(body.name),
      description: typeof body.description === 'string' ? body.description : null,
      priority: (body.priority as ItemPriority) ?? 'medium',
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
      steps: [],
    },
  };
}
