/**
 * expenseDashboardService — role-scoped expense dashboards mapping spend to
 * policy compliance and collections.
 *   am: one person · tl: their reportees · zonal: teams under a Zonal Head ·
 *   ceo: the whole company by team
 * Every scope returns the month's numbers, the previous month's for
 * comparison, and a 6-month trend.
 */
const { default: httpStatus } = require('http-status');
const Expense = require('../models/expenseModel');
const User = require('../models/userModel');
const Mandate = require('../models/expenseOutstationMandateModel');
const ApiError = require('../utility/ApiError');
const crm = require('./salesCrmExpenseClient');
const policy = require('./expensePolicyEngine');
const access = require('./expenseRevampAccess');

const TREND_MONTHS = 6;
const PERSON = 'firstName lastName email expenseBand team role teamLeadId subTeamLeadId zonalHeadId';
const live = { isDeleted: { $ne: true } };

const fullName = (u) => [u.firstName, u.lastName].filter(Boolean).join(' ');
const monthKey = ({ y, m }) => `${y}-${m}`;
function shiftMonth({ y, m }, delta) {
  const i = y * 12 + (m - 1) + delta;
  return { y: Math.floor(i / 12), m: (i % 12) + 1 };
}

/** Collections per account owner. Season-to-date in the CRM, so not split by month. */
async function collectionsByOwner() {
  const res = await crm.getInsights({});
  const map = {};
  for (const a of res.data.account_wise || []) {
    const key = String(a.owner_email || a.owner || '').trim().toLowerCase();
    if (key) map[key] = (map[key] || 0) + (a.collected || 0);
  }
  return { crmOk: res.ok, of: (u) => map[String(u.email).toLowerCase()] ?? map[fullName(u).toLowerCase()] ?? 0 };
}

/** Everything needed to evaluate `people` for the trend window ending at `ref`. */
async function loadMonths(people, ref) {
  const ids = people.map((p) => p._id);
  const first = shiftMonth(ref, 1 - TREND_MONTHS);
  const [lines, mandates] = await Promise.all([
    Expense.find({
      userId: { $in: ids }, isDraft: { $ne: true }, ...live,
      date: { $gte: policy.istMonthWindow(first.y, first.m).start, $lt: policy.istMonthWindow(ref.y, ref.m).end },
    }).select('-approvalHistory -financeIssues').sort({ date: -1 }).lean(),
    Mandate.find({ userId: { $in: ids }, completed: true }).select('userId year month').lean(),
  ]);
  const byPersonMonth = {};
  for (const l of lines) {
    const k = `${l.userId}|${monthKey(policy.istParts(l.date))}`;
    (byPersonMonth[k] = byPersonMonth[k] || []).push(l);
  }
  const done = new Set(mandates.map((x) => `${x.userId}|${x.year}-${x.month}`));
  return {
    linesOf: (p, mon) => byPersonMonth[`${p._id}|${monthKey(mon)}`] || [],
    mandateDone: (p, mon) => done.has(`${p._id}|${monthKey(mon)}`),
  };
}

function evaluate(people, months, mon, collections) {
  return people.map((p) => {
    const band = policy.bandFor(p);
    const ev = policy.evaluateMonthly(months.linesOf(p, mon), band, { mandateCompleted: months.mandateDone(p, mon) });
    const collected = collections.of(p);
    return {
      userId: p._id, name: fullName(p), team: p.team, role: ev.roleCategory, ...ev,
      collected, roi: ev.filed ? +(collected / ev.filed).toFixed(1) : null,
    };
  });
}

function aggregate(rows) {
  const total = (get) => policy.round(rows.reduce((s, r) => s + get(r), 0));
  const t = {
    members: rows.length,
    filed: total((r) => r.filed),
    policyTotal: total((r) => r.policyTotal),
    outOfPolicyTotal: total((r) => r.outOfPolicyTotal),
    approved: total((r) => r.approved),
    meetings: total((r) => r.meetings),
    overCapMeetings: total((r) => r.overMeeting.length),
    collected: total((r) => r.collected),
  };
  return {
    ...t,
    compliancePct: t.filed ? Math.round((t.policyTotal / t.filed) * 100) : 100,
    avgCostPerMeeting: t.meetings ? Math.round(total((r) => r.intracityFiled) / t.meetings) : 0,
    roi: t.filed ? +(t.collected / t.filed).toFixed(1) : null,
  };
}

function byTeam(rows, previousRows) {
  const group = (list) => list.reduce((g, r) => { (g[r.team] = g[r.team] || []).push(r); return g; }, {});
  const before = group(previousRows);
  return Object.entries(group(rows))
    .map(([team, members]) => ({ team, headcount: members.length, members, totals: aggregate(members), previous: aggregate(before[team] || []) }))
    .sort((a, b) => b.totals.filed - a.totals.filed);
}

async function peopleFor(scope, user, acc) {
  if (scope === 'tl') {
    // An Admin has no reportees of their own: they see the selected company team.
    const filter = access.reporteeFilter(user) || (acc.isSuperAdmin ? { team: user.team, ...live } : null);
    return filter ? User.find(filter).select(PERSON).lean() : [];
  }
  if (scope === 'zonal') {
    const filter = acc.isZonalHead ? { zonalHeadId: user._id } : { zonalHeadId: { $ne: null } };
    return User.find({ ...filter, ...live }).select(PERSON).lean();
  }
  // Company: everyone on an expense band, plus anyone who has filed without one.
  const filers = await Expense.distinct('userId', { isDraft: { $ne: true }, ...live });
  return User.find({ $or: [{ expenseBand: { $in: ['K1', 'K2', 'K3', 'K4'] } }, { _id: { $in: filers } }], ...live })
    .select(PERSON).lean();
}

async function getDashboard(user, { scope = 'am', month, year, userId } = {}) {
  const acc = await access.getAccess(user);
  if (!acc.scopes.includes(scope)) {
    throw new ApiError(httpStatus.FORBIDDEN, 'You do not have access to this dashboard.');
  }
  const now = policy.istParts(new Date());
  const ref = { y: year || now.y, m: month || now.m };
  if (ref.y * 12 + ref.m > now.y * 12 + now.m) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Choose the current month or an earlier one.');
  }

  let people;
  if (scope === 'am') {
    const person = await User.findOne({ _id: userId || user._id, ...live }).select(PERSON).lean();
    if (!person) throw new ApiError(httpStatus.NOT_FOUND, 'User not found.');
    if (!access.canViewPerson(user, acc, person)) {
      throw new ApiError(httpStatus.FORBIDDEN, "You can only view your own team members' dashboards.");
    }
    people = [person];
  } else {
    people = await peopleFor(scope, user, acc);
  }

  const [months, collections] = await Promise.all([loadMonths(people, ref), collectionsByOwner()]);
  const prev = shiftMonth(ref, -1);
  const rows = evaluate(people, months, ref, collections);
  const previousRows = evaluate(people, months, prev, collections);

  const trend = [];
  for (let i = TREND_MONTHS - 1; i >= 0; i -= 1) {
    const mon = shiftMonth(ref, -i);
    const t = aggregate(i === 0 ? rows : i === 1 ? previousRows : evaluate(people, months, mon, collections));
    trend.push({ year: mon.y, month: mon.m, filed: t.filed, policyTotal: t.policyTotal, compliancePct: t.compliancePct });
  }

  const base = {
    scope,
    scopes: acc.scopes,
    crmOk: collections.crmOk,
    period: { month: ref.m, year: ref.y },
    previousPeriod: { month: prev.m, year: prev.y },
    filingWindow: policy.filingWindow(),
    trend,
  };
  if (scope === 'am') {
    return {
      ...base,
      employee: rows[0],
      previous: previousRows[0],
      lines: months.linesOf(people[0], ref).map((l) => ({
        _id: l._id, date: l.date, meetingName: l.meetingName || l.instituteName, kappId: l.crmAccountId || l.kappId,
        type: l.type, subCategory: l.subCategory, name: l.name, amount: l.amount,
        approvedAmount: policy.APPROVED_STATUSES.includes(l.status) ? policy.approvedOf(l) : null,
        status: l.status, policyTag: l.policyTag,
      })),
    };
  }
  const totals = aggregate(rows);
  const previous = aggregate(previousRows);
  if (scope === 'tl') return { ...base, team: user.team, members: rows.sort((a, b) => b.filed - a.filed), totals, previous };
  const teams = byTeam(rows, previousRows);
  // The company view is by team; per-person rows stay in the team and zone views.
  return { ...base, teams: scope === 'ceo' ? teams.map(({ members, ...t }) => t) : teams, totals, previous };
}

module.exports = { getDashboard };
