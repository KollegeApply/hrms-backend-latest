/**
 * expenseRevampService — business logic for Expense v2 (meeting-first filing).
 * Works on the same Expense collection and approval statuses as the classic
 * module, so a claim filed here can also be seen and actioned there.
 *
 *  - lines are filed against a conducted Sales CRM meeting, or as non-meeting
 *  - drafts are submitted together; a sent-back line is fixed and re-submitted
 *    in place (same record, one timeline)
 *  - approval: Team Lead → Zonal Head (if mapped) → Expense desk, each able to
 *    approve a lower amount, send back or reject
 */
const { default: httpStatus } = require('http-status');
const Expense = require('../models/expenseModel');
const User = require('../models/userModel');
const Mandate = require('../models/expenseOutstationMandateModel');
const ApiError = require('../utility/ApiError');
const crm = require('./salesCrmExpenseClient');
const policy = require('./expensePolicyEngine');
const { TEAM_LUNCH_PER_ATTENDEE, ATTACHMENT_THRESHOLD_AMOUNT } = require('../utility/expensePolicyConstants');
const access = require('./expenseRevampAccess');
const expenseService = require('./expenseService');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ATTACHMENTS = 10;
const ATTENDEES = { path: 'attendeeUserIds', select: 'firstName lastName employeeId' };
const PENDING_STATUSES = ['submitted', 'zonal-pending', ...access.DESK_STATUSES];
const live = { isDeleted: { $ne: true } };

const fail = (code, message) => new ApiError(httpStatus[code], message);
const fullName = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ') || 'Unknown';

/** Stored as 00:00 UTC of the IST calendar day, so it is that day in both zones. */
const toExpenseDate = (d) => new Date(`${policy.istDay(d)}T00:00:00.000Z`);

function publicUrl(path) {
  if (!path || /^https?:\/\//i.test(path)) return path;
  const base = (process.env.AWS_S3_BASE_URL || process.env.IMAGE_BASE_URL || '').replace(/\/$/, '');
  return `${base}/${String(path).replace(/^\//, '')}`;
}

/** Line as sent to the client: attachments carry an openable `href`. */
function present(line) {
  const l = line.toObject ? line.toObject() : line;
  const files = l.attachments?.length
    ? l.attachments
    : l.attachmentUrl ? [{ url: l.attachmentUrl, name: 'Attachment' }] : [];
  return { ...l, attachments: files.map((a) => ({ ...a, href: publicUrl(a.url) })) };
}

/* ---------------- Policy tagging ---------------- */
/**
 * Re-tag the person's editable lines (drafts and sent-back) of one month.
 * Shared caps depend on the other lines, so any add / edit / delete can change
 * the tag of its siblings.
 */
async function retagMonth(filer, date) {
  const { y, m } = policy.istParts(date);
  const { start, end } = policy.istMonthWindow(y, m);
  const [monthLines, mandate] = await Promise.all([
    Expense.find({
      userId: filer._id, ...live, date: { $gte: start, $lt: end },
      status: { $nin: policy.REJECTED_STATUSES },
    }).lean(),
    Mandate.findOne({ userId: filer._id, year: y, month: m }).lean(),
  ]);
  const ctx = { monthLines, mandateCompleted: Boolean(mandate?.completed) };
  const updates = monthLines
    .filter((l) => l.isDraft || l.status === 'sent-back')
    .map((l) => ({
      updateOne: { filter: { _id: l._id }, update: { $set: policy.tagLine(l, policy.bandFor(filer), ctx) } },
    }));
  if (updates.length) await Expense.bulkWrite(updates);
}

/* ---------------- Filing rules ---------------- */
/** Previous month's claims are due by the 2nd, 5 PM IST; nothing older is accepted. */
function assertWithinFilingWindow(dates) {
  const states = dates.map((d) => policy.submissionStatus(d));
  if (states.some((s) => s.tooOld)) {
    throw fail('UNPROCESSABLE_ENTITY', 'Expenses from before the previous month are closed and can no longer be filed.');
  }
  if (states.some((s) => s.late)) {
    throw fail('UNPROCESSABLE_ENTITY', 'The filing deadline for last month (2nd, 5:00 PM IST) has passed. Late claims are not accepted.');
  }
}

async function loadFiler(user) {
  const filer = await User.findById(user._id)
    .select('firstName lastName email team role expenseBand teamLeadId subTeamLeadId zonalHeadId')
    .populate('teamLeadId', 'role')
    .lean();
  if (!filer) throw fail('NOT_FOUND', 'User not found.');
  return filer;
}

/**
 * First stage for a claim. No lead mapped, or a lead who is an Admin, skips the
 * Team Lead stage (same as the classic module) but never a mapped Zonal Head.
 */
function initialRouting(filer) {
  const lead = filer.teamLeadId;
  const hasLead = Boolean(lead || filer.subTeamLeadId);
  const leadIsAdmin = String(lead?.role || '').toLowerCase() === 'admin';
  if (hasLead && !leadIsAdmin) {
    return { status: 'submitted', tlId: lead?._id || filer.subTeamLeadId, tlRemark: undefined };
  }
  const zonal = filer.zonalHeadId && !access.same(filer.zonalHeadId, filer._id);
  return {
    status: zonal ? 'zonal-pending' : 'tl-approved',
    tlId: leadIsAdmin ? lead._id : filer._id,
    tlRemark: leadIsAdmin
      ? 'Auto-approved at TL stage because team lead has admin role.'
      : 'Team Lead stage skipped because no team lead is mapped.',
  };
}

/** The person's own conducted meeting, read from the CRM (never trusted from the client). */
async function requireConductedMeeting(email, meetingId, dateHint) {
  const window = dateHint
    ? {
        from: policy.istDay(new Date(dateHint).getTime() - DAY_MS),
        to: policy.istDay(new Date(dateHint).getTime() + 2 * DAY_MS),
      }
    : {};
  const res = await crm.getMeetings(email, window);
  if (res.reason === 'NO_CRM_USER') throw fail('NOT_FOUND', 'No Sales CRM user has your HRMS email, so the meeting could not be verified.');
  if (!res.ok) throw fail('SERVICE_UNAVAILABLE', 'Sales CRM is unreachable, so the meeting could not be verified. Please try again in a while.');
  const meeting = res.data.find((m) => String(m.meeting_id) === String(meetingId));
  if (!meeting) throw fail('NOT_FOUND', 'This meeting was not found in your Sales CRM meetings.');
  if (meeting.stage !== 'conducted') throw fail('UNPROCESSABLE_ENTITY', 'Expenses can only be filed against a conducted meeting.');
  return meeting;
}

/**
 * Fields the client controls, keeping only those that belong to the chosen type.
 * Vehicle travel (km × rate) and Team Lunch (attendees × rate) amounts are worked out here.
 */
function lineFields(payload, band) {
  const { type, subCategory } = payload;
  const only = (applies, value) => (applies ? value : undefined);
  const travel = type === 'Travel';
  const misc = (...subs) => type === 'Miscellaneous' && subs.includes(subCategory);
  const vehicle = travel && ['2 Wheeler', '4 Wheeler'].includes(subCategory);
  const offOffice =
    payload.tripLeg === 'Inter-client' ||
    (payload.tripLeg === 'Return' ? payload.tripReturnTo : payload.tripOrigin) === 'Other';

  const fields = {
    type,
    subCategory,
    amount: policy.round(payload.amount),
    name: payload.name || subCategory || type,
    purpose: payload.purpose || payload.name || `${type} expense`,
    distanceKm: only(vehicle || misc('Flight'), payload.distanceKm),
    travelTimeHours: only(misc('Flight'), payload.travelTimeHours),
    tripContext: only(travel, payload.tripContext),
    tripLeg: only(travel, payload.tripLeg),
    tripOrigin: only(travel && payload.tripLeg === 'Outbound', payload.tripOrigin),
    tripReturnTo: only(travel && payload.tripLeg === 'Return', payload.tripReturnTo),
    tripOriginDetail: only(travel && offOffice, payload.tripOriginDetail),
    destination: only(travel, payload.destination),
    travelMiscDescription: only(travel && subCategory === 'Misc', payload.travelMiscDescription),
    cityTier: only(misc('Hotel Accommodation'), payload.cityTier),
    clientName: only(misc('Client Lunch'), payload.clientName),
    clientPocName: only(misc('Client Gifting', 'Client Lunch'), payload.clientPocName),
    clientPocDesignation: only(misc('Client Gifting', 'Client Lunch'), payload.clientPocDesignation),
    miscOthersDescription: only(misc('Others'), payload.miscOthersDescription),
    attendeeUserIds: expenseService.isAttendeeEligibleType(payload) ? payload.attendeeUserIds : [],
  };
  if (vehicle) fields.amount = policy.personalVehicleAmount(fields, band).amount;
  if (type === 'Team Lunch') fields.amount = fields.attendeeUserIds.length * TEAM_LUNCH_PER_ATTENDEE;
  return fields;
}

/** Sales / Normal and the typed account of a line that has no CRM meeting. */
function accountFields(payload) {
  if (payload.expenseCategory === 'normal') {
    return { expenseCategory: 'normal', kappId: undefined, instituteName: undefined };
  }
  const { type, subCategory, kappId, instituteName } = payload;
  const mandatory = ['Travel', 'Food'].includes(type) || ['Client Gifting', 'Client Lunch'].includes(subCategory);
  if (mandatory && !(kappId && instituteName)) {
    throw fail('BAD_REQUEST', `KAAP ID and Institute / College Name are required for a Sales ${subCategory && type === 'Miscellaneous' ? subCategory : type} expense.`);
  }
  return { expenseCategory: 'sales', kappId, instituteName };
}

async function assertAttendeesExist(ids) {
  if (!ids.length) return;
  const found = await User.countDocuments({ _id: { $in: ids }, ...live });
  if (found !== ids.length) throw fail('BAD_REQUEST', 'One or more attendees were not found.');
}

function assertReceipt(line, files) {
  if (files.length || !policy.requiresReceipt(line)) return;
  throw fail('BAD_REQUEST', `Attach a receipt. It is required for this type of expense or for ₹${ATTACHMENT_THRESHOLD_AMOUNT} and above.`);
}

/* ---------------- Meetings ---------------- */
/** The user's conducted CRM meetings, each with their own expense lines and totals. */
async function getMeetingsForUser(user, { month, year } = {}) {
  const now = policy.istParts(new Date());
  const { start, end } = policy.istMonthWindow(year || now.y, month || now.m);
  const res = await crm.getMeetings(user.email, {
    from: policy.istDay(start),
    // One day extra, then trimmed here: a CRM that reads `to` as midnight would drop the last day.
    to: policy.istDay(end),
  });
  const meetings = res.data.filter((m) => {
    const at = new Date(m.meeting_date);
    return m.stage === 'conducted' && at >= start && at < end;
  });
  const lines = await Expense.find({
    userId: user._id, ...live, crmMeetingId: { $in: meetings.map((m) => String(m.meeting_id)) },
  }).sort({ createdAt: 1 }).lean();

  const byMeeting = {};
  for (const l of lines) (byMeeting[l.crmMeetingId] = byMeeting[l.crmMeetingId] || []).push(present(l));

  return {
    crmOk: res.ok,
    reason: res.reason,
    filingWindow: policy.filingWindow(),
    cutoff: await cutoffFor(user),
    meetings: meetings.map((m) => {
      const mine = byMeeting[String(m.meeting_id)] || [];
      return {
        ...m,
        filingOpen: policy.submissionStatus(m.meeting_date).ok,
        my_lines: mine,
        my_claimed_total: policy.round(mine
          .filter((l) => !policy.REJECTED_STATUSES.includes(l.status))
          .reduce((s, l) => s + (l.amount || 0), 0)),
        my_draft_count: mine.filter((l) => l.isDraft).length,
        my_line_count: mine.length,
      };
    }),
  };
}

/** Admin's filing cutoff (set in the classic module), as it applies to this user. */
async function cutoffFor(user) {
  try {
    await expenseService.assertExpenseFilingAllowed(user);
    return { active: false };
  } catch (err) {
    if (err instanceof ApiError) return { active: true, message: err.message };
    throw err;
  }
}

/* ---------------- Drafts ---------------- */
async function createLine(user, payload, attachments = []) {
  await expenseService.assertExpenseFilingAllowed(user);
  const filer = await loadFiler(user);
  const meeting = payload.crmMeetingId
    ? await requireConductedMeeting(filer.email, payload.crmMeetingId, payload.meetingDate)
    : null;

  const date = toExpenseDate(meeting ? meeting.meeting_date : payload.date || new Date());
  if (date > toExpenseDate(new Date())) throw fail('BAD_REQUEST', 'Future dates are not allowed.');
  assertWithinFilingWindow([date]);

  const fields = lineFields(payload, policy.bandFor(filer));
  const account = meeting ? null : accountFields(payload);
  assertReceipt(fields, attachments);
  await assertAttendeesExist(fields.attendeeUserIds);

  const kapp = meeting?.account?.kapp_id;
  const doc = await Expense.create({
    ...fields,
    ...initialRouting(filer),
    userId: filer._id,
    team: filer.team,
    date,
    attachments,
    attachmentUrl: attachments[0]?.url,
    ...(meeting ? {
      expenseCategory: 'sales', // a meeting line is always Sales
      crmMeetingId: String(meeting.meeting_id),
      meetingName: meeting.meeting_name,
      crmAccountId: kapp,
      kappId: kapp,
      instituteName: meeting.account?.name,
      expenseGroupId: `mtg-${meeting.meeting_id}`,
    } : { ...account, expenseGroupId: policy.NON_MEETING_GROUP }),
    isDraft: true,
  });
  await retagMonth(filer, date);
  return present(await Expense.findById(doc._id));
}

/** The user's own line, only while they may still change it. */
async function findEditable(user, id) {
  const exp = await Expense.findOne({ _id: id, userId: user._id, ...live });
  if (!exp) throw fail('NOT_FOUND', 'Expense not found.');
  if (!exp.isDraft && exp.status !== 'sent-back') {
    throw fail('CONFLICT', 'A submitted claim is read-only. An approver has to send it back before it can be changed.');
  }
  return exp;
}

/** Edit a draft or a sent-back line. */
async function updateLine(user, id, payload, attachments = []) {
  const exp = await findEditable(user, id);
  await expenseService.assertExpenseFilingAllowed(user);
  const filer = await loadFiler(user);
  const previousDate = exp.date;

  exp.set(lineFields(payload, policy.bandFor(filer)));
  if (!exp.crmMeetingId) {
    exp.set(accountFields(payload));
    const date = toExpenseDate(payload.date || previousDate);
    if (date > toExpenseDate(new Date())) throw fail('BAD_REQUEST', 'Future dates are not allowed.');
    if (policy.istDay(date) !== policy.istDay(previousDate)) assertWithinFilingWindow([date]);
    exp.date = date;
  }

  const current = exp.attachments?.length
    ? exp.attachments.map((a) => a.toObject?.() || a)
    : exp.attachmentUrl ? [{ url: exp.attachmentUrl, name: 'Attachment' }] : [];
  const files = [...current.filter((a) => !payload.removeAttachments.includes(a.url)), ...attachments];
  if (files.length > MAX_ATTACHMENTS) throw fail('BAD_REQUEST', `An expense can have at most ${MAX_ATTACHMENTS} attachments.`);
  assertReceipt(exp, files);
  await assertAttendeesExist(exp.attendeeUserIds);
  exp.attachments = files;
  exp.attachmentUrl = files[0]?.url;

  await exp.save();
  await retagMonth(filer, exp.date);
  if (policy.istDay(previousDate) !== policy.istDay(exp.date)) await retagMonth(filer, previousDate);
  return present(await Expense.findById(exp._id));
}

async function deleteLine(user, id) {
  const exp = await findEditable(user, id);
  if (!exp.isDraft) throw fail('CONFLICT', 'Only a draft can be deleted.');
  exp.isDeleted = true;
  await exp.save();
  await retagMonth(await loadFiler(user), exp.date);
  return { deleted: true };
}

/** Send lines for approval together: drafts, and sent-back lines being re-submitted. */
async function submitLines(user, ids) {
  await expenseService.assertExpenseFilingAllowed(user);
  const lines = await Expense.find({
    _id: { $in: ids }, userId: user._id, ...live,
    $or: [{ isDraft: true }, { status: 'sent-back' }],
  });
  if (!lines.length) throw fail('NOT_FOUND', 'Nothing to send: these expenses were already submitted.');
  for (const l of lines) {
    const missing = policy.missingDetail(l);
    if (missing) throw fail('BAD_REQUEST', `"${l.name}" is missing ${missing}. Edit it, then send again.`);
  }
  // A sent-back claim was already filed in time, so the deadline is for drafts only.
  assertWithinFilingWindow(lines.filter((l) => l.isDraft).map((l) => l.date));

  const filer = await loadFiler(user);
  const months = new Map(lines.map((l) => [policy.istDay(l.date).slice(0, 7), l.date]));
  for (const date of months.values()) await retagMonth(filer, date);

  const routing = initialRouting(filer);
  let submitted = 0;
  for (const l of lines) {
    const action = l.isDraft ? 'submitted' : 'resubmitted';
    // Conditional update: a double click can't submit the same line twice.
    const res = await Expense.updateOne(
      { _id: l._id, ...live, isDraft: l.isDraft, status: l.status },
      {
        $set: { isDraft: false, status: routing.status, tlId: routing.tlId, tlRemark: routing.tlRemark || '' },
        // Any earlier sanctioned amount was for the old version of the claim.
        $unset: { approvedAmount: 1, expenseRemark: 1 },
        $push: { approvalHistory: { action, byUserId: user._id, stage: 'employee', claimedAmount: l.amount } },
      }
    );
    submitted += res.modifiedCount;
  }
  return { submitted };
}

/* ---------------- My expenses ---------------- */
/** Own lines grouped by meeting; everything without a meeting is one group. */
async function listMineByMeeting(user) {
  const lines = await Expense.find({ userId: user._id, ...live })
    .populate('approvalHistory.byUserId', 'firstName lastName')
    .populate(ATTENDEES)
    .sort({ date: -1, createdAt: 1 }).lean();
  const groups = {};
  for (const l of lines) {
    // Classic claims have no CRM meeting: KAAP ID + date is their meeting.
    const classicMeeting = l.kappId && !policy.isNonMeeting(l);
    const meeting = l.crmMeetingId ? `m:${l.crmMeetingId}` : classicMeeting ? `k:${policy.meetingKey(l)}` : null;
    const key = meeting || 'non-meeting';
    const g = (groups[key] = groups[key] || {
      key,
      kind: meeting ? 'meeting' : 'non-meeting',
      meetingName: meeting ? l.meetingName || l.instituteName || 'Meeting' : 'Non-meeting expenses',
      crmMeetingId: l.crmMeetingId || null,
      account: meeting ? l.crmAccountId || l.kappId || null : null,
      accountName: meeting ? l.instituteName || null : null,
      date: l.date,
      lines: [],
    });
    g.lines.push({ ...present(l), filingOpen: policy.submissionStatus(l.date).ok });
  }
  return Object.values(groups);
}

/* ---------------- Approvals ---------------- */
/** Claims waiting on this user, plus the AM-wise monthly summary of their reportees. */
async function teamApprovals(user) {
  const acc = await access.getAccess(user);
  if (!acc.isApprover) throw fail('FORBIDDEN', 'You do not have any approvals to review.');

  const leads = access.reporteeFilter(user);
  const personFields = 'firstName lastName email employeeId expenseBand teamLeadId subTeamLeadId zonalHeadId';
  const [reportees, zonal] = await Promise.all([
    acc.isSuperAdmin
      ? User.find({ team: user.team, _id: { $ne: user._id }, ...live }).select(personFields).lean()
      : leads ? User.find(leads).select(personFields).lean() : [],
    acc.isZonalHead ? User.find({ zonalHeadId: user._id, _id: { $ne: user._id }, ...live }).select('_id').lean() : [],
  ]);

  const or = [];
  const reporteeIds = reportees.map((r) => r._id);
  if (reporteeIds.length) or.push({ userId: { $in: reporteeIds }, status: 'submitted' });
  if (acc.isSuperAdmin) or.push({ userId: { $in: reporteeIds }, status: 'zonal-pending' });
  if (zonal.length) or.push({ userId: { $in: zonal.map((z) => z._id) }, status: 'zonal-pending' });
  if (acc.isDesk) or.push({ team: user.team, status: { $in: access.DESK_STATUSES } });

  const rows = or.length
    ? await Expense.find({ $or: or, isDraft: { $ne: true }, ...live })
        .populate('userId', personFields)
        .populate('approvalHistory.byUserId', 'firstName lastName')
        .populate(ATTENDEES)
        .sort({ date: 1, createdAt: 1 }).lean()
    : [];
  const queue = rows
    .map((l) => ({ line: l, stage: access.stageFor(user, acc, l, l.userId) }))
    .filter((r) => r.stage)
    .map(({ line, stage }) => ({
      ...present(line),
      // The filer's HRMS account may be deleted since; the claim still needs a decision.
      userId: line.userId?._id || 'deleted',
      stage,
      filer: line.userId
        ? { name: fullName(line.userId), employeeId: line.userId.employeeId, band: policy.bandFor(line.userId) }
        : { name: 'Deleted employee' },
    }));

  const ams = new Map(reportees.filter((r) => policy.isAccountManager(policy.bandFor(r))).map((r) => [String(r._id), r]));
  const agg = ams.size
    ? await Expense.aggregate([
        { $match: { userId: { $in: [...ams.values()].map((r) => r._id) }, isDraft: { $ne: true }, ...live } },
        {
          $group: {
            _id: {
              userId: '$userId',
              y: { $year: { date: '$date', timezone: 'Asia/Kolkata' } },
              m: { $month: { date: '$date', timezone: 'Asia/Kolkata' } },
            },
            claimed: { $sum: '$amount' },
            approved: {
              $sum: { $cond: [{ $in: ['$status', policy.APPROVED_STATUSES] }, { $ifNull: ['$approvedAmount', '$amount'] }, 0] },
            },
            pending: { $sum: { $cond: [{ $in: ['$status', PENDING_STATUSES] }, 1, 0] } },
            pendingAmount: { $sum: { $cond: [{ $in: ['$status', PENDING_STATUSES] }, '$amount', 0] } },
            count: { $sum: 1 },
          },
        },
        { $sort: { '_id.y': -1, '_id.m': -1, claimed: -1 } },
      ])
    : [];

  return {
    queue,
    amMonthlySummary: agg.map(({ _id, ...totals }) => {
      const am = ams.get(String(_id.userId));
      return { userId: _id.userId, name: fullName(am), band: policy.bandFor(am), year: _id.y, month: _id.m, ...totals };
    }),
  };
}

/** Approve (in full or for less), send back or reject — at whichever stage the claim is. */
async function decide(user, id, { action, approvedAmount, remark, expectedStatus }) {
  const exp = await Expense.findOne({ _id: id, isDraft: { $ne: true }, ...live });
  if (!exp) throw fail('NOT_FOUND', 'Expense not found.');
  const [acc, filer] = await Promise.all([
    access.getAccess(user),
    User.findById(exp.userId).select('teamLeadId subTeamLeadId zonalHeadId').lean(),
  ]);
  const from = exp.status;
  const stage = access.stageFor(user, acc, exp, filer);
  if (!stage) throw fail('FORBIDDEN', 'You cannot action this expense at its current stage.');
  if (expectedStatus && expectedStatus !== from) {
    throw fail('CONFLICT', 'This expense has already moved on. Refresh to see its latest status.');
  }

  const set = {};
  const entry = { byUserId: user._id, remark, stage, claimedAmount: exp.amount };
  if (action === 'approve') {
    // Default to what the previous stage sanctioned, else the full claim.
    const sanctioned = policy.round(approvedAmount ?? exp.approvedAmount ?? exp.amount);
    if (sanctioned > exp.amount) throw fail('BAD_REQUEST', 'Approved amount cannot be more than the claimed amount.');
    const needsZonal = filer?.zonalHeadId && !access.same(filer.zonalHeadId, user._id) && !access.same(filer.zonalHeadId, exp.userId);
    set.status = {
      'team-lead': needsZonal ? 'zonal-pending' : 'tl-approved',
      'zonal-head': 'zonal-approved',
      'expense-final-approval': 'expense-approved',
    }[stage];
    set.approvedAmount = sanctioned;
    Object.assign(entry, { action: 'approved', approvedAmount: sanctioned });
  } else if (action === 'reject') {
    set.status = { 'team-lead': 'tl-rejected', 'zonal-head': 'zonal-rejected', 'expense-final-approval': 'expense-rejected' }[stage];
    set.approvedAmount = 0;
    entry.action = 'rejected';
  } else {
    set.status = 'sent-back';
    entry.action = 'sent-back';
  }
  if (stage === 'team-lead') Object.assign(set, { tlId: user._id, tlRemark: remark || '' });
  if (stage === 'expense-final-approval') set.expenseRemark = remark || '';

  // Only if it is still where we read it, so two approvers can't both action it.
  const updated = await Expense.findOneAndUpdate(
    { _id: id, status: from, ...live },
    { $set: set, $push: { approvalHistory: entry }, ...(action === 'send-back' && { $unset: { approvedAmount: 1 } }) },
    { new: true }
  );
  if (!updated) throw fail('CONFLICT', 'This expense was just actioned by someone else. Refresh to see its latest status.');
  return present(updated);
}

/* ---------------- Insights ---------------- */
/** Whose spend this user's insights cover: company team, zone / team, or just their own. */
async function insightsPeople(user, acc) {
  if (acc.isSuperAdmin || acc.isDesk) return null;
  const or = [{ _id: user._id }, { zonalHeadId: user._id }];
  const leads = access.reporteeFilter(user);
  if (leads) or.push(...leads.$or);
  return User.find({ $or: or, ...live }).select('firstName lastName email').lean();
}

/**
 * Knowledge base. Spend, meetings and policy breaches come from HRMS; only
 * collection, revenue headroom, expected cost and account names are the CRM's.
 */
async function insights(user, { month, year } = {}) {
  const acc = await access.getAccess(user);
  const people = await insightsPeople(user, acc);
  const match = { isDraft: { $ne: true }, ...live };
  if (people) match.userId = { $in: people.map((p) => p._id) };
  else match.team = user.team;
  if (month && year) {
    const w = policy.istMonthWindow(year, month);
    match.date = { $gte: w.start, $lt: w.end };
  }
  const [crmRes, expenses] = await Promise.all([
    crm.getInsights({ team: user.team }),
    Expense.find(match)
      .select('crmAccountId kappId crmMeetingId expenseGroupId meetingName instituteName type subCategory tripContext amount date policyTag userId')
      .lean(),
  ]);

  const filers = await User.find({ _id: { $in: [...new Set(expenses.map((e) => String(e.userId)))] } }).select('expenseBand').lean();
  const bandById = Object.fromEntries(filers.map((u) => [String(u._id), policy.bandFor(u)]));

  const accounts = {};
  const ensure = (id) => (accounts[id] = accounts[id] || {
    kapp_id: id, account: id, owner: null, stage: null, open_deals: 0, collected: 0, eos: 0,
    spend: 0, lines: 0, outOfPolicy: 0, meetingKeys: new Set(), travel: {},
  });
  const claimedByMeeting = {};
  let nonMeetingSpend = 0;
  for (const e of expenses) {
    if (e.crmMeetingId) claimedByMeeting[e.crmMeetingId] = (claimedByMeeting[e.crmMeetingId] || 0) + (e.amount || 0);
    const id = e.crmAccountId || e.kappId;
    if (!id) { nonMeetingSpend += e.amount || 0; continue; }
    const r = ensure(id);
    if (r.account === id) r.account = e.instituteName || id;
    r.spend += e.amount || 0;
    r.lines += 1;
    if (e.policyTag === 'out-of-policy') r.outOfPolicy += 1;
    const key = policy.meetingKey(e);
    if (!policy.isNonMeeting(e)) r.meetingKeys.add(key);
    if (policy.isIntracityTravel(e)) {
      const k = `${key}|${e.userId}`; // the cap is per person per meeting
      (r.travel[k] = r.travel[k] || { total: 0, cap: policy.perMeetingCap(bandById[String(e.userId)] || 'K4') }).total += e.amount || 0;
    }
  }

  // Outside the company view, only accounts these people spend on or own.
  const names = people && new Set(people.flatMap((p) => [fullName(p).toLowerCase(), String(p.email).toLowerCase()]));
  const mayShow = (a) => !names || accounts[a.kapp_id] ||
    names.has(String(a.owner_email || '').toLowerCase()) || names.has(String(a.owner || '').toLowerCase());
  for (const a of (crmRes.data.account_wise || []).filter(mayShow)) {
    Object.assign(ensure(a.kapp_id), {
      account: a.account || a.kapp_id, owner: a.owner, stage: a.stage,
      open_deals: a.open_deals || 0, collected: a.collected || 0, eos: a.eos || 0,
    });
  }

  const rows = Object.values(accounts).map(({ meetingKeys, travel, ...r }) => ({
    ...r,
    spend: policy.round(r.spend),
    meetings: meetingKeys.size,
    cost_per_meeting: meetingKeys.size ? Math.round(r.spend / meetingKeys.size) : 0,
    revenue_headroom: Math.max(0, r.eos - r.collected),
    roi: r.spend ? +(r.collected / r.spend).toFixed(1) : null,
    overCapMeetings: Object.values(travel).filter((t) => t.total > t.cap).length,
    breachRate: r.lines ? Math.round((r.outOfPolicy / r.lines) * 100) : 0,
  })).sort((a, b) => b.spend - a.spend);
  const total = (k) => policy.round(rows.reduce((s, r) => s + r[k], 0));

  return {
    crmOk: crmRes.ok,
    totals: {
      spend: total('spend'), nonMeetingSpend: policy.round(nonMeetingSpend),
      collected: total('collected'), meetings: total('meetings'), accounts: rows.length,
    },
    account_wise: rows,
    potential_accounts: rows.filter((r) => r.revenue_headroom > 0)
      .sort((a, b) => b.revenue_headroom - a.revenue_headroom).slice(0, 5)
      .map((r) => ({
        ...r,
        signal: r.spend === 0 ? 'Un-worked — no spend yet' : r.roi >= 100 ? 'High ROI — invest more' : 'Worth a visit',
      })),
    // Conducted meetings only, biggest overspend first.
    per_meeting: (crmRes.data.per_meeting || [])
      .filter((m) => m.stage === 'conducted' && claimedByMeeting[m.meeting_id])
      .map((m) => ({
        meeting_id: m.meeting_id, meeting_name: m.meeting_name, account: m.account, kapp_id: m.kapp_id,
        expected_total: m.expected_total || 0,
        claimed_total: policy.round(claimedByMeeting[m.meeting_id]),
        difference: policy.round(claimedByMeeting[m.meeting_id] - (m.expected_total || 0)),
      }))
      .sort((a, b) => b.difference - a.difference),
    topBreaches: rows.filter((r) => r.outOfPolicy || r.overCapMeetings)
      .sort((a, b) => b.outOfPolicy + b.overCapMeetings - (a.outOfPolicy + a.overCapMeetings)),
  };
}

module.exports = {
  MAX_ATTACHMENTS,
  getMeetingsForUser,
  createLine,
  updateLine,
  deleteLine,
  submitLines,
  listMineByMeeting,
  teamApprovals,
  decide,
  insights,
};
