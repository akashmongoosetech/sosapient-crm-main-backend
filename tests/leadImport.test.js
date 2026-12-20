import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import bcrypt from 'bcryptjs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import * as XLSX from '@e965/xlsx';
import { createApp } from '../src/app.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import { Lead, RolePermission, User } from '../src/models/index.js';
import { signAccessToken } from '../src/utils/jwt.js';

let mongod;
let app;
let adminUser;
let execUser;
let otherExecUser;
let adminToken;
let execToken;

describe('Advanced Multi-Format Lead Import (JSON, CSV, XLSX, XLS)', () => {
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.create({ role, permissions });
    }

    const password_hash = await bcrypt.hash('TestPass@123', 10);
    adminUser = await User.create({
      first_name: 'Admin',
      last_name: 'Owner',
      email: 'import-admin@sosapient.in',
      password_hash,
      role: 'Admin',
      status: 'active',
    });
    execUser = await User.create({
      first_name: 'Aarav',
      last_name: 'Exec',
      email: 'import-exec@sosapient.in',
      password_hash,
      role: 'Sales Executive',
      status: 'active',
    });
    otherExecUser = await User.create({
      first_name: 'Diya',
      last_name: 'Other',
      email: 'import-other@sosapient.in',
      password_hash,
      role: 'Sales Executive',
      status: 'active',
    });

    adminToken = signAccessToken(adminUser);
    execToken = signAccessToken(execUser);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
  });

  it('1. Imports a valid JSON array, maps title/categoryName/website/phone/address/city, and forces lead_status = New', async () => {
    const payload = [
      {
        title: 'Fitness First Health Club',
        categoryName: 'Gym',
        website: null,
        phone: '+91 62642 65151',
        address: 'Agar Rd, naka, Ujjain, Madhya Pradesh 456001, India',
        city: 'Ujjain',
        lead_status: 'Converted', // Must be ignored; forced to New
      },
      {
        title: 'ABC Fitness Center',
        categoryName: 'Fitness Center',
        website: 'https://example.com',
        phone: '+91 9876543210',
        address: 'Freeganj, Ujjain, Madhya Pradesh, India',
        city: 'Ujjain',
        status: 'Qualified', // Must be ignored; forced to New
      },
    ];
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');

    const previewRes = await request(app)
      .post('/api/v1/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', buf, { filename: 'gyms.json', contentType: 'application/json' });

    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.data.mapping.title, 'title');
    assert.equal(previewRes.body.data.mapping.categoryName, 'industry');
    assert.equal(previewRes.body.data.mapping.website, 'website');
    assert.equal(previewRes.body.data.mapping.phone, 'phone');
    assert.equal(previewRes.body.data.mapping.address, 'address');
    assert.equal(previewRes.body.data.mapping.city, 'city');
    assert.equal(previewRes.body.data.summary.totalDetected, 2);
    assert.equal(previewRes.body.data.summary.validRecords, 2);
    assert.equal(previewRes.body.data.summary.readyToImport, 2);

    const importRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', buf, { filename: 'gyms.json', contentType: 'application/json' });

    assert.equal(importRes.status, 201);
    assert.equal(importRes.body.data.imported, 2);
    assert.equal(importRes.body.data.failed, 0);

    const saved1 = await Lead.findOne({ company_name: 'Fitness First Health Club' }).lean();
    assert.ok(saved1);
    assert.equal(saved1.first_name, 'Fitness First Health Club');
    assert.equal(saved1.last_name, '');
    assert.equal(saved1.email, ''); // Never invented
    assert.equal(saved1.industry, 'Gym');
    assert.equal(saved1.phone, '+91 62642 65151');
    assert.equal(saved1.city, 'Ujjain');
    assert.equal(saved1.lead_status, 'New');

    const saved2 = await Lead.findOne({ company_name: 'ABC Fitness Center' }).lean();
    assert.ok(saved2);
    assert.equal(saved2.website, 'https://example.com/');
    assert.equal(saved2.lead_status, 'New');

    // Verify they appear immediately in GET /api/v1/leads?status=New
    const listRes = await request(app)
      .get('/api/v1/leads?status=New')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.data.items.some((l) => l.company_name === 'Fitness First Health Club'));
  });

  it('2. Supports single JSON object and wrapper formats (data, leads, results)', async () => {
    const singleObjBuf = Buffer.from(
      JSON.stringify({
        title: 'Zenith Yoga Studio',
        categoryName: 'Wellness',
        phone: '+91 91111 22222',
        city: 'Indore',
      }),
      'utf8'
    );
    const singleRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', singleObjBuf, { filename: 'single.json', contentType: 'application/json' });
    assert.equal(singleRes.status, 201);
    assert.equal(singleRes.body.data.imported, 1);

    const wrappedResultsBuf = Buffer.from(
      JSON.stringify({
        results: [
          {
            title: 'Apex Physiotherapy Clinic',
            categoryName: 'Healthcare',
            phone: '+91 92222 33333',
            city: 'Bhopal',
          },
        ],
      }),
      'utf8'
    );
    const resultsRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', wrappedResultsBuf, {
        filename: 'wrapped.json',
        contentType: 'application/json',
      });
    assert.equal(resultsRes.status, 201);
    assert.equal(resultsRes.body.data.imported, 1);

    const wrappedDataBuf = Buffer.from(
      JSON.stringify({
        data: [
          {
            title: 'Nimbus Cloud Labs',
            categoryName: 'IT Services',
            phone: '+91 93333 44444',
            city: 'Pune',
          },
        ],
      }),
      'utf8'
    );
    const dataRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', wrappedDataBuf, { filename: 'data.json', contentType: 'application/json' });
    assert.equal(dataRes.status, 201);
    assert.equal(dataRes.body.data.imported, 1);
  });

  it('3. Imports CSV files with quoted commas, empty cells, empty rows, and UTF-8 characters', async () => {
    const csv = [
      'city,title,categoryName,website,phone,address',
      'Ujjain,Surya Café & Bistro,Restaurant,,+91 94444 55555,"12, Tower Chowk, Freeganj, Ujjain"',
      ',,,,,',
      'Mumbai,Veridian Dental Studio,Clinic,veridiandental.in,+91 95555 66666,"Suite 402, Bandra West, Mumbai"',
    ].join('\r\n');

    const res = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(`\uFEFF${csv}`, 'utf8'), {
        filename: 'leads.csv',
        contentType: 'text/csv',
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.totalRecords, 2); // Empty row skipped
    assert.equal(res.body.data.imported, 2);

    const cafe = await Lead.findOne({ company_name: 'Surya Café & Bistro' }).lean();
    assert.ok(cafe);
    assert.equal(cafe.address, '12, Tower Chowk, Freeganj, Ujjain');
    assert.equal(cafe.lead_status, 'New');
  });

  it('4. Imports Excel .xlsx (including multi-sheet selection) and legacy .xls files', async () => {
    const wb = XLSX.utils.book_new();
    const sheet1 = XLSX.utils.json_to_sheet([
      {
        title: 'Excel Sheet One Corp',
        categoryName: 'Manufacturing',
        phone: '+91 96666 77777',
        website: 'https://sheetone.in',
        address: 'Industrial Area, Dewas',
        city: 'Dewas',
      },
    ]);
    const sheet2 = XLSX.utils.json_to_sheet([
      {
        title: 'Excel Sheet Two Logistics',
        categoryName: 'Logistics',
        phone: '+91 97777 88888',
        website: '',
        address: 'Ring Road, Indore',
        city: 'Indore',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, sheet1, 'PrimaryLeads');
    XLSX.utils.book_append_sheet(wb, sheet2, 'SecondaryLeads');

    const xlsxBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    // Preview detects both worksheets and selects SecondaryLeads when requested
    const previewSheet2 = await request(app)
      .post('/api/v1/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('sheetName', 'SecondaryLeads')
      .attach('file', xlsxBuffer, {
        filename: 'leads.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    assert.equal(previewSheet2.status, 200);
    assert.deepEqual(previewSheet2.body.data.sheets, ['PrimaryLeads', 'SecondaryLeads']);
    assert.equal(previewSheet2.body.data.selectedSheet, 'SecondaryLeads');
    assert.equal(previewSheet2.body.data.previewRows[0].leadName, 'Excel Sheet Two Logistics');

    // Import Sheet 2 from .xlsx
    const importXlsx = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('sheetName', 'SecondaryLeads')
      .attach('file', xlsxBuffer, {
        filename: 'leads.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    assert.equal(importXlsx.status, 201);
    assert.equal(importXlsx.body.data.imported, 1);

    // Test legacy .xls binary format (BIFF8)
    const xlsWb = XLSX.utils.book_new();
    const xlsSheet = XLSX.utils.json_to_sheet([
      {
        title: 'Legacy XLS Traders',
        categoryName: 'Retail',
        phone: '+91 98888 99999',
        city: 'Jaipur',
      },
    ]);
    XLSX.utils.book_append_sheet(xlsWb, xlsSheet, 'Sheet1');
    const xlsBuffer = XLSX.write(xlsWb, { type: 'buffer', bookType: 'biff8' });

    const importXls = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', xlsBuffer, {
        filename: 'legacy_leads.xls',
        contentType: 'application/vnd.ms-excel',
      });
    assert.equal(importXls.status, 201);
    assert.equal(importXls.body.data.imported, 1);

    const xlsSaved = await Lead.findOne({ company_name: 'Legacy XLS Traders' }).lean();
    assert.ok(xlsSaved);
    assert.equal(xlsSaved.lead_status, 'New');
  });

  it('5. Supports custom manual field mapping for non-standard headers, duplicate skip/update strategies, and invalid row reporting', async () => {
    // Update existing ABC Fitness Center status to Qualified to verify update strategy preserves status
    await Lead.updateOne(
      { company_name: 'ABC Fitness Center' },
      { $set: { lead_status: 'Qualified' } }
    );

    const nonStandard = [
      // Duplicate of ABC Fitness Center via normalized phone (without +91)
      {
        biz_col: 'ABC Fitness Center',
        cat_col: 'Premium Gym',
        tel_col: '9876543210',
        loc_col: 'Ujjain',
      },
      // Brand new valid row
      {
        biz_col: 'Custom Mapped Builders',
        cat_col: 'Real Estate',
        tel_col: '+91 90001 00002',
        loc_col: 'Nagpur',
      },
      // Duplicate of Custom Mapped Builders inside the same file
      {
        biz_col: 'Custom Mapped Builders Dup',
        cat_col: 'Real Estate',
        tel_col: '9000100002',
        loc_col: 'Nagpur',
      },
      // Invalid row: unsafe javascript: website URL & invalid phone
      {
        biz_col: 'Bad Website Corp',
        cat_col: 'Other',
        tel_col: 'abc-not-a-phone',
        web_col: 'javascript:alert(1)',
        loc_col: 'Delhi',
      },
    ];

    const customMapping = {
      biz_col: 'title',
      cat_col: 'industry',
      tel_col: 'phone',
      web_col: 'website',
      loc_col: 'city',
    };

    // Strategy: skip (default)
    const skipRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('mapping', JSON.stringify(customMapping))
      .field('duplicateStrategy', 'skip')
      .attach('file', Buffer.from(JSON.stringify(nonStandard), 'utf8'), {
        filename: 'custom.json',
        contentType: 'application/json',
      });

    assert.equal(skipRes.status, 201);
    assert.equal(skipRes.body.data.imported, 1);
    assert.equal(skipRes.body.data.skippedDuplicates, 2); // 1 DB dup + 1 in-file dup
    assert.equal(skipRes.body.data.failed, 1);
    assert.equal(skipRes.body.data.failedRecords[0].leadName, 'Bad Website Corp');

    // Strategy: update -> updates ABC Fitness Center industry without overwriting its Qualified status
    const updateRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('mapping', JSON.stringify(customMapping))
      .field('duplicateStrategy', 'update')
      .attach('file', Buffer.from(JSON.stringify([nonStandard[0]]), 'utf8'), {
        filename: 'update.json',
        contentType: 'application/json',
      });

    assert.equal(updateRes.status, 201);
    assert.equal(updateRes.body.data.updated, 1);
    const updatedAbc = await Lead.findOne({ company_name: 'ABC Fitness Center' }).lean();
    assert.equal(updatedAbc.industry, 'Premium Gym');
    assert.equal(updatedAbc.lead_status, 'Qualified'); // Status preserved!
  });

  it('6. Handles large dataset batch insertion, rejects unsupported/corrupted files, and enforces Sales Executive RBAC', async () => {
    // Reject unsupported file extension
    const badExt = await request(app)
      .post('/api/v1/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from('hello'), { filename: 'leads.pdf', contentType: 'application/pdf' });
    assert.equal(badExt.status, 400);

    // Reject invalid JSON
    const badJson = await request(app)
      .post('/api/v1/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from('{ invalid json'), {
        filename: 'broken.json',
        contentType: 'application/json',
      });
    assert.equal(badJson.status, 400);

    // Reject unauthenticated request
    const unauth = await request(app)
      .post('/api/v1/leads/import/preview')
      .attach('file', Buffer.from('[]'), { filename: 'a.json', contentType: 'application/json' });
    assert.equal(unauth.status, 401);

    // Batch import 350 leads (> IMPORT_BATCH_SIZE of 200)
    const largeBatch = Array.from({ length: 350 }, (_, i) => ({
      title: `Scale Enterprise ${i + 1}`,
      categoryName: 'SaaS',
      phone: `+91 70000 ${String(10000 + i).slice(-5)}`,
      city: 'Bengaluru',
    }));

    const batchRes = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(JSON.stringify(largeBatch), 'utf8'), {
        filename: 'large_350.json',
        contentType: 'application/json',
      });
    assert.equal(batchRes.status, 201);
    assert.equal(batchRes.body.data.imported, 350);
    assert.equal(batchRes.body.data.failed, 0);

    // Sales Executive imports lead -> automatically assigned to themselves with status New
    const execImport = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${execToken}`)
      .attach(
        'file',
        Buffer.from(
          JSON.stringify([
            {
              title: 'Exec Owned Prospect',
              categoryName: 'Consulting',
              phone: '+91 81234 56789',
              city: 'Indore',
            },
          ]),
          'utf8'
        ),
        { filename: 'exec.json', contentType: 'application/json' }
      );
    assert.equal(execImport.status, 201);
    assert.equal(execImport.body.data.imported, 1);

    const execLead = await Lead.findOne({ company_name: 'Exec Owned Prospect' }).lean();
    assert.equal(String(execLead.assigned_to), String(execUser._id));
    assert.equal(execLead.lead_status, 'New');

    // Sales Executive cannot overwrite another executive's lead via duplicateStrategy=update
    await Lead.create({
      lead_code: 'LD-OTHER-EXEC-1',
      first_name: 'Protected Lead',
      last_name: '',
      company_name: 'Protected Lead',
      phone: '+91 89999 11111',
      assigned_to: otherExecUser._id,
      assignment_status: 'ASSIGNED',
      lead_status: 'New',
    });

    const forbiddenUpdate = await request(app)
      .post('/api/v1/leads/import')
      .set('Authorization', `Bearer ${execToken}`)
      .field('duplicateStrategy', 'update')
      .attach(
        'file',
        Buffer.from(
          JSON.stringify([
            {
              title: 'Hijacked Lead Name',
              phone: '+91 89999 11111',
            },
          ]),
          'utf8'
        ),
        { filename: 'hijack.json', contentType: 'application/json' }
      );
    assert.equal(forbiddenUpdate.status, 201);
    assert.equal(forbiddenUpdate.body.data.updated, 0);
    assert.equal(forbiddenUpdate.body.data.failed, 1);
    assert.match(forbiddenUpdate.body.data.failedRecords[0].reason, /access denied/i);
  });
});
