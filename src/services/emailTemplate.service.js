import { env } from '../config/env.js';

const DEFAULT_BRAND_LOGO_URL =
  'https://ik.imagekit.io/sentyaztie/Dicon.png?updatedAt=1750067621393';

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolveSafeHttpUrl(rawUrl, fallback = '') {
  const candidate = String(rawUrl || '').trim();
  if (!candidate) return fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // fallback below
  }
  return fallback;
}

export function buildWelcomeEmailTemplate({
  user,
  temporaryPassword,
  loginUrl,
  company = {},
  createdByName = 'Administrator',
  isResend = false,
}) {
  const brandName = String(company.name || env.company.name || 'Sosapient CRM').trim();
  const logoUrl = resolveSafeHttpUrl(
    company.logoUrl || env.company.logoUrl || DEFAULT_BRAND_LOGO_URL,
    DEFAULT_BRAND_LOGO_URL
  );
  const websiteUrl = resolveSafeHttpUrl(
    company.website || env.company.website || 'https://sosapient.in',
    'https://sosapient.in'
  );
  const supportEmail = String(
    company.supportEmail || env.company.supportEmail || 'support@sosapient.in'
  ).trim();
  const supportPhone = String(company.phone || env.company.phone || '').trim();
  const resolvedLoginUrl = resolveSafeHttpUrl(
    loginUrl || `${env.company.frontendUrl}/login`,
    'http://localhost:3000/login'
  );

  const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'Team Member';
  const username = user.username || String(user.email || '').split('@')[0] || 'user';
  const email = user.email || '';
  const mobile = user.mobile || 'Not provided';
  const role = user.role || 'Sales Executive';
  const department = user.department || 'Sales';

  const subject = isResend
    ? `Your Updated ${brandName} Account Credentials`
    : `Welcome to ${brandName} — Your Account Is Ready`;

  const safeBrand = escapeHtml(brandName);
  const safeLogo = escapeHtml(logoUrl);
  const safeFullName = escapeHtml(fullName);
  const safeUsername = escapeHtml(username);
  const safeEmail = escapeHtml(email);
  const safeMobile = escapeHtml(mobile);
  const safeTempPw = escapeHtml(temporaryPassword);
  const safeRole = escapeHtml(role);
  const safeDept = escapeHtml(department);
  const safeLoginUrl = escapeHtml(resolvedLoginUrl);
  const safeWebsite = escapeHtml(websiteUrl);
  const safeSupportEmail = escapeHtml(supportEmail);
  const safeSupportPhone = escapeHtml(supportPhone);
  const safeCreator = escapeHtml(createdByName);
  const currentYear = new Date().getFullYear();

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F6FA;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#172033;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F4F6FA;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:14px;overflow:hidden;">
          <!-- Header -->
          <tr>
            <td style="background-color:#635BDB;padding:24px 28px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                      <tr>
                        <td style="background-color:#FFFFFF;border-radius:10px;padding:6px;width:36px;height:36px;text-align:center;vertical-align:middle;">
                          <img src="${safeLogo}" alt="${safeBrand} logo" width="24" height="24" style="display:block;border:0;width:24px;height:24px;object-fit:contain;" />
                        </td>
                        <td style="padding-left:12px;vertical-align:middle;">
                          <div style="font-size:18px;font-weight:700;color:#FFFFFF;letter-spacing:-0.01em;line-height:1.2;">${safeBrand}</div>
                          <div style="font-size:12px;color:#E0E7FF;margin-top:2px;">Enterprise Sales &amp; Lead Management</div>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Greeting -->
          <tr>
            <td style="padding:28px 28px 8px 28px;">
              <h1 style="margin:0 0 12px 0;font-size:20px;line-height:1.3;color:#0F172A;font-weight:700;">
                Welcome to ${safeBrand}, ${safeFullName}!
              </h1>
              <p style="margin:0 0 14px 0;font-size:14px;line-height:1.6;color:#334155;">
                Your CRM workspace account has been provisioned by <strong>${safeCreator}</strong>. You can now sign in to manage leads, track sales follow-ups, and collaborate with your team.
              </p>
            </td>
          </tr>

          <!-- Credentials Card -->
          <tr>
            <td style="padding:8px 28px 18px 28px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;">
                <tr>
                  <td style="padding:16px 20px;border-bottom:1px solid #E2E8F0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#475569;">
                    Your Account Credentials
                  </td>
                </tr>
                <tr>
                  <td style="padding:14px 20px;">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="font-size:13px;line-height:1.6;">
                      <tr>
                        <td style="padding:5px 0;color:#64748B;width:145px;">Full Name</td>
                        <td style="padding:5px 0;color:#0F172A;font-weight:600;">${safeFullName}</td>
                      </tr>
                      <tr>
                        <td style="padding:5px 0;color:#64748B;">Username</td>
                        <td style="padding:5px 0;color:#0F172A;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${safeUsername}</td>
                      </tr>
                      <tr>
                        <td style="padding:5px 0;color:#64748B;">Email</td>
                        <td style="padding:5px 0;color:#0F172A;font-weight:600;">${safeEmail}</td>
                      </tr>
                      <tr>
                        <td style="padding:5px 0;color:#64748B;">Mobile</td>
                        <td style="padding:5px 0;color:#0F172A;">${safeMobile}</td>
                      </tr>
                      <tr>
                        <td style="padding:5px 0;color:#64748B;">Account Role</td>
                        <td style="padding:5px 0;color:#0F172A;font-weight:600;">${safeRole} (${safeDept})</td>
                      </tr>
                      <tr>
                        <td style="padding:8px 0 4px 0;color:#64748B;">Temporary Password</td>
                        <td style="padding:8px 0 4px 0;">
                          <span style="display:inline-block;padding:4px 10px;background-color:#EEF2FF;border:1px solid #C7D2FE;border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:14px;font-weight:700;color:#312E81;letter-spacing:0.03em;">${safeTempPw}</span>
                        </td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0 0 0;color:#64748B;">Login URL</td>
                        <td style="padding:6px 0 0 0;">
                          <a href="${safeLoginUrl}" style="color:#635BDB;text-decoration:underline;word-break:break-all;">${safeLoginUrl}</a>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- CTA Button -->
          <tr>
            <td align="center" style="padding:4px 28px 20px 28px;">
              <a href="${safeLoginUrl}" style="display:inline-block;background-color:#635BDB;color:#FFFFFF;text-decoration:none;font-size:13px;font-weight:700;letter-spacing:0.04em;padding:13px 26px;border-radius:8px;">
                LOGIN TO YOUR ACCOUNT
              </a>
            </td>
          </tr>

          <!-- Security Notice -->
          <tr>
            <td style="padding:0 28px 24px 28px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;">
                <tr>
                  <td style="padding:14px 18px;">
                    <div style="font-size:13px;font-weight:700;color:#92400E;margin-bottom:6px;">
                      Important Security Instructions
                    </div>
                    <p style="margin:0 0 10px 0;font-size:13px;line-height:1.55;color:#78350F;">
                      For your account protection, you will be required to change this temporary password immediately upon your first sign-in.
                    </p>
                    <ul style="margin:0;padding-left:18px;font-size:12px;line-height:1.65;color:#78350F;">
                      <li>Change your password immediately after signing in for the first time.</li>
                      <li>Use a strong password with at least 8 characters, letters, numbers, and symbols.</li>
                      <li>Never share your CRM credentials or temporary password with anyone.</li>
                      <li>Sign out when using shared or unattended workstations.</li>
                      <li>Contact your administrator right away if you notice any unauthorized access.</li>
                    </ul>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#F8FAFC;border-top:1px solid #E2E8F0;padding:18px 28px;font-size:12px;line-height:1.6;color:#64748B;">
              <div style="font-weight:600;color:#334155;">${safeBrand}</div>
              <div>
                Website: <a href="${safeWebsite}" style="color:#635BDB;text-decoration:none;">${safeWebsite}</a>
                &nbsp;·&nbsp;
                Support: <a href="mailto:${safeSupportEmail}" style="color:#635BDB;text-decoration:none;">${safeSupportEmail}</a>
                ${safeSupportPhone ? `&nbsp;·&nbsp; Phone: ${safeSupportPhone}` : ''}
              </div>
              <div style="margin-top:6px;font-size:11px;color:#94A3B8;">
                &copy; ${currentYear} ${safeBrand}. This is an automated account provisioning email; please do not forward it.
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Welcome to ${brandName}, ${fullName}!`,
    '',
    `Your CRM workspace account has been created by ${createdByName}.`,
    '',
    'YOUR ACCOUNT CREDENTIALS',
    `Full Name: ${fullName}`,
    `Username: ${username}`,
    `Email: ${email}`,
    `Mobile: ${mobile}`,
    `Account Role: ${role} (${department})`,
    `Temporary Password: ${temporaryPassword}`,
    `Login URL: ${resolvedLoginUrl}`,
    '',
    'IMPORTANT SECURITY NOTICE',
    'You will be required to change this temporary password upon your first login.',
    '- Change your password immediately after first login.',
    '- Choose a strong password (8+ characters with mixed characters).',
    '- Never share your login credentials with anyone.',
    '- Always sign out on shared workstations.',
    '- Report suspicious account activity to your administrator immediately.',
    '',
    `${brandName}`,
    `Website: ${websiteUrl}`,
    `Support: ${supportEmail}${supportPhone ? ` | Phone: ${supportPhone}` : ''}`,
  ].join('\n');

  return { subject, html, text };
}
