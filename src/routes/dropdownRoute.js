/**
 * Dropdown Center (PRD · Assets). Signed-in users only; the service checks
 * the role: Super Admin and the Founder change values, HR and Admin IT view
 * and request new ones.
 */
const express = require('express');
const { authenticateUser } = require('../middleware/authMiddleware');
const c = require('../controllers/dropdownController');

const router = express.Router();
router.use(authenticateUser);

router.get('/', c.overview);
router.get('/requests', c.listRequests);
router.post('/requests', c.raiseRequest);
router.post('/requests/:id/decide', c.decideRequest);
router.get('/:list', c.getList);
router.post('/:list/values', c.addValue);
router.put('/:list/order', c.reorder);
router.patch('/:list/values/:key', c.updateValue);
router.get('/:list/values/:key/usage', c.usage);
router.post('/:list/values/:key/move', c.move);

module.exports = router;
