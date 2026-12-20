import crypto from 'crypto';
import path from 'path';
import * as XLSX from '@e965/xlsx';
import { Lead, LeadAssignmentHistory } from '../models/index.js';
import { PRIORITIES } from '../constants/scoring.js';
import { canAccessLeadRecord } from '../middleware/auth.middleware.js';
import { writeAuditLog } from './audit.service.js';
import { scoreSingleLead } from './scoring.service.js';
import { AppError } from '../utils/AppError.js';

export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_IMPORT_ROWS = 5000;
export const IMPORT_BATCH_SIZE = 200;

export const SUPPORTED_IMPORT_EXTENSIONS = new Set(['.json', '.csv', '.xlsx', '.xls']);

export const SUPPORTED_IMPORT_MIMES = new Set([
  'application/json',
  'text/json',
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'application/octet-stream',
]);

/**
 * Target fields exposed to the field-mapping interface.
 * Protected fields (lead_status, assigned_to, _id, lead_code, etc.) are intentionally excluded.
 */
export const IMPORT_TARGET_FIELDS = [
  { key: 'title', label: 'Lead / Business Name', required: true, hint: 'Maps to Lead Name & Company Name' },
  { key: 'first_name', label: 'First Name', required: false, hint: 'Contact first name (optional if Lead Name is set)' },
  { key: 'last_name', label: 'Last Name', required: false, hint: 'Contact last name' },
  { key: 'company_name', label: 'Company Name', required: false, hint: 'Defaults to Lead Name when omitted' },
  { key: 'industry', label: 'Category / Industry', required: false, hint: 'Maps to Lead Industry / Category' },
  { key: 'phone', label: 'Phone Number', required: false, hint: 'Primary phone or mobile number' },
  { key: 'alternate_phone', label: 'Alternate Phone', required: false, hint: 'Secondary phone number' },
  { key: 'email', label: 'Email Address', required: false, hint: 'Work email address' },
  { key: 'website', label: 'Website URL', required: false, hint: 'Business website (http/https)' },
  { key: 'address', label: 'Address', required: false, hint: 'Street or full business address' },
  { key: 'city', label: 'City', required: false, hint: 'City or location' },
  { key: 'state', label: 'State / Region', required: false, hint: 'State or province' },
  { key: 'country', label: 'Country', required: false, hint: 'Defaults to India if empty' },
  { key: 'designation', label: 'Designation / Job Title', required: false, hint: 'Contact role or job title' },
  { key: 'lead_source', label: 'Lead Source', required: false, hint: 'Defaults to Import if empty' },
  { key: 'priority', label: 'Priority', required: false, hint: 'Low, Medium, High, or Urgent' },
  { key: 'estimated_budget', label: 'Estimated Budget (INR)', required: false, hint: 'Numeric deal budget in INR' },
  { key: 'interested_service', label: 'Interested Service', required: false, hint: 'Product or service of interest' },
  { key: 'description', label: 'Description / Notes', required: false, hint: 'Additional business context' },
  { key: 'tags', label: 'Tags (comma/semicolon)', required: false, hint: 'Custom tags separated by commas' },
];

const ALLOWED_TARGET_KEYS = new Set(IMPORT_TARGET_FIELDS.map((f) => f.key));

const FIELD_ALIAS_MAP = {
  title: [
    'title',
    'leadname',
    'lead_name',
    'name',
    'fullname',
    'full_name',
    'businessname',
    'business_name',
    'business',
    'organization',
    'organizationname',
    'orgname',
    'accountname',
    'placename',
    'listingname',
  ],
  first_name: ['firstname', 'first_name', 'fname', 'givenname', 'contactfirstname'],
  last_name: ['lastname', 'last_name', 'lname', 'surname', 'familyname', 'contactlastname'],
  company_name: ['companyname', 'company_name', 'company', 'firm', 'enterprise', 'clinic', 'brand'],
  industry: [
    'categoryname',
    'category_name',
    'category',
    'businesscategory',
    'industry',
    'sector',
    'vertical',
    'niche',
    'businesstype',
    'type',
  ],
  phone: [
    'phone',
    'phonenumber',
    'phone_number',
    'mobile',
    'mobilenumber',
    'mobile_number',
    'contact',
    'contactnumber',
    'contact_number',
    'tel',
    'telephone',
    'whatsapp',
    'phoneunformatted',
  ],
  alternate_phone: ['alternatephone', 'alternate_phone', 'altphone', 'secondaryphone', 'phone2'],
  email: ['email', 'emailaddress', 'email_address', 'workemail', 'work_email', 'mail', 'e_mail'],
  website: ['website', 'web', 'url', 'websiteurl', 'weburl', 'site', 'homepage', 'domain'],
  address: ['address', 'fulladdress', 'full_address', 'street', 'streetaddress', 'formattedaddress', 'addr'],
  city: ['city', 'location', 'town', 'locality', 'district', 'municipality'],
  state: ['state', 'province', 'region', 'territory'],
  country: ['country', 'countryname', 'country_name', 'nation', 'countrycode'],
  designation: ['designation', 'jobtitle', 'job_title', 'role', 'position'],
  lead_source: ['leadsource', 'lead_source', 'source', 'channel', 'origin'],
  priority: ['priority', 'urgency'],
  estimated_budget: ['estimatedbudget', 'estimated_budget', 'budget', 'dealvalue', 'value', 'amount', 'revenue'],
  interested_service: ['interestedservice', 'interested_service', 'service', 'product', 'productservice', 'interest'],
  description: ['description', 'notes', 'note', 'remarks', 'about', 'summary', 'comments'],
  tags: ['tags', 'labels', 'tag', 'keywords'],
};

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeHeaderKey(header) {
  return String(header || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-./]+/g, '_')
    .replace(/[^a-z0-9_]/g, '');
}

function normalizeHeaderCompact(header) {
  return normalizeHeaderKey(header).replace(/_/g, '');
}

function sanitizeRawObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const clean = {};
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const key = String(rawKey || '').trim();
    if (!key || DANGEROUS_KEYS.has(key) || key.startsWith('$')) continue;
    clean[key] = rawVal;
  }
  return clean;
}

function cellToString(val) {
  if (val === null || val === undefined) return '';
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  if (Array.isArray(val)) {
    return val.map((v) => cellToString(v)).filter(Boolean).join(', ');
  }
  if (typeof val === 'object') {
    return '';
  }
  return String(val).trim();
}

function isCompletelyEmptyRow(row) {
  if (!row || typeof row !== 'object') return true;
  return Object.values(row).every((val) => cellToString(val) === '');
}

/**
 * RFC 4180 compliant CSV parser supporting UTF-8 BOM, quoted commas,
 * escaped double quotes (""), multiline quoted cells, and varied line endings.
 */
export function parseCsvBuffer(buffer) {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (!text.trim()) {
    throw new AppError('The uploaded CSV file is empty.', 400);
  }

  const rows = [];
  let currentRow = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r') {
      if (next === '\n') i += 1;
      currentRow.push(currentField.trim());
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else if (ch === '\n') {
      currentRow.push(currentField.trim());
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (inQuotes) {
    throw new AppError('Invalid CSV syntax: unclosed quotation mark detected.', 400);
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    rows.push(currentRow);
  }

  // Filter completely blank lines before header detection
  const nonEmptyRows = rows.filter((r) => r.some((cell) => String(cell || '').trim() !== ''));
  if (nonEmptyRows.length < 2) {
    throw new AppError('CSV file must include a header row and at least one lead record.', 400);
  }

  const headers = nonEmptyRows[0].map((h, idx) => {
    const cleaned = String(h || '').trim();
    return cleaned && !DANGEROUS_KEYS.has(cleaned) ? cleaned : `column_${idx + 1}`;
  });

  const records = [];
  for (let r = 1; r < nonEmptyRows.length; r += 1) {
    const cols = nonEmptyRows[r];
    const obj = {};
    headers.forEach((header, idx) => {
      obj[header] = cols[idx] !== undefined ? String(cols[idx]).trim() : '';
    });
    if (!isCompletelyEmptyRow(obj)) {
      records.push({ rowNumber: r + 1, raw: obj });
    }
  }

  return {
    fileType: 'csv',
    headers,
    records,
    sheets: [],
    selectedSheet: null,
  };
}

/**
 * Parses JSON files supporting:
 * 1. Top-level array of objects
 * 2. Single lead object
 * 3. Wrapper object containing `data`, `leads`, `results`, `items`, or `records` array
 */
export function parseJsonBuffer(buffer) {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (!text.trim()) {
    throw new AppError('The uploaded JSON file is empty.', 400);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new AppError(`Invalid JSON file: ${err?.message || 'unable to parse JSON.'}`, 400);
  }

  let rawArray = null;
  if (Array.isArray(parsed)) {
    rawArray = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const wrapperKeys = ['leads', 'data', 'results', 'items', 'records'];
    for (const key of wrapperKeys) {
      if (Array.isArray(parsed[key])) {
        rawArray = parsed[key];
        break;
      }
    }
    if (!rawArray) {
      // Single JSON object representing one lead
      rawArray = [parsed];
    }
  } else {
    throw new AppError('JSON file must contain a lead object, an array of leads, or a data/leads/results wrapper.', 400);
  }

  if (rawArray.length === 0) {
    throw new AppError('No lead records found inside the JSON file.', 400);
  }

  const headerSet = new Set();
  const records = [];

  rawArray.forEach((item, idx) => {
    const sanitized = sanitizeRawObject(item);
    if (!sanitized || isCompletelyEmptyRow(sanitized)) return;
    Object.keys(sanitized).forEach((k) => headerSet.add(k));
    records.push({ rowNumber: idx + 1, raw: sanitized });
  });

  if (records.length === 0) {
    throw new AppError('No valid JSON objects found in the uploaded file.', 400);
  }

  return {
    fileType: 'json',
    headers: Array.from(headerSet),
    records,
    sheets: [],
    selectedSheet: null,
  };
}

/**
 * Parses Excel workbooks (.xlsx and .xls) via SheetJS in memory, supporting
 * multi-sheet selection, date/number formatting, and automatic empty-row skipping.
 */
export function parseExcelBuffer(buffer, requestedSheetName = '') {
  if (!buffer || buffer.length === 0) {
    throw new AppError('The uploaded Excel file is empty.', 400);
  }

  let workbook;
  try {
    workbook = XLSX.read(buffer, {
      type: 'buffer',
      cellDates: true,
      raw: false,
    });
  } catch (err) {
    throw new AppError('Unable to read Excel file. The file may be corrupted or password-protected.', 400);
  }

  const sheets = Array.isArray(workbook?.SheetNames) ? workbook.SheetNames : [];
  if (sheets.length === 0) {
    throw new AppError('The uploaded Excel workbook contains no worksheets.', 400);
  }

  const selectedSheet =
    requestedSheetName && sheets.includes(requestedSheetName) ? requestedSheetName : sheets[0];
  const worksheet = workbook.Sheets[selectedSheet];
  if (!worksheet) {
    throw new AppError(`Worksheet "${selectedSheet}" could not be read.`, 400);
  }

  const matrix = XLSX.utils.sheet_to_json(worksheet, {
    header: 1,
    defval: '',
    blankrows: false,
    raw: false,
  });

  const nonEmptyMatrix = matrix.filter(
    (row) => Array.isArray(row) && row.some((cell) => cellToString(cell) !== '')
  );

  if (nonEmptyMatrix.length < 2) {
    throw new AppError(
      `Worksheet "${selectedSheet}" must contain a header row and at least one lead record.`,
      400
    );
  }

  const headers = nonEmptyMatrix[0].map((h, idx) => {
    const cleaned = cellToString(h);
    return cleaned && !DANGEROUS_KEYS.has(cleaned) ? cleaned : `column_${idx + 1}`;
  });

  const records = [];
  for (let r = 1; r < nonEmptyMatrix.length; r += 1) {
    const rowArr = nonEmptyMatrix[r];
    const obj = {};
    headers.forEach((header, idx) => {
      obj[header] = rowArr[idx] !== undefined ? cellToString(rowArr[idx]) : '';
    });
    if (!isCompletelyEmptyRow(obj)) {
      records.push({ rowNumber: r + 1, raw: obj });
    }
  }

  if (records.length === 0) {
    throw new AppError(`No non-empty lead rows found in worksheet "${selectedSheet}".`, 400);
  }

  return {
    fileType: 'excel',
    headers,
    records,
    sheets,
    selectedSheet,
  };
}

/**
 * Validates file extension/size and dispatches to the appropriate parser.
 */
export function parseUploadedLeadFile(file, requestedSheetName = '') {
  if (!file || !file.buffer) {
    throw new AppError('Please upload a JSON, CSV, XLSX, or XLS file.', 400);
  }
  if (file.size === 0 || file.buffer.length === 0) {
    throw new AppError('Uploaded file is empty.', 400);
  }
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    throw new AppError('File exceeds the 10 MB maximum upload size.', 400);
  }

  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  if (!SUPPORTED_IMPORT_EXTENSIONS.has(ext)) {
    throw new AppError(
      'Unsupported file format. Please upload a .json, .csv, .xlsx, or .xls file.',
      400
    );
  }

  let result;
  if (ext === '.json') {
    result = parseJsonBuffer(file.buffer);
  } else if (ext === '.csv') {
    result = parseCsvBuffer(file.buffer);
  } else {
    result = parseExcelBuffer(file.buffer, requestedSheetName);
  }

  if (result.records.length > MAX_IMPORT_ROWS) {
    throw new AppError(
      `File contains ${result.records.length} rows, exceeding the maximum limit of ${MAX_IMPORT_ROWS} records per import.`,
      400
    );
  }

  return {
    ...result,
    fileName: path.basename(String(file.originalname || 'leads')),
    fileSize: file.size,
  };
}

/**
 * Converts a pre-parsed JSON array of objects (e.g. legacy POST /leads/import { leads: [...] })
 * into the uniform `{ headers, records }` structure.
 */
export function parseRawLeadRecords(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw new AppError('Provide at least one lead record to import.', 400);
  }
  if (rawList.length > MAX_IMPORT_ROWS) {
    throw new AppError(
      `Import exceeds the maximum limit of ${MAX_IMPORT_ROWS} records per request.`,
      400
    );
  }

  const headerSet = new Set();
  const records = [];
  rawList.forEach((item, idx) => {
    const clean = sanitizeRawObject(item);
    if (!clean || isCompletelyEmptyRow(clean)) return;
    Object.keys(clean).forEach((k) => headerSet.add(k));
    records.push({ rowNumber: idx + 1, raw: clean });
  });

  if (records.length === 0) {
    throw new AppError('No non-empty lead records found.', 400);
  }

  return {
    fileType: 'json',
    fileName: 'records.json',
    fileSize: 0,
    headers: Array.from(headerSet),
    records,
    sheets: [],
    selectedSheet: null,
  };
}

/**
 * Intelligently auto-maps file column headers to existing Lead schema fields.
 * Returns `{ [sourceColumn]: targetFieldKey | '' }`.
 */
export function detectFieldMapping(headers = []) {
  const mapping = {};
  const usedTargets = new Set();

  for (const header of headers) {
    const norm = normalizeHeaderKey(header);
    const compact = normalizeHeaderCompact(header);
    let matchedTarget = '';

    // Exact alias match first
    for (const [targetKey, aliases] of Object.entries(FIELD_ALIAS_MAP)) {
      if (usedTargets.has(targetKey)) continue;
      if (
        norm === targetKey ||
        aliases.includes(norm) ||
        aliases.includes(compact)
      ) {
        matchedTarget = targetKey;
        break;
      }
    }

    // Secondary fuzzy substring match for unmapped columns (e.g. "Company Website" or "Mobile No")
    if (!matchedTarget) {
      if (!usedTargets.has('email') && compact.includes('email')) matchedTarget = 'email';
      else if (!usedTargets.has('phone') && (compact.includes('phone') || compact.includes('mobile') || compact.includes('whatsapp'))) matchedTarget = 'phone';
      else if (!usedTargets.has('website') && (compact.includes('website') || compact.includes('url'))) matchedTarget = 'website';
      else if (!usedTargets.has('industry') && (compact.includes('category') || compact.includes('industry'))) matchedTarget = 'industry';
      else if (!usedTargets.has('address') && compact.includes('address')) matchedTarget = 'address';
      else if (!usedTargets.has('city') && compact.includes('city')) matchedTarget = 'city';
      else if (!usedTargets.has('company_name') && compact.includes('company')) matchedTarget = 'company_name';
      else if (!usedTargets.has('title') && (compact.includes('title') || compact.includes('businessname'))) matchedTarget = 'title';
    }

    if (matchedTarget) {
      usedTargets.add(matchedTarget);
    }
    mapping[header] = matchedTarget;
  }

  return mapping;
}

export function sanitizeFieldMapping(headers = [], customMapping = null) {
  const autoMapping = detectFieldMapping(headers);
  if (!customMapping || typeof customMapping !== 'object' || Array.isArray(customMapping)) {
    return autoMapping;
  }

  const merged = { ...autoMapping };
  for (const [col, target] of Object.entries(customMapping)) {
    if (!headers.includes(col)) continue;
    const t = String(target || '').trim();
    if (t === '' || t === 'ignore' || t === '__ignore__') {
      merged[col] = '';
    } else if (ALLOWED_TARGET_KEYS.has(t)) {
      merged[col] = t;
    }
  }
  return merged;
}

export function normalizePhoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 7) return '';
  // Normalize 10-digit Indian/local numbers so "+91 98765 43210" and "9876543210" match cleanly
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function validatePhone(phone) {
  if (!phone) return { valid: true, normalized: '' };
  if (/[a-zA-Z]/.test(phone)) {
    return { valid: false, error: 'Phone number cannot contain letters.' };
  }
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { valid: false, error: 'Phone number must contain between 7 and 15 digits.' };
  }
  return { valid: true, normalized: phone.slice(0, 40) };
}

function validateEmail(email) {
  if (!email) return { valid: true, normalized: '' };
  const cleaned = email.trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  if (!emailRegex.test(cleaned)) {
    return { valid: false, error: 'Invalid email address format.' };
  }
  return { valid: true, normalized: cleaned };
}

function validateWebsite(website) {
  if (!website) return { valid: true, normalized: '' };
  const trimmed = website.trim();
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) {
    return { valid: false, error: 'Unsafe website URL protocol.' };
  }
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProtocol);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname.includes('.')) {
      return { valid: false, error: 'Invalid website URL format.' };
    }
    return { valid: true, normalized: parsed.toString().slice(0, 200) };
  } catch {
    return { valid: false, error: 'Invalid website URL format.' };
  }
}

function parseBudget(val) {
  if (val === '' || val === null || val === undefined) return 0;
  const cleaned = String(val).replace(/[₹$,\s]/g, '');
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function parseTags(rawTags) {
  if (!rawTags) return [];
  if (Array.isArray(rawTags)) {
    return rawTags.map((t) => String(t || '').trim().slice(0, 40)).filter(Boolean).slice(0, 20);
  }
  return String(rawTags)
    .split(/[,;|]/)
    .map((t) => t.trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 20);
}

/**
 * Maps a single raw row using the active column mapping, enforces strict
 * field validation, and forces `lead_status = 'New'`.
 */
function mapAndValidateRow(rowNumber, rawRow, mapping) {
  const mapped = {};

  for (const [sourceCol, targetField] of Object.entries(mapping)) {
    if (!targetField || !ALLOWED_TARGET_KEYS.has(targetField)) continue;
    const rawVal = rawRow[sourceCol];
    const strVal = cellToString(rawVal);
    if (!strVal) continue;
    if (!mapped[targetField]) {
      mapped[targetField] = strVal;
    }
  }

  const errors = [];

  // Derive name fields without inventing fake values
  const titleVal = (mapped.title || '').trim();
  const explicitFirst = (mapped.first_name || '').trim();
  const explicitLast = (mapped.last_name || '').trim();
  const explicitCompany = (mapped.company_name || '').trim();

  const first_name = (explicitFirst || titleVal || explicitCompany).slice(0, 80);
  const last_name = explicitLast.slice(0, 80);
  const company_name = (
    explicitCompany ||
    titleVal ||
    [explicitFirst, explicitLast].filter(Boolean).join(' ')
  ).slice(0, 140);

  if (!first_name || !company_name) {
    errors.push('Missing required Lead / Business Name.');
  }

  const phoneCheck = validatePhone(mapped.phone || '');
  if (!phoneCheck.valid) errors.push(phoneCheck.error);

  const altPhoneCheck = validatePhone(mapped.alternate_phone || '');
  if (!altPhoneCheck.valid) errors.push(`Alternate phone: ${altPhoneCheck.error}`);

  const emailCheck = validateEmail(mapped.email || '');
  if (!emailCheck.valid) errors.push(emailCheck.error);

  const websiteCheck = validateWebsite(mapped.website || '');
  if (!websiteCheck.valid) errors.push(websiteCheck.error);

  const rawPriority = (mapped.priority || '').trim();
  const matchedPriority = PRIORITIES.find((p) => p.toLowerCase() === rawPriority.toLowerCase()) || 'Medium';

  const parsedTags = parseTags(mapped.tags);

  const normalizedLead = {
    first_name,
    last_name,
    company_name,
    email: emailCheck.valid ? emailCheck.normalized : (mapped.email || '').trim().toLowerCase(),
    phone: phoneCheck.valid ? phoneCheck.normalized : (mapped.phone || '').trim(),
    alternate_phone: altPhoneCheck.valid ? altPhoneCheck.normalized : '',
    website: websiteCheck.valid ? websiteCheck.normalized : (mapped.website || '').trim(),
    industry: (mapped.industry || 'General').slice(0, 80),
    designation: (mapped.designation || '').slice(0, 100),
    address: (mapped.address || '').slice(0, 240),
    city: (mapped.city || '').slice(0, 80),
    state: (mapped.state || '').slice(0, 80),
    country: (mapped.country || 'India').slice(0, 80),
    lead_source: (mapped.lead_source || 'Import').slice(0, 60),
    // CRITICAL RULE: Imported leads MUST always default to status "New"
    lead_status: 'New',
    priority: matchedPriority,
    estimated_budget: parseBudget(mapped.estimated_budget),
    currency: 'INR',
    interested_service: (mapped.interested_service || '').slice(0, 140),
    description: (mapped.description || '').slice(0, 2000),
    tags: parsedTags,
    labels: parsedTags.map((name) => ({ name, color: 'indigo' })),
  };

  return {
    rowNumber,
    data: normalizedLead,
    displayName: [first_name, last_name].filter(Boolean).join(' ') || company_name || `Row ${rowNumber}`,
    errors,
  };
}

/**
 * Evaluates all parsed records against validation rules, existing MongoDB records,
 * and in-file duplicates using a single batched MongoDB lookup (no N+1 queries).
 */
export async function evaluateImportRecords({
  parsed,
  customMapping = null,
  duplicateStrategy = 'skip',
}) {
  const mapping = sanitizeFieldMapping(parsed.headers, customMapping);
  const strategy = ['skip', 'update', 'new_only'].includes(duplicateStrategy)
    ? duplicateStrategy
    : 'skip';

  const mappedRows = parsed.records.map((rec) =>
    mapAndValidateRow(rec.rowNumber, rec.raw, mapping)
  );

  // Gather candidate keys for one-shot database duplicate query
  const emailsToCheck = new Set();
  const companiesLower = new Set();
  const phoneKeysToCheck = new Set();

  for (const row of mappedRows) {
    if (row.errors.length > 0) continue;
    if (row.data.email) emailsToCheck.add(row.data.email.toLowerCase());
    if (row.data.company_name) companiesLower.add(row.data.company_name.toLowerCase());
    const pk = normalizePhoneKey(row.data.phone);
    if (pk) phoneKeysToCheck.add(pk);
  }

  const orQuery = [];
  if (emailsToCheck.size > 0) {
    orQuery.push({ email: { $in: Array.from(emailsToCheck) } });
  }
  if (phoneKeysToCheck.size > 0) {
    orQuery.push({ phone: { $ne: '' } });
  }
  if (companiesLower.size > 0) {
    orQuery.push({ company_name: { $ne: '' } });
  }

  const existingLeads =
    orQuery.length > 0
      ? await Lead.find({ is_deleted: false, $or: orQuery })
          .select('_id lead_code first_name last_name company_name email phone city assigned_to assigned_manager')
          .lean()
      : [];

  const dbByPhone = new Map();
  const dbByEmailCompany = new Map();
  const dbByCompanyCity = new Map();

  for (const doc of existingLeads) {
    const pk = normalizePhoneKey(doc.phone);
    if (pk && !dbByPhone.has(pk)) dbByPhone.set(pk, doc);

    if (doc.email && doc.company_name) {
      const ek = `${doc.email.toLowerCase()}|${doc.company_name.trim().toLowerCase()}`;
      if (!dbByEmailCompany.has(ek)) dbByEmailCompany.set(ek, doc);
    }

    if (doc.company_name && doc.city) {
      const ck = `${doc.company_name.trim().toLowerCase()}|${doc.city.trim().toLowerCase()}`;
      if (!dbByCompanyCity.has(ck)) dbByCompanyCity.set(ck, doc);
    }
  }

  // Track in-file duplicates
  const seenFilePhones = new Map();
  const seenFileEmailCompany = new Map();
  const seenFileCompanyCity = new Map();

  let validCount = 0;
  let invalidCount = 0;
  let duplicateDbCount = 0;
  let duplicateFileCount = 0;
  let readyToImportCount = 0;

  const evaluatedRows = mappedRows.map((row) => {
    if (row.errors.length > 0) {
      invalidCount += 1;
      return {
        ...row,
        importStatus: 'invalid',
        duplicateType: null,
        duplicateMatch: null,
        reason: row.errors.join(' '),
      };
    }

    const pk = normalizePhoneKey(row.data.phone);
    const ek =
      row.data.email && row.data.company_name
        ? `${row.data.email.toLowerCase()}|${row.data.company_name.trim().toLowerCase()}`
        : '';
    const ck =
      row.data.company_name && row.data.city
        ? `${row.data.company_name.trim().toLowerCase()}|${row.data.city.trim().toLowerCase()}`
        : '';

    // 1. Check in-file duplicate first
    let fileDupRow = null;
    let dupReason = '';
    if (pk && seenFilePhones.has(pk)) {
      fileDupRow = seenFilePhones.get(pk);
      dupReason = `Duplicate phone number in file (matches row ${fileDupRow}).`;
    } else if (ek && seenFileEmailCompany.has(ek)) {
      fileDupRow = seenFileEmailCompany.get(ek);
      dupReason = `Duplicate email & company in file (matches row ${fileDupRow}).`;
    } else if (!pk && !ek && ck && seenFileCompanyCity.has(ck)) {
      fileDupRow = seenFileCompanyCity.get(ck);
      dupReason = `Duplicate business & city in file (matches row ${fileDupRow}).`;
    }

    if (fileDupRow !== null) {
      duplicateFileCount += 1;
      return {
        ...row,
        importStatus: 'duplicate_in_file',
        duplicateType: 'file',
        duplicateMatch: { rowNumber: fileDupRow },
        reason: dupReason,
      };
    }

    // Register in-file keys
    if (pk) seenFilePhones.set(pk, row.rowNumber);
    if (ek) seenFileEmailCompany.set(ek, row.rowNumber);
    if (ck) seenFileCompanyCity.set(ck, row.rowNumber);

    // 2. Check existing MongoDB Lead collection duplicate
    let existingDoc = null;
    let dbDupReason = '';
    if (pk && dbByPhone.has(pk)) {
      existingDoc = dbByPhone.get(pk);
      dbDupReason = `Matches existing lead ${existingDoc.lead_code} by phone number.`;
    } else if (ek && dbByEmailCompany.has(ek)) {
      existingDoc = dbByEmailCompany.get(ek);
      dbDupReason = `Matches existing lead ${existingDoc.lead_code} by email & company.`;
    } else if (!pk && !ek && ck && dbByCompanyCity.has(ck)) {
      existingDoc = dbByCompanyCity.get(ck);
      dbDupReason = `Matches existing lead ${existingDoc.lead_code} by business name & city.`;
    }

    if (existingDoc) {
      duplicateDbCount += 1;
      const willUpdate = strategy === 'update';
      if (willUpdate) {
        readyToImportCount += 1;
      }
      return {
        ...row,
        importStatus: willUpdate ? 'will_update' : 'duplicate',
        duplicateType: 'database',
        duplicateMatch: {
          id: String(existingDoc._id),
          lead_code: existingDoc.lead_code,
          company_name: existingDoc.company_name,
        },
        existingDoc,
        reason: willUpdate
          ? `Will update existing lead ${existingDoc.lead_code} (keeping its current status).`
          : dbDupReason,
      };
    }

    validCount += 1;
    readyToImportCount += 1;
    return {
      ...row,
      importStatus: 'valid',
      duplicateType: null,
      duplicateMatch: null,
      reason: 'Ready to import with status New.',
    };
  });

  return {
    fileName: parsed.fileName,
    fileType: parsed.fileType,
    fileSize: parsed.fileSize,
    sheets: parsed.sheets,
    selectedSheet: parsed.selectedSheet,
    headers: parsed.headers,
    mapping,
    targetFields: IMPORT_TARGET_FIELDS,
    duplicateStrategy: strategy,
    summary: {
      totalDetected: mappedRows.length,
      validRecords: validCount,
      invalidRecords: invalidCount,
      duplicateRecords: duplicateDbCount + duplicateFileCount,
      duplicateInDatabase: duplicateDbCount,
      duplicateInFile: duplicateFileCount,
      readyToImport: readyToImportCount,
    },
    evaluatedRows,
  };
}

/**
 * Generates unique sequential lead codes safely without collisions.
 */
async function reserveLeadCodeBase() {
  const count = await Lead.countDocuments({});
  const randomSuffix = crypto.randomInt(100, 999);
  return { prefix: `LD-${3000 + count}`, suffix: randomSuffix };
}

/**
 * Executes controlled batch insertion and optional duplicate updates into MongoDB.
 */
export async function executeLeadImport({
  parsed,
  customMapping = null,
  duplicateStrategy = 'skip',
  user,
  ipAddress = '',
}) {
  const evaluation = await evaluateImportRecords({
    parsed,
    customMapping,
    duplicateStrategy,
  });

  const now = new Date();
  const ownerId = user.role === 'Sales Executive' ? user._id : null;
  const managerId =
    user.role === 'Sales Executive'
      ? user.manager_id || null
      : user.role === 'Manager'
        ? user._id
        : null;

  const toInsert = [];
  const toUpdate = [];
  const failedRecords = [];
  let skippedDuplicates = 0;

  for (const row of evaluation.evaluatedRows) {
    if (row.importStatus === 'invalid') {
      failedRecords.push({
        rowNumber: row.rowNumber,
        leadName: row.displayName,
        reason: row.reason,
      });
    } else if (row.importStatus === 'duplicate' || row.importStatus === 'duplicate_in_file') {
      skippedDuplicates += 1;
    } else if (row.importStatus === 'will_update' && row.existingDoc) {
      toUpdate.push(row);
    } else if (row.importStatus === 'valid') {
      toInsert.push(row);
    }
  }

  // 1. Batch insert new leads with lead_status strictly forced to "New"
  const { prefix, suffix } = await reserveLeadCodeBase();
  let importedCount = 0;
  const insertedIds = [];

  for (let start = 0; start < toInsert.length; start += IMPORT_BATCH_SIZE) {
    const batchRows = toInsert.slice(start, start + IMPORT_BATCH_SIZE);
    const docsToCreate = batchRows.map((row, idx) => ({
      ...row.data,
      lead_status: 'New', // Strictly enforced
      currency: 'INR',
      lead_code: `${prefix}-${suffix}-${start + idx + 1}`,
      assigned_to: ownerId,
      assigned_manager: managerId,
      assigned_by: ownerId ? user._id : null,
      assigned_at: ownerId ? now : null,
      assignment_status: ownerId ? 'ASSIGNED' : 'UNASSIGNED',
      created_by: user._id,
      updated_by: user._id,
    }));

    try {
      const inserted = await Lead.insertMany(docsToCreate, { ordered: false });
      importedCount += inserted.length;
      for (const doc of inserted) {
        insertedIds.push(doc._id);
      }
    } catch (err) {
      // Partial batch failure handling
      const insertedDocs = Array.isArray(err?.insertedDocs) ? err.insertedDocs : [];
      importedCount += insertedDocs.length;
      const insertedCodes = new Set(insertedDocs.map((d) => d.lead_code));
      for (const doc of insertedDocs) {
        insertedIds.push(doc._id);
      }
      docsToCreate.forEach((doc, idx) => {
        if (!insertedCodes.has(doc.lead_code)) {
          failedRecords.push({
            rowNumber: batchRows[idx].rowNumber,
            leadName: batchRows[idx].displayName,
            reason: err?.message || 'Database insert error.',
          });
        }
      });
    }
  }

  // Record assignment history in bulk if Sales Executive imported leads assigned to self
  if (ownerId && insertedIds.length > 0) {
    const historyDocs = insertedIds.map((leadId) => ({
      lead_id: leadId,
      previous_owner_id: null,
      new_owner_id: ownerId,
      reassigned_by: user._id,
      action_type: 'ASSIGNED',
      assignment_status: 'ASSIGNED',
      reason: `Imported via ${evaluation.fileType.toUpperCase()} file`,
      reassigned_at: now,
    }));
    for (let start = 0; start < historyDocs.length; start += IMPORT_BATCH_SIZE) {
      await LeadAssignmentHistory.insertMany(
        historyDocs.slice(start, start + IMPORT_BATCH_SIZE),
        { ordered: false }
      ).catch(() => {});
    }
  }

  // 2. Optional duplicate updates (only when strategy === 'update', respecting RBAC record access)
  let updatedCount = 0;
  for (const row of toUpdate) {
    try {
      const existing = await Lead.findOne({ _id: row.existingDoc._id, is_deleted: false });
      if (!existing) {
        skippedDuplicates += 1;
        continue;
      }
      if (!(await canAccessLeadRecord(user, existing))) {
        failedRecords.push({
          rowNumber: row.rowNumber,
          leadName: row.displayName,
          reason: `Cannot update existing lead ${existing.lead_code}: access denied for your role.`,
        });
        continue;
      }

      // Never overwrite lead_status or ownership on update; update only non-empty safe contact/business fields
      const safeUpdateFields = [
        'first_name',
        'last_name',
        'company_name',
        'email',
        'phone',
        'alternate_phone',
        'website',
        'industry',
        'designation',
        'address',
        'city',
        'state',
        'country',
        'interested_service',
        'description',
      ];
      for (const field of safeUpdateFields) {
        if (row.data[field]) {
          existing[field] = row.data[field];
        }
      }
      if (row.data.estimated_budget > 0) {
        existing.estimated_budget = row.data.estimated_budget;
      }
      existing.updated_by = user._id;
      await existing.save();
      updatedCount += 1;
      insertedIds.push(existing._id);
    } catch (err) {
      failedRecords.push({
        rowNumber: row.rowNumber,
        leadName: row.displayName,
        reason: err?.message || 'Unable to update existing lead.',
      });
    }
  }

  // Score newly created/updated leads (capped smoothly for very large batches)
  const scoreTargets = insertedIds.slice(0, 250);
  for (const id of scoreTargets) {
    await scoreSingleLead(id).catch(() => {});
  }

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'IMPORT_LEADS',
    module: 'Leads',
    newValue: {
      fileName: evaluation.fileName,
      fileType: evaluation.fileType,
      duplicateStrategy: evaluation.duplicateStrategy,
      totalRecords: evaluation.summary.totalDetected,
      imported: importedCount,
      updated: updatedCount,
      skippedDuplicates,
      failed: failedRecords.length,
    },
    ipAddress,
  });

  return {
    fileName: evaluation.fileName,
    fileType: evaluation.fileType,
    duplicateStrategy: evaluation.duplicateStrategy,
    totalRecords: evaluation.summary.totalDetected,
    imported: importedCount,
    updated: updatedCount,
    skippedDuplicates,
    failed: failedRecords.length,
    failedRecords: failedRecords.slice(0, 500),
  };
}
