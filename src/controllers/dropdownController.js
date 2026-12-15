const catchAsync = require('../utility/catchAsync');
const svc = require('../services/dropdownService');

const ok = (res, data, message = 'OK') =>
  res.json({ status: true, message, data });

module.exports = {
  overview: catchAsync(async (req, res) => ok(res, await svc.overview(req.user))),
  getList: catchAsync(async (req, res) =>
    ok(res, await svc.getList(req.user, req.params.list))
  ),
  addValue: catchAsync(async (req, res) =>
    ok(res, await svc.add(req.user, req.params.list, req.body), 'Value added.')
  ),
  updateValue: catchAsync(async (req, res) =>
    ok(
      res,
      await svc.update(req.user, req.params.list, req.params.key, req.body),
      'Saved.'
    )
  ),
  reorder: catchAsync(async (req, res) =>
    ok(res, await svc.reorder(req.user, req.params.list, req.body), 'Order saved.')
  ),
  usage: catchAsync(async (req, res) =>
    ok(res, await svc.usage(req.user, req.params.list, req.params.key))
  ),
  move: catchAsync(async (req, res) =>
    ok(
      res,
      await svc.move(req.user, req.params.list, req.params.key, req.body),
      'Records moved.'
    )
  ),
  listRequests: catchAsync(async (req, res) =>
    ok(res, await svc.listRequests(req.user))
  ),
  raiseRequest: catchAsync(async (req, res) =>
    ok(res, await svc.raiseRequest(req.user, req.body), 'Request sent.')
  ),
  decideRequest: catchAsync(async (req, res) =>
    ok(res, await svc.decideRequest(req.user, req.params.id, req.body), 'Saved.')
  ),
};
