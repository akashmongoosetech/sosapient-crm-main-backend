import { z } from 'zod';
import { INQUIRY_TOPICS } from '../models/Inquiry.js';

export const publicInquirySchema = z.object({
  fullName: z.string().trim().min(2, 'Please enter your full name.').max(100),
  email: z.string().trim().email('Please provide a valid work email address.').max(160),
  companyName: z.string().trim().max(120).optional().default(''),
  teamSize: z.enum(['1-10', '11-50', '51-200', '200+', '']).optional().default(''),
  topic: z.enum(INQUIRY_TOPICS).optional().default('General Inquiry'),
  message: z
    .string()
    .trim()
    .min(10, 'Please include at least 10 characters describing your inquiry.')
    .max(2000),
  // Honeypot anti-spam trap — must remain empty for legitimate human submissions
  website: z.string().trim().max(200).optional().default(''),
});
