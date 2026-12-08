const express = require('express');
const controller = require('../controllers/employeeExitController');
const { authenticateUser, authorizeRole } = require('../middleware/authMiddleware');
const { safeLeaveAttachmentUpload } = require('../middleware/uploadMiddleware');
const { USER_ROLES } = require('../utility/constants');

// Termination and absconding: HR only (PRD Module 4).
const router = express.Router();
router.use(authenticateUser, authorizeRole([USER_ROLES.HR]));

router.get('/user/:userId/context', controller.getContext);
router.get('/user/:userId', controller.getForEmployee);
router.post('/user/:userId/terminate', controller.terminate);
// Optional proof file (image or PDF) under any field name.
router.post('/user/:userId/abscond', safeLeaveAttachmentUpload, controller.markAbsconding);

module.exports = router;
