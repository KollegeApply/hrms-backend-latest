const express = require('express');
const designationController = require('../controllers/designationController');
const {
  authenticateUser,
  authorizeRole,
} = require('../middleware/authMiddleware');
const { USER_ROLES } = require('../utility/constants');

const router = express.Router();

router.get('/', authenticateUser, designationController.getAllDesignations);

// Same roles that can create users.
router.post(
  '/',
  authenticateUser,
  authorizeRole([USER_ROLES?.ADMIN, USER_ROLES?.HR, USER_ROLES?.SUBADMIN]),
  designationController.createDesignation
);

module.exports = router;
