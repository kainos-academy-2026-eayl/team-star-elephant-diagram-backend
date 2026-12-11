import { z } from 'zod';

export const shippingAddressSchema = z.object({
    addressLine1: z.string().trim().min(1).max(100),
    addressLine2: z.string().trim().max(100).optional(),
    city: z.string().trim().min(1).max(50),
    postcode: z.string().trim().min(1).max(20),
}).strict();
