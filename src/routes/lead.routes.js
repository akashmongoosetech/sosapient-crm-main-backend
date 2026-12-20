import path from 'path';
import { Router } from 'express';
import multer from 'multer';
import {
  addLeadNote,
  assignSingleLead,
  bulkAssignLeads,
  bulkDeleteLeads,
  convertLeadToDeal,
  createLead,
  createLeadLabel,
  deleteLead,
  deleteLeadLabel,
  exportEmployeeLeadsCsv,
  exportLeadsCsv,
  getAssignableExecutives,
  getEmployeeLeads,
  getLeadAssignmentDashboard,
  getLeadAssignmentHistory,
  getLeadAssignmentReports,
  getLeadAssignmentSummary,
  getLeadDetail,
  importLeads,
  listAssignedToMe,
  listLeadLabels,
  listLeads,
  predictLeadConversion,
  predictLeadsConversionBatch,
  previewLeadImport,
  rescoreLead,
  updateLead,
  updateLeadLabel,
  updateLeadTags,
} from '../controllers/lead.controller.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { aiRateLimiter } from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  MAX_IMPORT_FILE_BYTES,
  SUPPORTED_IMPORT_EXTENSIONS,
} from '../services/leadImport.service.js';
import { AppError } from '../utils/AppError.js';
import {
  leadAiBatchPredictSchema,
  leadBulkAssignSchema,
  leadBulkDeleteSchema,
  leadConvertSchema,
  leadCreateSchema,
  leadLabelCreateSchema,
  leadLabelUpdateSchema,
  leadNoteSchema,
  leadSingleAssignSchema,
  leadTagsUpdateSchema,
  leadUpdateSchema,
} from '../validators/lead.validator.js';

const uploadLeadFile = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_IMPORT_FILE_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    if (!SUPPORTED_IMPORT_EXTENSIONS.has(ext)) {
      return cb(
        new AppError(
          'Unsupported file format. Please upload a .json, .csv, .xlsx, or .xls file.',
          400
        )
      );
    }
    return cb(null, true);
  },
});

function handleLeadImportUpload(req, res, next) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('multipart/form-data')) {
    return next();
  }
  uploadLeadFile.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(new AppError('Uploaded file exceeds the 10 MB maximum size limit.', 400));
      }
      return next(new AppError(err.message || 'File upload failed.', 400));
    }
    return next(err);
  });
}

export const leadRouter = Router();
leadRouter.use(requireAuth);

// Lead listing & self-assigned view
leadRouter.get('/', requirePermission('leads:read'), listLeads);
leadRouter.get('/assigned-to-me', requirePermission('leads:read'), listAssignedToMe);
leadRouter.get('/export', requirePermission('leads:export'), exportLeadsCsv);

// Workspace color-coded label management
leadRouter.get('/labels', requirePermission('leads:read'), listLeadLabels);
leadRouter.post(
  '/labels',
  requirePermission('leads:update'),
  validateRequest(leadLabelCreateSchema),
  createLeadLabel
);
leadRouter.patch(
  '/labels/:labelId',
  requirePermission('leads:update'),
  validateRequest(leadLabelUpdateSchema),
  updateLeadLabel
);
leadRouter.delete('/labels/:labelId', requirePermission('leads:update'), deleteLeadLabel);

// Lead assignment management & analytics (Admin / Manager / HR with leads:assign)
leadRouter.get('/assignable-executives', requirePermission('leads:assign'), getAssignableExecutives);
leadRouter.get('/assignment-dashboard', requirePermission('leads:assign'), getLeadAssignmentDashboard);
leadRouter.get('/assignment-summary', requirePermission('leads:assign'), getLeadAssignmentSummary);
leadRouter.get('/assignment-reports', requirePermission('leads:assign'), getLeadAssignmentReports);
leadRouter.get('/employee/:employeeId/export', requirePermission('leads:assign'), exportEmployeeLeadsCsv);
leadRouter.get('/employee/:employeeId', requirePermission('leads:assign'), getEmployeeLeads);
leadRouter.post(
  '/bulk-assign',
  requirePermission('leads:assign'),
  validateRequest(leadBulkAssignSchema),
  bulkAssignLeads
);

// Bulk operations & multi-format file import (.json, .csv, .xlsx, .xls)
leadRouter.post(
  '/import/preview',
  requirePermission('leads:create'),
  handleLeadImportUpload,
  previewLeadImport
);
leadRouter.post(
  '/import',
  requirePermission('leads:create'),
  handleLeadImportUpload,
  importLeads
);
leadRouter.post('/bulk-delete', requirePermission('leads:delete'), validateRequest(leadBulkDeleteSchema), bulkDeleteLeads);
leadRouter.post(
  '/ai-predict-batch',
  requirePermission('leads:update'),
  aiRateLimiter,
  validateRequest(leadAiBatchPredictSchema),
  predictLeadsConversionBatch
);

// Record-level CRUD, assignment, history, scoring, tags & conversion
leadRouter.post('/', requirePermission('leads:create'), validateRequest(leadCreateSchema), createLead);
leadRouter.get('/:id', requirePermission('leads:read'), getLeadDetail);
leadRouter.get('/:id/assignment-history', requirePermission('leads:read'), getLeadAssignmentHistory);
leadRouter.patch(
  '/:id/assign',
  requirePermission('leads:assign'),
  validateRequest(leadSingleAssignSchema),
  assignSingleLead
);
leadRouter.patch(
  '/:id/tags',
  requirePermission('leads:update'),
  validateRequest(leadTagsUpdateSchema),
  updateLeadTags
);
leadRouter.patch('/:id', requirePermission('leads:update'), validateRequest(leadUpdateSchema), updateLead);
leadRouter.post('/:id/rescore', requirePermission('leads:update'), rescoreLead);
leadRouter.post('/:id/ai-predict', requirePermission('leads:update'), aiRateLimiter, predictLeadConversion);
leadRouter.post('/:id/notes', requirePermission('leads:update'), validateRequest(leadNoteSchema), addLeadNote);
leadRouter.post('/:id/convert', requirePermission('leads:convert'), validateRequest(leadConvertSchema), convertLeadToDeal);
leadRouter.delete('/:id', requirePermission('leads:delete'), deleteLead);
