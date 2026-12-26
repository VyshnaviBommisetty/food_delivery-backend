const { z } = require('zod');

const orderItemSchema = z.object({
  name: z.string().min(1).max(120),
  quantity: z.number().int().min(1).max(50),
  unit_price_paise: z.number().int().positive().optional(),
  unitPricePaise: z.number().int().positive().optional(),
});

const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid().optional(),
    restaurantId: z.string().uuid().optional(),
    amount_paise: z.number().int().positive().optional(),
    amountPaise: z.number().int().positive().optional(),
    amount: z.number().int().positive().optional(),
    items: z.array(orderItemSchema).min(1).max(50).optional(),
    delivery_address: z.string().max(300).optional(),
    deliveryAddress: z.string().max(300).optional(),
    delivery_lat: z.number().min(-90).max(90).optional(),
    deliveryLat: z.number().min(-90).max(90).optional(),
    delivery_lng: z.number().min(-180).max(180).optional(),
    deliveryLng: z.number().min(-180).max(180).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
  })
  .refine((data) => Boolean(data.restaurant_id || data.restaurantId), {
    message: 'restaurant_id is required',
    path: ['restaurant_id'],
  });

const updateOrderStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

const orderIdParamsSchema = z.object({
  id: z.string().uuid('Valid order UUID is required'),
});

module.exports = {
  createOrderSchema,
  updateOrderStatusSchema,
  orderIdParamsSchema,
};
