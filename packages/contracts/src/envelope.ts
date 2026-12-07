import { z } from "zod";

/** `{ "data": T }` */
export function dataEnvelope<T extends z.ZodType>(data: T) {
  return z.strictObject({ data });
}

/** `{ "data": T[], "page": { "nextCursor": string | null } }` */
export function pageEnvelope<T extends z.ZodType>(item: T) {
  return z.strictObject({
    data: z.array(item),
    page: z.strictObject({ nextCursor: z.string().nullable() }),
  });
}

export const paginationQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
});
