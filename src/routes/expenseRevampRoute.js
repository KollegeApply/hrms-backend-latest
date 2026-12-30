/**
 * Expense v2 (meeting-first) routes, mounted at /api/v1/expense-revamp.
 * Who may view or action what is enforced in the services (expenseRevampAccess).
 */
const express = require('express');
const { authenticateUser } = require('../middleware/authMiddleware');
const { blockOverdueApprovers } = require('../middleware/overdueApprovalBlock');
const { safeExpenseMultiUpload } = require('../middleware/uploadMiddleware');
const controller = require('../controllers/expenseRevampController');

const router = express.Router();

router.use(authenticateUser);
// Same block as the classic expense routes: overdue approvals come first.
router.use(blockOverdueApprovers);

router.get('/access', controller.getMyAccess);
router.get('/meetings', controller.getMeetings);
router.get('/my', controller.listMine);
router.get('/team/approvals', controller.teamApprovals);
router.get('/insights', controller.insights);
router.get('/dashboard', controller.dashboard);

router.post('/lines', safeExpenseMultiUpload, controller.createLine);
// Drafts, and sent-back lines being re-submitted.
router.post('/lines/submit', controller.submitLines);
router.put('/lines/:id', safeExpenseMultiUpload, controller.updateLine);
router.delete('/lines/:id', controller.deleteLine);
router.post('/lines/:id/decision', controller.decide);

module.exports = router;
