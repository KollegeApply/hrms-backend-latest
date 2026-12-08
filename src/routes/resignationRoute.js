const express = require('express');
const controller = require('../controllers/resignationController');
const { authenticateUser, authorizeRole } = require('../middleware/authMiddleware');
const { safeUpload } = require('../middleware/uploadMiddleware');

const router = express.Router();

const TL = ['teamlead', 'subteamlead'];
const HR = ['hr', 'admin', 'subadmin'];
const IT = ['IT'];

router.use(authenticateUser);

// Employee
router.post('/verify-password', controller.verifyPassword);
router.get('/config', controller.getConfig);
router.get('/cc-users', controller.getCcUsers);
router.post('/send-otp', controller.sendOtp);
router.post('/', controller.apply);
router.get('/mine', controller.getMine);
// Overdue approvals that block Meetings, Tickets and Expenses (any user).
router.get('/pending-actions', controller.getPendingActions);
router.post('/:id/withdraw', controller.withdraw);

// TL
router.get('/tl', authorizeRole(TL), controller.getTl);
router.put('/:id/tl-action', authorizeRole(TL), controller.tlAction);

// HR
router.get('/hr', authorizeRole(HR), controller.getHr);
router.get('/all-exits', authorizeRole(HR), controller.getAllExits);
router.put('/:id/hr-action', authorizeRole(HR), controller.hrAction);
router.put('/:id/last-working-day', authorizeRole(HR), controller.changeLastWorkingDay);

// Clearance (NOC): TL, HR and IT Admin (ownership checked in the service)
router.get('/clearance', authorizeRole([...TL, ...HR, ...IT]), controller.getClearance);
router.put('/:id/clearance/:key', authorizeRole([...TL, ...HR, ...IT]), controller.approveClearance);
router.post('/:id/assets/:assetId/collect', authorizeRole(IT), safeUpload([]), controller.collectAsset);

// View and comments (access checked in the service)
router.get('/:id', controller.getById);
router.post('/:id/comments', controller.addComment);

module.exports = router;
