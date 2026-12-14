import { z } from 'zod';

export const MAX_ITEM_QUANTITY = 99;

const numericInput = (value: unknown) => typeof value === 'string' ? Number(value) : value;

const productIdSchema = z.preprocess(
    numericInput,
    z.number().int().positive('Product ID must be a positive number').max(2_147_483_647),
);
const quantitySchema = z.preprocess(
    numericInput,
    z.number()
        .int('Quantity must be a whole number')
        .min(1, 'Quantity must be at least 1')
        .max(MAX_ITEM_QUANTITY, `Quantity cannot exceed ${MAX_ITEM_QUANTITY}`),
);

export const addToBasketSchema = z.object({
    productId: productIdSchema,
    quantity: quantitySchema.default(1),
}).strict();

export type AddToBasketInput = z.infer<typeof addToBasketSchema>;

export const basketItemParamsSchema = z.object({
    productId: productIdSchema,
}).strict();

export const updateBasketItemSchema = z.object({
    quantity: quantitySchema,
}).strict();
