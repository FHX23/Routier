import { z } from 'zod';

export const validateWithSchema = <T extends z.ZodTypeAny>(schema: T, payload: unknown): z.infer<T> => {
  return schema.parse(payload);
};

export const createInviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(['member', 'admin']),
});

export const acceptInviteSchema = z.object({
  accept: z.boolean(),
});
