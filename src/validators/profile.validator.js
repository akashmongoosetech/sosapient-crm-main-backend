import { z } from 'zod';

export const updateProfileSchema = z.object({
  firstName: z.string().trim().min(1, 'First name is required.').max(60).optional(),
  lastName: z.string().trim().min(1, 'Last name is required.').max(60).optional(),
  email: z.string().trim().email('Please provide a valid email address.').optional(),
  mobile: z.string().trim().max(30).optional(),
});
