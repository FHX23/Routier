import * as v from 'valibot';
import { object, number, pipe, picklist, optional, minValue, maxValue } from 'valibot';

export const createWebhookSchema = v.object({
  callbackUrl: v.pipe(v.string(), v.url()),
  events: v.pipe(v.array(v.picklist(['order.created', 'order.paid'])), v.minLength(1)),
  secret: v.optional(v.pipe(v.string(), v.minLength(16))),
  active: v.optional(v.boolean(), true),
});

export const searchWebhooksQuery = object({
  event: picklist(['order.created', 'order.paid']),
  limit: optional(pipe(number(), minValue(1), maxValue(100))),
});
