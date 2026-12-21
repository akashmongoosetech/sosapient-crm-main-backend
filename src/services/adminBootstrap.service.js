import { User } from '../models/index.js';
import { env } from '../config/env.js';
import { hashPassword } from '../utils/jwt.js';

export const ADMIN_ROLE = 'Admin';

export async function bootstrapInitialAdmin() {
  const adminEmail = env.admin.email;
  const adminPassword = env.admin.password;

  if (!adminEmail) {
    console.log(
      '[Admin Bootstrap] ADMIN_EMAIL is not set. Skipping initial Admin account creation.'
    );
    return { created: false, reason: 'ADMIN_EMAIL not configured' };
  }

  if (!adminPassword) {
    console.log(
      `[Admin Bootstrap] ADMIN_PASSWORD is not set for ${adminEmail}. Skipping initial Admin account creation.`
    );
    return { created: false, reason: 'ADMIN_PASSWORD not configured' };
  }

  const normalizedEmail = adminEmail.toLowerCase();

  const existingAdmin = await User.findOne({ email: normalizedEmail }).lean();

  if (existingAdmin) {
    if (existingAdmin.role === ADMIN_ROLE) {
      console.log(
        `[Admin Bootstrap] Admin account already exists (${normalizedEmail}, role=Admin). Skipping creation — idempotent.`
      );
      return { created: false, reason: 'admin already exists' };
    }
    console.warn(
      `[Admin Bootstrap] CONFLICT: A user already exists with email ${normalizedEmail} but their role is '${existingAdmin.role}', not '${ADMIN_ROLE}'. Do not overwrite or promote automatically. An authorized administrator must resolve this manually.`
    );
    return {
      created: false,
      reason: 'conflict: existing user with non-Admin role',
      email: normalizedEmail,
      existingRole: existingAdmin.role,
    };
  }

  const avatarColor = '#635BDB';

  await User.create({
    first_name: 'Admin',
    last_name: 'Account',
    email: normalizedEmail,
    mobile: '',
    password_hash: await hashPassword(adminPassword),
    role: ADMIN_ROLE,
    status: 'active',
    manager_id: null,
    department: 'Executive',
    designation: 'System Administrator',
    avatar_color: avatarColor,
    must_change_password: false,
  });

  console.log(
    `[Admin Bootstrap] Initial Admin account created (${normalizedEmail}, role=Admin, status=active). Password is bcrypt-hashed — never stored plaintext.`
  );

  return { created: true, email: normalizedEmail, role: ADMIN_ROLE };
}
