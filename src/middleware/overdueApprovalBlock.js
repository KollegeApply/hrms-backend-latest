/**
 * Resignation access block (PRD Module 3): an approver whose resignation
 * approval is past its deadline (end of working day 5) can't use Meetings,
 * Tickets or Expenses until every overdue approval is done. Access comes back
 * on the next request after that. Runs after authenticateUser.
 */
const { default: httpStatus } = require('http-status');
const logger = require('../config/logger');
const resignationService = require('../services/resignationService');

const blockOverdueApprovers = async (req, res, next) => {
  try {
    const items = await resignationService.getOverdueActions(req.user);
    if (!items.length) return next();
    return res.status(httpStatus.FORBIDDEN).json({
      status: false,
      code: 'APPROVALS_OVERDUE',
      message: resignationService.BLOCK_MESSAGE,
      data: { count: items.length, items },
    });
  } catch (err) {
    // Never lock people out because the check itself failed.
    logger.error(`Overdue approval check failed: ${err.message}`);
    return next();
  }
};

module.exports = { blockOverdueApprovers };
