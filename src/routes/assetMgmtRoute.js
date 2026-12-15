/**
 * Assets module (PRD · Assets). Everyone signed in can reach these routes;
 * each service checks the role (IT Admin, Super Admin, Shivam, TL, HR, holder).
 */
const express = require('express');
const { authenticateUser } = require('../middleware/authMiddleware');
const { safeUpload } = require('../middleware/uploadMiddleware');
const c = require('../controllers/assetMgmtController');

const router = express.Router();
router.use(authenticateUser);

const files = safeUpload([]); // photos are sent one per angle (Front, Back, …) plus Extra

router.get('/meta', c.meta);
router.get('/attention', c.attention);

router.get('/assets', c.listAssets);
router.post('/assets', files, c.createAsset);
router.get('/assets/:id', c.getAsset);
router.post('/assets/:id/assign', files, c.assign);
router.post('/assets/:id/return', files, c.returnAsset);
router.post('/assets/:id/edit-request', c.requestEdit);
router.post('/assets/:id/delete-request', c.requestRemoval);
router.post('/assets/:id/verify', files, c.verify);
router.post('/assets/:id/flag', c.flag);
router.get('/assets/:id/compare', c.compare);

router.post('/brands', c.addBrand);
router.post('/invoice', files, c.uploadInvoice);

router.get('/approvals', c.approvals);
router.post('/approvals/:id/decide', c.decide);

router.get('/verification', c.verification);
router.get('/verification/report', c.verificationReport);
router.post('/verification/remind', c.remind);

router.get('/requests', c.listRequests);
router.post('/requests', files, c.raiseRequest);
router.get('/requests/:id', c.getRequest);
router.post('/requests/:id/tl-approve', c.tlApprove);
router.post('/requests/:id/reject', c.rejectRequest);
router.post('/requests/:id/cancel', c.cancelRequest);
router.post('/requests/:id/acknowledge', c.acknowledgeRequest);
router.post('/requests/:id/repair-send', c.repairSend);
router.post('/requests/:id/repair-back', c.repairBack);
router.post('/requests/:id/founder-decide', c.founderDecide);
router.post('/requests/:id/mark-ordered', c.markOrdered);

module.exports = router;
