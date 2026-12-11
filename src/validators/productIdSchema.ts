import { z } from 'zod';

export const productIdParamSchema = z.object({
  id: z.coerce.number().int().positive('Product ID must be a positive number').max(2_147_483_647),
});

export type ProductIdParams = z.infer<typeof productIdParamSchema>;
