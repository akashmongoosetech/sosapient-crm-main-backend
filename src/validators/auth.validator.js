import { z } from 'zod';

export const loginSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.'),
  password: z.string().min(1, 'Password is required.'),
  rememberMe: z.boolean().optional(),
});

export const registerSchema = z.object({
  firstName: z.string().trim().min(1, 'First name is required.').max(60),
  lastName: z.string().trim().min(1, 'Last name is required.').max(60),
  email: z.string().trim().email('Valid company email is required.'),
  mobile: z.string().trim().max(30).optional().default(''),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(100),
  inviteToken: z.string().trim().optional().default(''),
  website: z.string().trim().max(200).optional().default(''),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Valid email address is required.'),
  website: z.string().trim().max(200).optional().default(''),
});

export const validateResetTokenSchema = z.object({
  token: z.string().trim().min(16, 'Reset token is required.'),
});

export const resetPasswordSchema = z
  .object({
    token: z.string().trim().min(16, 'Reset token is required.'),
    newPassword: z.string().min(8, 'New password must be at least 8 characters.').max(100),
    confirmPassword: z.string().min(8, 'Please confirm your new password.').max(100),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required.'),
    newPassword: z.string().min(8, 'New password must be at least 8 characters.').max(100),
  })
  .refine((data) => data.newPassword !== data.currentPassword, {
    message: 'New password must be different from your current password.',
    path: ['newPassword'],
  });
