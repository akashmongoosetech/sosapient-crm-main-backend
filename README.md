# Sosapient CRM — Standalone Backend (Node.js + Express + MongoDB)

Production-ready, strictly decoupled REST API backend built in **JavaScript (ES Modules)** with **Express.js** and **MongoDB (Mongoose)**. Designed directly around the audited React + TypeScript frontend (`../frontend-analysis.md`).

## Tech Stack
- **Runtime:** Node.js 20+ (ES Modules, `"type": "module"`)
- **Framework:** Express.js 4
- **Database & ODM:** MongoDB + Mongoose 8 (20 normalized collections with relational `ObjectId` refs & compound indexes)
- **Authentication & Security:** JWT Access + Rotating HttpOnly Refresh Cookies, `bcryptjs`, `helmet`, strict `cors`, `express-rate-limit`, `cookie-parser`, custom NoSQL operator injection sanitizer, Zod schema validation
- **Email & Files:** Nodemailer (optional SMTP relay with safe local logging fallback), Multer CSV upload guard, formula-safe CSV exports
- **Testing:** Node.js built-in test runner (`node --test`) + Supertest

## Quick Start (Local MongoDB or MongoDB Atlas)

```bash
cd backend
cp .env.example .env
# Edit .env with your MONGODB_URI and strong JWT secrets
npm install
npm run seed
npm run dev
```

The API listens on `http://localhost:5000/api/v1` (health check: `GET http://localhost:5000/api/v1/health`).

## Default Seeded Credentials (`npm run seed`)

| Role | Email | Password |
| --- | --- | --- |
| **Admin** | `admin@Sosapientcrm.internal` | `Admin@123` |
| **Manager** | `manager@Sosapientcrm.internal` | `Manager@123` |
| **Sales Executive** | `alex.chen@Sosapientcrm.internal` | `Sales@123` |
| **Sales Executive** | `priya.patel@Sosapientcrm.internal` | `Sales@123` |
| **HR** | `hr@Sosapientcrm.internal` | `Hr@123456` |

## Folder Structure

```text
backend/
├── server.js                  # Entry point, MongoDB boot, graceful shutdown
├── package.json               # Independent backend dependencies & scripts
├── .env.example               # Environment variable template
├── scripts/
│   └── seed.js                # Idempotent MongoDB seeder (4 roles + CRM data)
├── tests/
│   └── api.test.js            # Automated Vitest + Supertest API & security tests
└── src/
    ├── app.js                 # Express app, Helmet, CORS, rate limiting, NoSQL sanitizer
    ├── config/                # env.js, db.js, mailer.js, upload.js
    ├── constants/             # rbac.js (37 permissions), scoring.js (enums & defaults)
    ├── models/                # 20 Mongoose schemas + indexes
    ├── middleware/            # auth/RBAC, Zod validation, rate limits, sanitization, errors
    ├── services/              # audit/notifications, lead scoring engine, dashboards/TV BI
    ├── validators/            # Zod input schemas per module
    ├── controllers/           # Business logic controllers
    ├── routes/                # Versioned /api/v1 route definitions
    └── utils/                 # AppError, apiResponse, asyncHandler, jwt, csv, sanitize
```

## Running Automated Tests

```bash
cd backend
npm test
```

## Documentation References
- Complete Frontend Audit: [`../frontend-analysis.md`](../frontend-analysis.md)
- Full Endpoint Mapping: [`../backend-api-mapping.md`](../backend-api-mapping.md)
- MongoDB Collection Schemas & Indexes: [`../database-schema.md`](../database-schema.md)
