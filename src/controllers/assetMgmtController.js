/** Assets module (PRD · Assets) endpoints. */
const catchAsync = require('../utility/catchAsync');
const svc = require('../services/assetMgmtService');
const tickets = require('../services/assetTicketService');

const ok = (res, data, message = 'OK') =>
  res.json({ status: true, message, data });

module.exports = {
  meta: catchAsync(async (req, res) => ok(res, await svc.getMeta(req.user))),
  attention: catchAsync(async (req, res) =>
    ok(res, await svc.getAttention(req.user))
  ),
  listAssets: catchAsync(async (req, res) =>
    ok(res, await svc.listAssets(req.user, req.query.scope))
  ),
  getAsset: catchAsync(async (req, res) =>
    ok(res, await svc.getAsset(req.user, req.params.id))
  ),
  addBrand: catchAsync(async (req, res) =>
    ok(res, await svc.addBrand(req.user, req.body.name), 'Brand added')
  ),
  uploadInvoice: catchAsync(async (req, res) =>
    ok(res, await svc.uploadInvoice(req.user, req.files))
  ),
  createAsset: catchAsync(async (req, res) =>
    ok(
      res,
      await svc.createAsset(req.user, req.body, req.files),
      'Asset created'
    )
  ),
  assign: catchAsync(async (req, res) =>
    ok(
      res,
      await svc.assignAsset(req.user, req.params.id, req.body, req.files),
      'Asset assigned'
    )
  ),
  returnAsset: catchAsync(async (req, res) =>
    ok(
      res,
      await svc.returnAsset(req.user, req.params.id, req.body, req.files),
      'Asset returned'
    )
  ),
  requestEdit: catchAsync(async (req, res) =>
    ok(
      res,
      await svc.requestEdit(req.user, req.params.id, req.body),
      'Sent to Shivam Chawla'
    )
  ),
  requestRemoval: catchAsync(async (req, res) =>
    ok(
      res,
      await svc.requestRemoval(req.user, req.params.id, req.body),
      'Sent to Shivam Chawla'
    )
  ),
  approvals: catchAsync(async (req, res) =>
    ok(res, await svc.listApprovals(req.user))
  ),
  decide: catchAsync(async (req, res) =>
    ok(res, await svc.decideApproval(req.user, req.params.id, req.body))
  ),
  verify: catchAsync(async (req, res) =>
    ok(res, await svc.verifyAsset(req.user, req.params.id, req.body, req.files))
  ),
  flag: catchAsync(async (req, res) =>
    ok(res, await svc.flagAsset(req.user, req.params.id, req.body), 'Flagged')
  ),
  compare: catchAsync(async (req, res) =>
    ok(res, await svc.comparePhotos(req.user, req.params.id))
  ),
  verification: catchAsync(async (req, res) =>
    ok(res, await svc.getVerification(req.user))
  ),
  verificationReport: catchAsync(async (req, res) => {
    const { filename, csv } = await svc.verificationReport(req.user);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(`\uFEFF${csv}`);
  }),
  remind: catchAsync(async (req, res) =>
    ok(res, await svc.remindVerification(req.user), 'Reminder sent')
  ),

  raiseRequest: catchAsync(async (req, res) =>
    ok(
      res,
      await tickets.raise(req.user, req.body, req.files),
      'Request raised'
    )
  ),
  listRequests: catchAsync(async (req, res) =>
    ok(res, await tickets.list(req.user, req.query.scope))
  ),
  getRequest: catchAsync(async (req, res) =>
    ok(res, await tickets.get(req.user, req.params.id))
  ),
  tlApprove: catchAsync(async (req, res) =>
    ok(
      res,
      await tickets.tlApprove(req.user, req.params.id, req.body),
      'Approved'
    )
  ),
  acknowledgeRequest: catchAsync(async (req, res) =>
    ok(
      res,
      await tickets.acknowledge(req.user, req.params.id, req.body),
      'Acknowledged'
    )
  ),
  rejectRequest: catchAsync(async (req, res) =>
    ok(res, await tickets.reject(req.user, req.params.id, req.body), 'Rejected')
  ),
  cancelRequest: catchAsync(async (req, res) =>
    ok(res, await tickets.cancel(req.user, req.params.id), 'Cancelled')
  ),
  repairSend: catchAsync(async (req, res) =>
    ok(
      res,
      await tickets.repairSend(req.user, req.params.id, req.body),
      'Sent to repair'
    )
  ),
  founderDecide: catchAsync(async (req, res) =>
    ok(
      res,
      await tickets.founderDecide(req.user, req.params.id, req.body),
      'Saved'
    )
  ),
  markOrdered: catchAsync(async (req, res) =>
    ok(
      res,
      await tickets.markOrdered(req.user, req.params.id, req.body),
      'Marked as ordered'
    )
  ),
  repairBack: catchAsync(async (req, res) =>
    ok(
      res,
      await tickets.repairBack(req.user, req.params.id, req.body),
      'Repair closed'
    )
  ),
};
