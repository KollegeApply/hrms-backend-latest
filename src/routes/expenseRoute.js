const express = require('express');
const expenseController = require('../controllers/expenseController');
const { authenticateUser } = require('../middleware/authMiddleware');
const { safeExpenseAttachmentUpload } = require('../middleware/uploadMiddleware');
const { blockOverdueApprovers } = require('../middleware/overdueApprovalBlock');

const router = express.Router();

router.use(authenticateUser);
// Blocked while the user has an overdue resignation approval.
router.use(blockOverdueApprovers);

// Single file, any field name (receipt / attachment / file / etc.) — images + PDF, max 5MB
router.post('/', safeExpenseAttachmentUpload, expenseController.createExpense);
router.get('/dashboard', expenseController.getExpenseDashboard);
router.get('/dashboard/records', expenseController.getExpenseDashboardEmployeeRecords);
router.get('/my-dashboard', expenseController.getMyExpenseDashboard);
// Multi-expense-for-one-meeting flow — save-as-draft lines and their group submit.
router.get('/drafts', expenseController.getExpenseDrafts);
router.post('/drafts/submit', expenseController.submitExpenseDrafts);
// Running month-to-date total metered on the Add Expense form (own rows only).
router.get('/my-monthly-total', expenseController.getMyMonthlyExpenseTotal);
router.get('/team-dashboard/:userId', expenseController.getTeamMemberExpenseDashboard);
router.get('/tl-bulk-summary', expenseController.getTlBulkSummary);
// FR-1.1/1.2 — filing cutoff toggle. GET is open to any authenticated user
// (Add Expense needs it); Expense-department-only enforcement for the
// writes/history lives in the service layer, matching this router's
// existing convention.
router.get('/filing-cutoff', expenseController.getExpenseFilingCutoff);
router.put('/filing-cutoff', expenseController.updateExpenseFilingCutoff);
router.get('/filing-cutoff/history', expenseController.getExpenseFilingCutoffHistory);
// Policy: monthly out-of-station travel mandate (Expense department only; enforced in service).
router.put('/outstation-mandate', expenseController.setOutstationMandate);
router.get('/outstation-mandate', expenseController.listOutstationMandates);
router.get('/', expenseController.getExpenses);
router.put('/bulk/approve', expenseController.bulkApproveExpenses);
router.put('/bulk/reject', expenseController.bulkRejectExpenses);
// FR-3.2 — claimant edits a rejected expense in place and resubmits it.
router.put('/:id', safeExpenseAttachmentUpload, expenseController.updateExpense);
router.put('/:id/status', expenseController.updateExpenseStatus);
// Finance "Raise an Issue" — records a note on the claim; never changes its status.
router.post('/:id/issues', expenseController.raiseFinanceIssue);
// Finance "Mark as Paid" — moves an `expense-approved` claim to `paid` with a reason.
router.put('/:id/paid', expenseController.markExpensePaid);
router.delete('/:id',expenseController.deleteExpense);

module.exports = router;
