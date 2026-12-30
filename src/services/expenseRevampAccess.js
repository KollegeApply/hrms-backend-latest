/**
 * Who may see and action what in Expense v2. Same rules as the classic module
 * (expenseService.updateExpenseStatus / getExpenses), kept in one place so the
 * queue, the decision endpoint and the dashboards can't disagree.
 */
const User = require('../models/userModel');
const Department = require('../models/departmentModel');

const LEAD_ROLES = ['teamlead', 'subteamlead', 'hr'];
const DESK_STATUSES = ['tl-approved', 'zonal-approved', 'expense-returned', 'admin-approved'];
const live = { isDeleted: { $ne: true } };

const roleOf = (user) => String(user?.role || '').toLowerCase();
const same = (a, b) => Boolean(a && b && String(a) === String(b));

/** Mongo filter for the people this user leads, or null if they lead nobody by role. */
function reporteeFilter(user) {
  const role = roleOf(user);
  if (!LEAD_ROLES.includes(role)) return null;
  const or = [{ teamLeadId: user._id }];
  // A Sub-TL only gets approval rights once HR has enabled them.
  if (role !== 'subteamlead' || user.canApproveAsSubTeamLead) or.push({ subTeamLeadId: user._id });
  return { ...live, _id: { $ne: user._id }, $or: or };
}

async function getAccess(user) {
  const role = roleOf(user);
  const isSuperAdmin = role === 'admin' || role === 'subadmin';
  const dept = user.department
    ? await Department.findById(user.department).select('name').lean()
    : null;
  const inExpenseDept = String(dept?.name || '').trim().toLowerCase() === 'expense';
  const isZonalHead = Boolean(await User.exists({ zonalHeadId: user._id, ...live }));
  const leads = reporteeFilter(user);

  const scopes = ['am'];
  if (leads || isSuperAdmin) scopes.push('tl');
  if (isZonalHead || isSuperAdmin) scopes.push('zonal');
  if (isSuperAdmin) scopes.push('ceo');

  return {
    isSuperAdmin,
    /** Final approver: Expense department or Admin (as in the classic module). */
    isDesk: role === 'admin' || inExpenseDept,
    isZonalHead,
    isLead: Boolean(leads),
    isApprover: Boolean(leads) || isZonalHead || isSuperAdmin || inExpenseDept,
    scopes,
  };
}

function leadsPerson(user, person) {
  const role = roleOf(user);
  if (!LEAD_ROLES.includes(role)) return false;
  if (same(person?.teamLeadId, user._id)) return true;
  return same(person?.subTeamLeadId, user._id) && (role !== 'subteamlead' || Boolean(user.canApproveAsSubTeamLead));
}

/**
 * The stage at which `user` may action this claim right now, or null.
 * Nobody can action their own claim.
 */
function stageFor(user, access, expense, filer) {
  if (expense.isDraft || same(expense.userId?._id || expense.userId, user._id)) return null;
  if (expense.status === 'submitted') {
    return access.isSuperAdmin || leadsPerson(user, filer) ? 'team-lead' : null;
  }
  if (expense.status === 'zonal-pending') {
    return access.isSuperAdmin || same(filer?.zonalHeadId, user._id) ? 'zonal-head' : null;
  }
  if (DESK_STATUSES.includes(expense.status)) return access.isDesk ? 'expense-final-approval' : null;
  return null;
}

/** May `user` open this person's dashboard? */
function canViewPerson(user, access, person) {
  return (
    same(person?._id, user._id) ||
    access.isSuperAdmin ||
    access.isDesk ||
    leadsPerson(user, person) ||
    same(person?.zonalHeadId, user._id)
  );
}

module.exports = { DESK_STATUSES, same, reporteeFilter, getAccess, stageFor, canViewPerson };
