import * as yup from 'yup';
import { object, string, number } from 'yup';

export const createOrderSchema = yup.object({
  customerEmail: yup.string().email().required(),
  quantity: yup.number().integer().min(1).max(50).required(),
  coupon: yup.string().min(6).max(12),
  currency: yup.string().oneOf(['USD', 'CLP']).default('USD'),
  referenceCode: yup.string().matches(/^[A-Z]{3}-\d{4}$/).required(),
});

export const listOrdersQuery = object({
  status: string().oneOf(['pending', 'paid']).required(),
  page: number().integer().min(1),
});
