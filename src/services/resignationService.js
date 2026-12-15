/**
 * Resignation (PRD Module 3), core flow:
 * submit → TL approve / reject / refer back → HR approve with the final last
 * working day / reject / refer back → In clearance. The employee can withdraw
 * while TL Pending or HR Pending. In clearance, TL and HR clear first, then IT
 * Admin (after collecting every asset with photos); that closes the exit and
 * sets the employee's status to Resigned.
 * Approvers get reminders on working days 4 and 5 (cron) and lose Meetings,
 * Tickets and Expenses from day 6 until they act (see getOverdueActions).
 */
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { default: httpStatus } = require('http-status');
const User = require('../models/userModel');
const Assets = require('../models/assetsModel');
const { uploadToAWS } = require('../utility/awsBlob');
const EmployeeExit = require('../models/employeeExitModel');
const employeeHistory = require('../models/employeeHistory');
const Resignation = require('../models/resignationModel');
const {
  RESIGNATION_STATUS: RS,
  COMMENT_TAGS,
  normalizeStatus,
  storedValues,
} = Resignation;
const teamViewService = require('./teamViewService');
const ApiError = require('../utility/ApiError');
const Helper = require('../utility/helper');
const logger = require('../config/logger');
const { workingDayDeadline, previousWorkingDay, sameDay } = require('../utility/workingDays');
const { noticePeriodDays } = require('../utility/employmentUtils');
const { getTeamEmailConfig, EMPLOYEE_STATUS } = require('../utility/constants');
const { verifyGoogleIdToken, isPasswordLoginEnabled } = require('../utility/googleAuth');
const assetRules = require('../utility/assetRules');

const OTP_EXPIRY_MINUTES = 10;
const OTP_RESEND_SECONDS = 30;
const OTP_MAX_ATTEMPTS = 5;
const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');

const HR_ROLES = ['hr', 'admin', 'subadmin'];
const IT_ROLES = ['IT'];
const EMAIL_RE = /^\S+@\S+\.\S+$/;

/** Used when a profile has no notice period yet. */
const RESIGNATION_NOTICE = { label: '30 days', days: 30 };

const OPEN = [RS.TL_PENDING, RS.HR_PENDING, RS.IN_CLEARANCE];
const OPEN_STORED = storedValues(...OPEN);
const NOT_HELD_ASSET_STATUSES = ['returned', 'cancelled'];

const escapeHtml = (s = '') =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const formatDate = (d) =>
  new Date(d).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

// Store dates as noon UTC so timezone shifts never move the calendar day.
const toDay = (value) => {
  const d = new Date(value);
  if (isNaN(d)) return null;
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0));
};

const addDays = (date, days) => {
  const d = toDay(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
};

const uniqueEmails = (list) => [
  ...new Set(list.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)),
];

const fullName = (u) => `${u?.firstName || ''} ${u?.lastName || ''}`.trim();

/** Fixed subject of the resignation email. */
const resignationSubject = (user) =>
  ['Resignation request', fullName(user), user?.employeeId].filter(Boolean).join(' - ');

const frontendUrl = (path) => `${(process.env.HRMS_FRONTEND_URL || '').replace(/\/$/, '')}${path}`;

const populateUser = [
  {
    path: 'userId',
    select:
      'firstName lastName email employeeId hireDate team status jobTitle role employmentType department teamLeadId subTeamLeadId',
    populate: [
      { path: 'department', select: 'name' },
      { path: 'teamLeadId', select: 'firstName lastName email' },
      { path: 'subTeamLeadId', select: 'firstName lastName email' },
    ],
  },
  { path: 'tlActionBy', select: 'firstName lastName' },
  { path: 'hrActionBy', select: 'firstName lastName' },
];

// ---------------------------------------------------------------- mail settings

const teamConfig = (team) => {
  try {
    return getTeamEmailConfig(team) || {};
  } catch (err) {
    logger.error(`Resignation email config error for team ${team}: ${err.message}`);
    return {};
  }
};

// HR mailbox of the team (HR_EMAIL_SD / HR_EMAIL_KAP), same as the other modules.
const getToEmail = (team, fallbackTeam) => {
  const to = teamConfig(team || fallbackTeam).HR_EMAIL;
  if (!to) {
    throw new ApiError(httpStatus.BAD_REQUEST, `No resignation mailbox configured for team ${team}.`);
  }
  return to;
};

// Admins CC'd on every resignation, for both SD and KAP: ADMIN_EMAILS_KAP.
const getAdminEmails = () => teamConfig('KAP').ADMIN_EMAILS || [];

/** Sends one email and returns its log entry. A failed send never undoes the action. */
const sendLogged = async ({ template, to, cc = [], subject, html, team }) => {
  const toList = uniqueEmails(to);
  const toSet = new Set(toList);
  const ccList = uniqueEmails(cc).filter((e) => !toSet.has(e));
  const entry = { template, to: toList, cc: ccList, at: new Date(), sent: false };
  try {
    if (!toList.length) throw new Error('No recipient');
    const info = await Helper.sendEmail({ receiverEmails: toList, cc: ccList, subject, message: html, team });
    if (!info) throw new Error('Email not sent (mail settings missing)');
    entry.sent = true;
  } catch (err) {
    entry.error = err?.message || 'Send failed';
    logger.error(`Resignation email ${template} failed: ${entry.error}`);
  }
  return entry;
};

const mailHtml = (lines, action) => `
  <div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
    ${lines.map((l) => `<p>${l}</p>`).join('')}
    ${
      action
        ? `<p><a href="${action.href}" style="display:inline-block;background:#16324F;color:#fff;padding:8px 16px;border-radius:6px;text-decoration:none;">${escapeHtml(action.label)}</a></p>`
        : ''
    }
    <p>Regards,<br/>HRMS</p>
  </div>`;

// ---------------------------------------------------------------- helpers

const log = (r, action, actor, detail) => {
  r.activity.push({ action, by: actor?.id || actor?._id, byName: actor ? fullName(actor) : '', detail, at: new Date() });
};

/** The notice period on the employee's profile (Create / Edit User). */
const noticeOf = (user) => {
  const plain = typeof user.toObject === 'function' ? user.toObject() : { ...user };
  teamViewService.attachTeamViewInfo([plain], new Map());
  const label = plain.teamView?.noticePeriod || RESIGNATION_NOTICE.label;
  return { label, days: noticePeriodDays(label) || RESIGNATION_NOTICE.days };
};

/** Employment status label (Probation, Intern, Full-time, Full-time head). */
const employmentStatusOf = (user) => {
  const plain = typeof user.toObject === 'function' ? user.toObject() : { ...user };
  teamViewService.attachTeamViewInfo([plain], new Map());
  return plain.teamView?.employmentStatus || '';
};

/** Return photo angles IT Admin takes for an asset type. */
// Same angles as everywhere else in the Assets module (PRD · Assets, section 9).
const photoSlots = (type) => assetRules.photoSlots(type);

/** Assets each employee holds now, keyed by user id. */
const getAssetsByUser = async (userIds) => {
  if (!userIds.length) return new Map();
  const rows = await Assets.find({
    assignee: { $in: userIds },
    status: { $nin: NOT_HELD_ASSET_STATUSES },
  })
    .populate('inventoryAsset', 'assetName assetType serialNumber')
    .select('assignee assetName assetType serialNumber assignedDate status inventoryAsset')
    .lean();
  const map = new Map();
  rows.forEach((a) => {
    const key = String(a.assignee);
    const inv = a.inventoryAsset || {};
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({
      id: String(a._id),
      name: inv.assetName || a.assetName || '',
      type: inv.assetType || a.assetType || '',
      serial: inv.serialNumber || a.serialNumber || '',
      assignedDate: a.assignedDate,
      status: a.status,
      photoSlots: photoSlots(inv.assetType || a.assetType),
    });
  });
  return map;
};

/** Plain objects with `assets` for each employee's current holdings. */
const withAssets = async (rows) => {
  const list = rows.map((r) => (typeof r.toJSON === 'function' ? r.toJSON() : r));
  const ids = [...new Set(list.map((r) => String(r.userId?._id || r.userId?.id || r.userId)).filter(Boolean))];
  const map = await getAssetsByUser(ids);
  list.forEach((r) => {
    const key = String(r.userId?._id || r.userId?.id || r.userId);
    r.assets = map.get(key) || [];
    // Records from before this flow: take the employment status from the profile.
    if (!r.employmentStatus && r.userId && typeof r.userId === 'object') {
      r.employmentStatus = employmentStatusOf(r.userId);
    }
    withClearanceInfo(r);
  });
  return list;
};

const isHr = (actor) => HR_ROLES.includes(actor?.role);

// Employees whose requests this TL / sub-TL may action.
const getReporteeIds = async (actor) => {
  const conditions = [{ teamLeadId: actor.id }];
  if (actor.role === 'subteamlead' && actor.canApproveAsSubTeamLead) {
    conditions.push({ subTeamLeadId: actor.id });
  }
  const users = await User.find({ $or: conditions }).select('_id');
  return users.map((u) => u._id);
};

const isApproverTl = async (actor, employeeId) => {
  if (!['teamlead', 'subteamlead'].includes(actor?.role)) return false;
  const ids = (await getReporteeIds(actor)).map(String);
  return ids.includes(String(employeeId));
};

const loadResignation = async (id) => {
  const r = await Resignation.findById(id);
  if (!r) throw new ApiError(httpStatus.NOT_FOUND, 'Resignation not found.');
  return r;
};

const canView = async (actor, r) => {
  const ownerId = String(r.userId?._id || r.userId);
  if (ownerId === String(actor.id)) return true;
  if (isHr(actor) || IT_ROLES.includes(actor?.role)) return true;
  return isApproverTl(actor, ownerId);
};

/**
 * The employee becomes "resigned" (login stops) when IT Admin clearance, the
 * last one, is approved: see approveClearance. Until then they stay active.
 */
const markResigned = async (r, actor) => {
  const user = await User.findById(r.userId?._id || r.userId).select('status');
  if (!user || user.status === EMPLOYEE_STATUS.RESIGNED) return;
  const previous = user.status;
  // updateOne: legacy user documents may not pass every current validator.
  await User.updateOne({ _id: user._id }, { $set: { status: EMPLOYEE_STATUS.RESIGNED } });
  await employeeHistory.create({
    employeeId: user._id,
    entity: 'status',
    previous: previous || null,
    changed: EMPLOYEE_STATUS.RESIGNED,
    changedBy: actor.id,
    actionAt: new Date(),
    effectiveAt: new Date(),
  });
  log(r, 'Employee status set to Resigned', actor, 'Login stopped');
};

// ---------------------------------------------------------------- employee

// The Resignation module opens only after the user confirms it is really them:
// with their HRMS password (while password login is on) or by signing in to
// Google again with the same email.
const verifyPassword = async (userId, password) => {
  if (!isPasswordLoginEnabled()) return false;
  const user = await User.findById(userId).select('+password');
  if (!user || !password || !user.password) return false;
  return bcrypt.compare(password, user.password);
};

const verifyGoogleIdentity = async (userId, credential) => {
  const email = await verifyGoogleIdToken(credential);
  const user = await User.findById(userId).select('email');
  return Boolean(user && String(user.email || '').toLowerCase() === email);
};

const getApplyConfig = async (userId, team) => {
  const user = await User.findById(userId)
    .populate('teamLeadId', 'firstName lastName email')
    .populate('subTeamLeadId', 'email');
  if (!user) throw new ApiError(httpStatus.NOT_FOUND, 'User not found.');
  const notice = noticeOf(user);

  const active = await Resignation.findOne({ userId, status: { $in: OPEN_STORED } }).select('status');
  const assetsCount = await Assets.countDocuments({
    assignee: user._id,
    status: { $nin: NOT_HELD_ASSET_STATUSES },
  });

  return {
    to: getToEmail(team, user.team),
    // The employee's own official email is always CC'd; their personal email
    // (from the form) is added on submit.
    cc: uniqueEmails([user.email, user.teamLeadId?.email, user.subTeamLeadId?.email, ...getAdminEmails()]),
    officialEmail: user.email || '',
    subject: resignationSubject(user),
    personalEmail: user.personalEmail || '',
    hasActiveRequest: !!active,
    activeStatus: active ? normalizeStatus(active.status) : null,
    employmentStatus: employmentStatusOf(user),
    noticePeriod: notice.label,
    noticeDays: notice.days,
    tentativeLastWorkingDay: addDays(new Date(), notice.days),
    teamLead: user.teamLeadId ? fullName(user.teamLeadId) : '',
    assetsCount,
  };
};

// Active users of the same team, for the CC picker.
const getCcUsers = async (actor) => {
  const users = await User.find({
    team: actor.team,
    isDeleted: { $ne: true },
    _id: { $ne: actor.id },
    status: { $nin: [EMPLOYEE_STATUS.RESIGNED, EMPLOYEE_STATUS.TERMINATED, EMPLOYEE_STATUS.ABSCONDED] },
  })
    .select('firstName lastName email employeeId')
    .sort({ firstName: 1, lastName: 1 })
    .lean();
  return users.map((u) => ({
    id: String(u._id),
    name: fullName(u),
    email: u.email,
    employeeId: u.employeeId || '',
  }));
};

// Emails a 4-digit OTP to the employee; it must be entered to submit the resignation.
const sendApplyOtp = async (actor) => {
  const user = await User.findById(actor.id).select(
    '+resignationOtp +resignationOtpExpires +resignationOtpAttempts email team'
  );
  if (!user) throw new ApiError(httpStatus.NOT_FOUND, 'User not found.');

  if (user.resignationOtpExpires) {
    const sentAt = user.resignationOtpExpires.getTime() - OTP_EXPIRY_MINUTES * 60 * 1000;
    const wait = Math.ceil((sentAt + OTP_RESEND_SECONDS * 1000 - Date.now()) / 1000);
    if (wait > 0) {
      throw new ApiError(httpStatus.TOO_MANY_REQUESTS, `Please wait ${wait}s before requesting another OTP.`);
    }
  }

  const otp = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  user.resignationOtp = hashOtp(otp);
  user.resignationOtpExpires = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
  user.resignationOtpAttempts = 0;
  await user.save();

  const html = `
    <div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
      <p>Use this OTP to submit your resignation in HRMS:</p>
      <p style="font-size: 28px; letter-spacing: 8px; font-weight: bold;">${otp}</p>
      <p>It is valid for ${OTP_EXPIRY_MINUTES} minutes. If you did not request this, ignore this email.</p>
    </div>`;
  try {
    await Helper.sendEmail({
      receiverEmails: [user.email],
      subject: Helper.withEmployeeTag('HRMS Resignation OTP', actor),
      message: html,
      team: actor.team,
    });
  } catch (err) {
    logger.error(`Resignation OTP email failed for ${user.id}: ${err?.message}`);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not send the OTP email. Try again.');
  }
  return { expiresInMinutes: OTP_EXPIRY_MINUTES };
};

const consumeApplyOtp = async (userId, otp) => {
  const user = await User.findById(userId).select(
    '+resignationOtp +resignationOtpExpires +resignationOtpAttempts'
  );
  if (!user?.resignationOtp || !user.resignationOtpExpires || user.resignationOtpExpires < new Date()) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'OTP expired. Please request a new one.');
  }
  if ((user.resignationOtpAttempts || 0) >= OTP_MAX_ATTEMPTS) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Too many wrong attempts. Please request a new OTP.');
  }
  if (user.resignationOtp !== hashOtp(otp)) {
    user.resignationOtpAttempts = (user.resignationOtpAttempts || 0) + 1;
    await user.save();
    throw new ApiError(httpStatus.BAD_REQUEST, 'Incorrect OTP.');
  }
  user.resignationOtp = undefined;
  user.resignationOtpExpires = undefined;
  user.resignationOtpAttempts = 0;
  await user.save();
};

const applyResignation = async (actor, payload) => {
  const { emailBody, personalEmail, extraCc = [], otp } = payload;

  const cfg = await getApplyConfig(actor.id, actor.team);
  if (cfg.hasActiveRequest) {
    throw new ApiError(
      httpStatus.CONFLICT,
      'You already have an open resignation. Withdraw it first if you want to submit again.'
    );
  }
  if (!EMAIL_RE.test(String(personalEmail || ''))) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Enter a valid email.');
  }

  const extra = uniqueEmails(extraCc);
  const bad = extra.find((e) => !EMAIL_RE.test(e));
  if (bad) throw new ApiError(httpStatus.BAD_REQUEST, `Invalid CC email: ${bad}`);
  if (extra.length) {
    const allowed = new Set((await getCcUsers(actor)).map((u) => u.email.toLowerCase()));
    const outside = extra.find((e) => !allowed.has(e));
    if (outside) throw new ApiError(httpStatus.BAD_REQUEST, `${outside} is not a user of your team.`);
  }

  await consumeApplyOtp(actor.id, otp);

  const user = await User.findById(actor.id).populate('department', 'name');
  const submittedAt = new Date();
  const notice = noticeOf(user);
  const tentative = addDays(submittedAt, notice.days);
  // CC: TL, sub TL, admins, the employee's official and personal email, extras.
  // Subject is fixed: "Resignation request - {Emp name} - {Emp code}".
  const subjectLine = resignationSubject(user);
  const cc = uniqueEmails([...cfg.cc, personalEmail, ...extra]).filter((e) => e !== cfg.to.toLowerCase());

  const resignation = new Resignation({
    userId: user.id,
    team: user.team,
    emailSubject: subjectLine,
    to: [cfg.to],
    cc,
    emailBody: emailBody.trim(),
    personalEmail,
    employmentStatus: cfg.employmentStatus,
    noticePeriod: notice.label,
    noticeDays: notice.days,
    tentativeLastWorkingDay: tentative,
    tlDueAt: await workingDayDeadline(submittedAt, 5),
  });
  log(resignation, 'Submitted', user, `Tentative last working day ${formatDate(tentative)}`);

  // The employee's own letter, with the details HR and the TL need.
  const name = fullName(user);
  const html = `
    <div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
      <p style="white-space: pre-wrap;">${escapeHtml(emailBody.trim())}</p>
      <p>
        Notice period: <strong>${escapeHtml(notice.label)}</strong>${cfg.employmentStatus ? ` (${escapeHtml(cfg.employmentStatus)})` : ''}<br/>
        Tentative last working day: <strong>${formatDate(tentative)}</strong><br/>
        Personal email: <strong>${escapeHtml(personalEmail)}</strong><br/>
        Company assets held: ${cfg.assetsCount}
      </p>
      <hr style="border:none;border-top:1px solid #ddd;margin:16px 0;" />
      <p style="color:#666;font-size:12px;">
        Submitted via HRMS by ${escapeHtml(name)}${user.employeeId ? ` (${escapeHtml(user.employeeId)})` : ''} &lt;${escapeHtml(user.email)}&gt;
      </p>
    </div>`;

  const messageId = `<resignation-${resignation.id}@hrms>`;
  const entry = { template: 'E1', to: [cfg.to], cc, at: new Date(), sent: false };
  try {
    const info = await Helper.sendEmail({
      receiverEmails: [cfg.to],
      cc,
      subject: subjectLine,
      message: html,
      team: user.team,
      messageId,
    });
    if (!info) throw new Error('Email not sent (mail settings missing)');
    entry.sent = true;
    resignation.mailMessageId = messageId;
    resignation.emailSent = true;
  } catch (err) {
    entry.error = err?.message || 'Send failed';
    logger.error(`Resignation email failed for ${user.id}: ${entry.error}`);
  }
  resignation.emails.push(entry);
  await resignation.save();
  logger.info(`Resignation ${resignation.id} submitted by ${user.id}`);
  return resignation;
};

const withdraw = async (actor, id, reason) => {
  if (!String(reason || '').trim()) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Add a reason for withdrawing.');
  }
  const r = await loadResignation(id);
  if (String(r.userId) !== String(actor.id)) {
    throw new ApiError(httpStatus.FORBIDDEN, 'You can withdraw only your own resignation.');
  }
  const status = normalizeStatus(r.status);
  if (![RS.TL_PENDING, RS.HR_PENDING].includes(status)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      status === RS.IN_CLEARANCE || status === RS.CLOSED
        ? 'Clearance has started, so the resignation can’t be withdrawn.'
        : 'This resignation can’t be withdrawn.'
    );
  }
  r.status = RS.WITHDRAWN;
  r.withdrawnAt = new Date();
  r.withdrawReason = String(reason).trim();
  await r.populate(populateUser);
  const employee = r.userId;
  log(r, 'Withdrawn', employee, `Reason: ${r.withdrawReason}`);

  // E9: TL and HR, CC the employee.
  const cfg = teamConfig(r.team);
  const tl = employee.teamLeadId;
  r.emails.push(
    await sendLogged({
      template: 'E9',
      to: [tl?.email, cfg.HR_EMAIL],
      cc: [employee.email],
      subject: Helper.withEmployeeTag('Resignation withdrawn', employee),
      html: mailHtml([
        `Hi ${escapeHtml(tl ? fullName(tl) : 'Team')} and HR,`,
        `${escapeHtml(fullName(employee))} has withdrawn their resignation submitted on ${formatDate(r.createdAt)}. No action is needed.`,
        `Reason: ${escapeHtml(r.withdrawReason)}`,
      ]),
      team: r.team,
    })
  );
  await r.save();
  logger.info(`Resignation ${r.id} withdrawn by ${actor.id}`);
  return r;
};

// ---------------------------------------------------------------- lists

const getMine = async (userId) => {
  const rows = await Resignation.find({ userId }).sort({ createdAt: -1 }).populate(populateUser);
  return withAssets(rows);
};

const getForTl = async (actor) => {
  const ids = await getReporteeIds(actor);
  const rows = await Resignation.find({ userId: { $in: ids } })
    .sort({ createdAt: -1 })
    .populate(populateUser);
  return withAssets(rows);
};

/** HR Approvals: everything waiting for HR. */
const getForHr = async () => {
  const rows = await Resignation.find({ status: { $in: storedValues(RS.HR_PENDING) } })
    .sort({ hrDueAt: 1, createdAt: 1 })
    .populate(populateUser);
  return withAssets(rows);
};

/** All Exits: every resignation, termination and absconding. */
const getAllExits = async () => {
  const [resignations, exits] = await Promise.all([
    // Records from the very first resignation module have no userId: skip them.
    Resignation.find({ userId: { $exists: true } }).sort({ createdAt: -1 }).populate(populateUser),
    EmployeeExit.find({})
      .sort({ createdAt: -1 })
      .populate({
        path: 'userId',
        select: 'firstName lastName employeeId teamLeadId department',
        populate: [
          { path: 'teamLeadId', select: 'firstName lastName' },
          { path: 'department', select: 'name' },
        ],
      })
      .populate('markedBy', 'firstName lastName')
      .lean(),
  ]);
  const res = (await withAssets(resignations)).map((r) => ({
    id: r._id || r.id,
    kind: 'resignation',
    exitType: 'Resigned',
    employee: r.userId,
    teamLead: r.userId?.teamLeadId ? fullName(r.userId.teamLeadId) : '',
    department: r.userId?.department?.name || '',
    startedAt: r.createdAt,
    status: r.status,
    tentativeLastWorkingDay: r.tentativeLastWorkingDay,
    lastWorkingDay: r.lastWorkingDay,
    assetsPending: (r.assets || []).length,
    clearedCount: r.clearedCount,
  }));
  const other = exits.map((e) => ({
    id: e._id,
    kind: 'exit',
    exitType: e.type === 'terminated' ? 'Terminated' : 'Absconding',
    employee: e.userId,
    teamLead: e.userId?.teamLeadId ? fullName(e.userId.teamLeadId) : '',
    department: e.userId?.department?.name || '',
    startedAt: e.markedAt || e.createdAt,
    status: e.type === 'terminated' ? 'Terminated' : 'Absconding',
    reason: e.reason,
    lastWorkingDay: e.lastWorkingDay || e.lastDayAttended,
    markedBy: e.markedBy ? fullName(e.markedBy) : '',
  }));
  return [...res, ...other].sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
};

const getById = async (actor, id) => {
  const r = await Resignation.findById(id).populate(populateUser);
  if (!r) throw new ApiError(httpStatus.NOT_FOUND, 'Resignation not found.');
  if (!(await canView(actor, r))) throw new ApiError(httpStatus.FORBIDDEN, 'You cannot view this resignation.');
  const [row] = await withAssets([r]);
  const ownerId = String(r.userId?._id);
  row.canTlAct = normalizeStatus(r.status) === RS.TL_PENDING && (await isApproverTl(actor, ownerId));
  row.canHrAct = normalizeStatus(r.status) === RS.HR_PENDING && isHr(actor);
  row.canChangeLastWorkingDay = isHr(actor) && normalizeStatus(r.status) === RS.IN_CLEARANCE;
  row.canComment = ownerId !== String(actor.id) && (await canView(actor, r));
  row.canWithdraw = ownerId === String(actor.id) && [RS.TL_PENDING, RS.HR_PENDING].includes(normalizeStatus(r.status));
  // Clearance: which items this person owns and can still approve.
  const inClearance = normalizeStatus(r.status) === RS.IN_CLEARANCE;
  row.clearanceItems = CLEARANCES;
  row.canClear = {};
  for (const c of CLEARANCES) {
    row.canClear[c.key] = inClearance && !r.clearance?.[c.key]?.cleared && (await canClear(actor, r, c.key));
  }
  row.canCollect = inClearance && !r.clearance?.it?.cleared && IT_ROLES.includes(actor?.role);
  return row;
};

// ---------------------------------------------------------------- TL and HR actions

const addApprovalComment = (r, actor, comment) => {
  if (!comment?.trim()) return;
  r.comments.push({
    by: actor.id,
    byName: fullName(actor),
    byRole: actor.role,
    tag: 'Approval',
    text: comment.trim(),
  });
};

/** Reject or refer back (retained), at either step. */
const decline = async (r, actor, step, action, note) => {
  if (!note?.trim()) throw new ApiError(httpStatus.BAD_REQUEST, 'Add a note for the employee.');
  const retained = action === 'retain';
  r.status = retained ? RS.RETAINED : RS.REJECTED;
  r.decision = { step, note: note.trim(), byName: fullName(actor), at: new Date() };
  log(r, retained ? `Referred back by ${step} (retained)` : `Rejected by ${step}`, actor, note.trim());

  const employee = r.userId;
  const cfg = teamConfig(r.team);
  const tl = employee.teamLeadId;
  const by = fullName(actor);
  r.emails.push(
    await sendLogged(
      retained
        ? {
            template: 'E6',
            to: [employee.email],
            cc: [tl?.email, cfg.HR_EMAIL],
            subject: Helper.withEmployeeTag('Your resignation has been referred back', employee),
            html: mailHtml([
              `Hi ${escapeHtml(fullName(employee))},`,
              `Following your conversation with ${escapeHtml(by)}, your resignation has been referred back and you’ll continue with us.`,
              `Note: ${escapeHtml(note.trim())}`,
            ]),
            team: r.team,
          }
        : {
            template: 'E7',
            to: [employee.email],
            cc: [tl?.email, cfg.HR_EMAIL],
            subject: Helper.withEmployeeTag('Update on your resignation', employee),
            html: mailHtml([
              `Hi ${escapeHtml(fullName(employee))},`,
              `Your resignation submitted on ${formatDate(r.createdAt)} wasn’t accepted by ${escapeHtml(by)}.`,
              `Reason: ${escapeHtml(note.trim())}`,
              `Please speak with ${escapeHtml(by)}. You can submit a new resignation from the HRMS if needed.`,
            ]),
            team: r.team,
          }
    )
  );
};

const tlAction = async (actor, id, { action, note, comment }) => {
  const r = await loadResignation(id);
  if (normalizeStatus(r.status) !== RS.TL_PENDING) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'This request is not pending TL action.');
  }
  if (!(await isApproverTl(actor, r.userId))) {
    throw new ApiError(httpStatus.FORBIDDEN, 'You cannot action this request.');
  }
  await r.populate(populateUser);
  r.tlActionBy = actor.id;
  r.tlActionAt = new Date();
  noteBlockLifted(r, 'tl', actor);

  if (action === 'approve') {
    addApprovalComment(r, actor, comment);
    r.status = RS.HR_PENDING;
    // HR's clock starts from zero.
    r.hrDueAt = await workingDayDeadline(r.tlActionAt, 5);
    log(r, 'Approved by TL', actor, comment?.trim() || undefined);

    // E4: HR, CC the TL.
    const employee = r.userId;
    const cfg = teamConfig(r.team);
    const assets = (await getAssetsByUser([employee._id])).get(String(employee._id)) || [];
    r.emails.push(
      await sendLogged({
        template: 'E4',
        to: [cfg.HR_EMAIL],
        cc: [actor.email],
        subject: Helper.withEmployeeTag('Resignation waiting for HR', employee),
        html: mailHtml(
          [
            'Hi HR,',
            `${escapeHtml(fullName(actor))} approved ${escapeHtml(fullName(employee))}’s resignation on ${formatDate(r.tlActionAt)}. Please approve it and set the final last working day by <strong>${formatDate(r.hrDueAt)}</strong>.`,
            `Tentative last working day: ${formatDate(r.tentativeLastWorkingDay || r.requestedLastWorkingDay)}<br/>Company assets held: ${assets.length}`,
          ],
          { label: 'Take action', href: frontendUrl('/resignation') }
        ),
        team: r.team,
      })
    );
  } else if (action === 'reject' || action === 'retain') {
    await decline(r, actor, 'TL', action, note);
  } else {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid action.');
  }
  await r.save();
  logger.info(`Resignation ${r.id}: TL ${action} by ${actor.id}`);
  return r;
};

const hrAction = async (actor, id, { action, lastWorkingDay, note, comment }) => {
  const r = await loadResignation(id);
  if (normalizeStatus(r.status) !== RS.HR_PENDING) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'This request is not pending HR action.');
  }
  await r.populate(populateUser);
  r.hrActionBy = actor.id;
  r.hrActionAt = new Date();
  noteBlockLifted(r, 'hr', actor);

  if (action === 'approve') {
    const lwd = toDay(lastWorkingDay);
    if (!lwd) throw new ApiError(httpStatus.BAD_REQUEST, 'Set the final last working day.');
    addApprovalComment(r, actor, comment);
    if (!r.tentativeLastWorkingDay) {
      r.tentativeLastWorkingDay = r.requestedLastWorkingDay || r.lastWorkingDay;
    }
    r.lastWorkingDay = lwd;
    r.status = RS.IN_CLEARANCE;
    r.clearanceStartedAt = new Date();
    log(r, 'Approved by HR', actor, `Final last working day ${formatDate(lwd)}`);
    log(r, 'Clearance started', null, 'TL, HR and IT Admin');

    // E5: employee, CC TL and admins.
    const employee = r.userId;
    const tl = employee.teamLeadId;
    r.emails.push(
      await sendLogged({
        template: 'E5',
        to: [employee.email],
        cc: [tl?.email, ...(teamConfig(r.team).ADMIN_EMAILS || [])],
        subject: Helper.withEmployeeTag('Resignation approved', employee),
        html: mailHtml([
          `Hi ${escapeHtml(fullName(employee))},`,
          `Your resignation has been approved. Your last working day will be <strong>${formatDate(lwd)}</strong>.`,
          `Before then, please complete your knowledge transfer with ${escapeHtml(tl ? fullName(tl) : 'your TL')} and return your company assets to IT Admin. You can track each step under Resignation in the HRMS.`,
        ]),
        team: r.team,
      })
    );
  } else if (action === 'reject' || action === 'retain') {
    await decline(r, actor, 'HR', action, note);
  } else {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid action.');
  }
  await r.save();
  logger.info(`Resignation ${r.id}: HR ${action} by ${actor.id}`);
  return r;
};

/** HR changes the final last working day after approval (E8). */
const changeLastWorkingDay = async (actor, id, { lastWorkingDay }) => {
  const r = await loadResignation(id);
  if (normalizeStatus(r.status) !== RS.IN_CLEARANCE) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'The last working day can be changed only after HR approval.');
  }
  const lwd = toDay(lastWorkingDay);
  if (!lwd) throw new ApiError(httpStatus.BAD_REQUEST, 'Set the final last working day.');
  const previous = r.lastWorkingDay;
  if (previous && toDay(previous).getTime() === lwd.getTime()) return r;

  await r.populate(populateUser);
  r.lastWorkingDay = lwd;
  r.lastWorkingDayHistory.push({ from: previous, to: lwd, by: actor.id, byName: fullName(actor) });
  log(r, 'Final last working day changed', actor, `${previous ? formatDate(previous) : '—'} → ${formatDate(lwd)}`);

  const employee = r.userId;
  r.emails.push(
    await sendLogged({
      template: 'E8',
      to: [employee.email],
      cc: [employee.teamLeadId?.email, ...(teamConfig(r.team).ADMIN_EMAILS || [])],
      subject: Helper.withEmployeeTag('Last working day updated', employee),
      html: mailHtml([
        `Hi ${escapeHtml(fullName(employee))},`,
        `Your last working day has been changed from ${previous ? formatDate(previous) : '—'} to <strong>${formatDate(lwd)}</strong>.`,
      ]),
      team: r.team,
    })
  );
  await r.save();
  logger.info(`Resignation ${r.id}: last working day changed by ${actor.id}`);
  return r;
};

const addComment = async (actor, id, { tag, about, text }) => {
  const r = await loadResignation(id);
  if (String(r.userId) === String(actor.id) || !(await canView(actor, r))) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Only the TL, HR and IT Admin can comment.');
  }
  const safeTag = COMMENT_TAGS.includes(tag) ? tag : 'General';
  r.comments.push({
    by: actor.id,
    byName: fullName(actor),
    byRole: actor.role,
    tag: safeTag,
    about: safeTag === 'Asset' ? about : undefined,
    text: text.trim(),
  });
  log(r, 'Comment added', actor, safeTag === 'Asset' && about ? `${safeTag} · ${about}` : safeTag);
  await r.save();
  return r;
};

// ---------------------------------------------------------------- clearance (NOC)

/** The 3 clearances. They run in parallel, in any order; there is no reject. */
const CLEARANCES = [
  { key: 'tl', label: 'TL clearance', confirms: 'Knowledge transfer is done' },
  { key: 'hr', label: 'HR clearance', confirms: 'All HR formalities are done' },
  { key: 'it', label: 'IT Admin clearance', confirms: 'All company assets are collected (from HRMS records)' },
];
const CLEARANCE_KEYS = CLEARANCES.map((c) => c.key);
const RETURN_PHOTO_FOLDER = 'hrms-asset-returns/';

const clearedCount = (r) => CLEARANCES.filter((c) => r?.clearance?.[c.key]?.cleared).length;

const photoUrl = (p) => {
  if (!p || /^https?:\/\//i.test(p)) return p || '';
  const base = (process.env.IMAGE_BASE_URL || process.env.AWS_S3_BASE_URL || '').replace(/\/$/, '');
  return base ? `${base}/${String(p).replace(/^\//, '')}` : p;
};

/** Adds clearedCount and photo URLs to a plain resignation. */
const withClearanceInfo = (row) => {
  row.clearedCount = clearedCount(row);
  (row.assetReturns || []).forEach((a) => {
    a.photos = (a.photos || []).map((p) => ({ ...p, url: photoUrl(p.path) }));
  });
  return row;
};

/** IT Admin clearance opens only once TL and HR clearance are both done. */
const itClearanceOpen = (r) => !!(r?.clearance?.tl?.cleared && r?.clearance?.hr?.cleared);

/** Who may approve one clearance. */
const canClear = async (actor, r, key) => {
  if (key === 'tl') return isApproverTl(actor, String(r.userId?._id || r.userId));
  if (key === 'hr') return isHr(actor);
  // IT Admin clears last (on the last working day), after TL and HR.
  if (key === 'it') return IT_ROLES.includes(actor?.role) && itClearanceOpen(r);
  return false;
};

/** Clearance (NOC) tab: everyone in clearance (and closed) the actor owns a clearance for. */
const getClearanceList = async (actor) => {
  const filter = { status: { $in: storedValues(RS.IN_CLEARANCE, RS.CLOSED) }, userId: { $exists: true } };
  if (!isHr(actor) && !IT_ROLES.includes(actor?.role)) {
    filter.userId = { $in: await getReporteeIds(actor) };
  }
  const rows = await Resignation.find(filter)
    .sort({ clearanceStartedAt: -1, hrActionAt: -1 })
    .populate(populateUser);
  const list = (await withAssets(rows)).map(withClearanceInfo);
  // Open ones first.
  return list.sort((a, b) => (a.status === RS.CLOSED) - (b.status === RS.CLOSED));
};

/** Approve one clearance. When the last one is cleared, the exit is Closed and E10 goes out. */
const approveClearance = async (actor, id, key) => {
  const item = CLEARANCES.find((c) => c.key === key);
  if (!item) throw new ApiError(httpStatus.BAD_REQUEST, 'Unknown clearance.');
  const r = await loadResignation(id);
  if (normalizeStatus(r.status) !== RS.IN_CLEARANCE) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'This resignation is not in clearance.');
  }
  if (r.clearance?.[key]?.cleared) {
    throw new ApiError(httpStatus.BAD_REQUEST, `${item.label} is already cleared.`);
  }
  if (key === 'it' && !itClearanceOpen(r)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'IT Admin clearance comes last: TL and HR clearance must be done first.'
    );
  }
  if (!(await canClear(actor, r, key))) {
    throw new ApiError(httpStatus.FORBIDDEN, `Only the owner can approve ${item.label.toLowerCase()}.`);
  }
  if (key === 'it') {
    const ownerId = String(r.userId?._id || r.userId);
    const held = (await getAssetsByUser([ownerId])).get(ownerId) || [];
    if (held.length) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Collect every asset with photos before approving IT Admin clearance.'
      );
    }
  }

  r.set(`clearance.${key}`, { cleared: true, by: actor.id, byName: fullName(actor), at: new Date() });
  log(r, `${item.label} cleared`, actor);

  if (CLEARANCE_KEYS.every((k) => r.clearance?.[k]?.cleared)) {
    r.status = RS.CLOSED;
    r.closedAt = new Date();
    log(r, 'Clearance complete', null, 'Exit closed');
    // The employee's status becomes Resigned now, and their login stops.
    await markResigned(r, actor);
    await r.populate(populateUser);
    const employee = r.userId;
    // E10: the employee's personal email and HR, CC TL and admins.
    r.emails.push(
      await sendLogged({
        template: 'E10',
        to: [r.personalEmail || employee.email, teamConfig(r.team).HR_EMAIL],
        cc: [employee.teamLeadId?.email, ...(teamConfig(r.team).ADMIN_EMAILS || [])],
        subject: Helper.withEmployeeTag('Clearance completed', employee),
        html: mailHtml([
          `Dear ${escapeHtml(fullName(employee))},`,
          'This is to confirm that your exit clearance is complete. All teams have confirmed there are no pending formalities from your side.',
          'Your Full &amp; Final settlement will now be processed as per company policy.',
          'For any questions, please contact HR.',
        ]),
        team: r.team,
      })
    );
  }
  await r.save();
  logger.info(`Resignation ${r.id}: ${key} clearance by ${actor.id}`);
  return r;
};

/**
 * IT Admin collects one asset: a return photo for every required angle,
 * condition and a note (required when Damaged). The asset goes back to spare.
 */
const collectAsset = async (actor, id, assetId, { condition, note }, files = []) => {
  const r = await loadResignation(id);
  if (normalizeStatus(r.status) !== RS.IN_CLEARANCE) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Assets are collected only while the resignation is in clearance.');
  }
  if (r.clearance?.it?.cleared) throw new ApiError(httpStatus.BAD_REQUEST, 'IT Admin clearance is already done.');
  if (!['Good', 'Damaged'].includes(condition)) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Choose the condition: Good or Damaged.');
  }
  const cleanNote = String(note || '').trim().slice(0, 1000);
  if (condition === 'Damaged' && !cleanNote) throw new ApiError(httpStatus.BAD_REQUEST, 'Describe the damage.');

  const asset = await Assets.findOne({
    _id: assetId,
    assignee: r.userId,
    status: { $nin: NOT_HELD_ASSET_STATUSES },
  }).populate('inventoryAsset', 'assetName assetType serialNumber');
  if (!asset) throw new ApiError(httpStatus.NOT_FOUND, 'This asset is not with the employee.');
  const inv = asset.inventoryAsset || {};
  const name = inv.assetName || asset.assetName || 'Asset';
  const type = inv.assetType || asset.assetType || '';
  const serial = inv.serialNumber || asset.serialNumber || '';

  // One image per required angle, sent under the angle's name.
  const slots = photoSlots(type);
  const byField = new Map((files || []).map((f) => [f.fieldname, f]));
  const missing = slots.filter((s) => !byField.has(s));
  if (missing.length) {
    throw new ApiError(httpStatus.BAD_REQUEST, `Add the return photo for: ${missing.join(', ')}.`);
  }
  const notImage = slots.find((s) => !String(byField.get(s).mimetype || '').startsWith('image/'));
  if (notImage) throw new ApiError(httpStatus.BAD_REQUEST, `The ${notImage} photo must be an image.`);

  const photos = [];
  for (const label of slots) {
    const f = byField.get(label);
    const path = await uploadToAWS(f.buffer, `${label}-${f.originalname || 'photo.jpg'}`, RETURN_PHOTO_FOLDER);
    photos.push({ label, path });
  }

  const now = new Date();
  await Assets.updateOne(
    { _id: asset._id },
    {
      $set: {
        status: 'returned',
        returnDate: now,
        returnReason: `Collected during exit clearance (${condition})${cleanNote ? `: ${cleanNote}` : ''}`.slice(0, 1000),
        updatedBy: actor.id,
      },
    }
  );
  if (asset.inventoryAsset?._id) {
    // Assets module: the asset is spare again and its history keeps the return photos.
    // eslint-disable-next-line global-require
    await require('./assetMgmtService').recordClearanceReturn(actor, asset.inventoryAsset._id, {
      photos,
      condition,
      note: cleanNote,
    });
  }

  r.assetReturns.push({
    asset: asset._id,
    name,
    type,
    serial,
    photos,
    condition,
    note: cleanNote || undefined,
    by: actor.id,
    byName: fullName(actor),
    at: now,
  });
  log(r, 'Asset collected', actor, `${name}${serial ? ` (${serial})` : ''} · ${condition}`);
  if (condition === 'Damaged') {
    r.comments.push({
      by: actor.id,
      byName: fullName(actor),
      byRole: actor.role,
      tag: 'Asset',
      about: name,
      text: cleanNote,
    });
  }
  await r.save();
  logger.info(`Resignation ${r.id}: asset ${asset.id} collected by ${actor.id}`);
  return r;
};

// ---------------------------------------------------------------- reminders and access block

/** Features closed to an approver with an overdue resignation approval. */
const BLOCKED_FEATURES = ['Meetings', 'Tickets', 'Expenses'];
const BLOCK_MESSAGE =
  'Meetings, Tickets and Expenses are blocked. You have overdue actions. Access comes back as soon as you complete them.';

/** The two approval steps: who acts, and when they are due. */
const STEPS = [
  { key: 'tl', status: RS.TL_PENDING, due: 'tlDueAt', label: 'TL approval' },
  { key: 'hr', status: RS.HR_PENDING, due: 'hrDueAt', label: 'HR approval' },
];

/**
 * Approvals this person has let pass the deadline (end of working day 5).
 * TL / sub-TL: their team's TL Pending requests. HR (role hr): HR Pending
 * requests of their team. Admin and subadmin are never blocked.
 */
const getOverdueActions = async (actor) => {
  if (!actor) return [];
  const now = new Date();
  const queries = [];
  if (['teamlead', 'subteamlead'].includes(actor.role)) {
    const ids = await getReporteeIds(actor);
    if (ids.length) {
      queries.push({ status: { $in: storedValues(RS.TL_PENDING) }, tlDueAt: { $lt: now }, userId: { $in: ids } });
    }
  }
  if (actor.role === 'hr') {
    const q = { status: { $in: storedValues(RS.HR_PENDING) }, hrDueAt: { $lt: now } };
    if (actor.team) q.team = actor.team;
    queries.push(q);
  }
  if (!queries.length) return [];

  const rows = await Resignation.find(queries.length === 1 ? queries[0] : { $or: queries })
    .select('userId status tlDueAt hrDueAt')
    .populate('userId', 'firstName lastName employeeId')
    .lean();
  return rows
    .map((r) => {
      const step = STEPS.find((s) => s.status === normalizeStatus(r.status));
      return {
        id: String(r._id),
        what: step?.label || 'Approval',
        tab: step?.key === 'hr' ? 'hr' : 'tl',
        employee: {
          name: fullName(r.userId),
          employeeId: r.userId?.employeeId || '',
        },
        dueAt: r[step?.due],
      };
    })
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
};

/** For the HRMS strip and blocked screens. */
const getPendingActions = async (actor) => {
  // Role admin (Super Admin) is never blocked: Meetings, Tickets and Expenses stay open.
  if (actor?.role === 'admin') {
    return { blocked: false, features: BLOCKED_FEATURES, count: 0, items: [] };
  }
  const resignationItems = (await getOverdueActions(actor)).map((it) => ({ ...it, module: 'resignation' }));
  // Assets module: overdue monthly verification, or Shivam's overdue approvals.
  // eslint-disable-next-line global-require
  const assetItems = await require('./assetMgmtService').getBlockItems(actor);
  const items = [...resignationItems, ...assetItems];
  return { blocked: items.length > 0, features: BLOCKED_FEATURES, count: items.length, items };
};

/** Log on the request that the approver's block is lifted (the step is done). */
const noteBlockLifted = (r, stepKey, actor) => {
  if (r.reminders?.[`${stepKey}BlockedAt`]) {
    log(r, 'Approver access block lifted', actor, `${stepKey === 'tl' ? 'TL' : 'HR'} step completed`);
  }
};

const reminderMail = (template, approverName, employee, due) => {
  const name = escapeHtml(fullName(employee));
  if (template === 'E2') {
    return {
      subject: Helper.withEmployeeTag('Reminder: Resignation waiting for your approval', employee),
      html: mailHtml([
        `Hi ${escapeHtml(approverName)},`,
        `${name}’s resignation is still waiting for your approval. Please approve or reject by <strong>${formatDate(due)}</strong>.`,
      ]),
    };
  }
  return {
    subject: Helper.withEmployeeTag('Action needed today: Resignation approval', employee),
    html: mailHtml([
      `Hi ${escapeHtml(approverName)},`,
      `Today is the last day to approve or reject ${name}’s resignation.`,
    ]),
  };
};

/**
 * Daily job (src/cron/resignationReminderCron.js). For every request waiting
 * for the TL or HR:
 *   working day 4 → E2 to the current approver,
 *   working day 5 (the deadline day) → E3,
 *   after the deadline → the block is logged once (no email for the block).
 * Each reminder is recorded on the request, so a re-run never sends it twice.
 */
const runReminders = async (now = new Date()) => {
  const summary = { checked: 0, e2: 0, e3: 0, blocked: 0, failed: 0 };
  const rows = await Resignation.find({
    status: { $in: storedValues(RS.TL_PENDING, RS.HR_PENDING) },
    userId: { $exists: true },
  }).populate(populateUser);

  for (const r of rows) {
    summary.checked += 1;
    try {
      const step = STEPS.find((s) => s.status === normalizeStatus(r.status));
      const due = step && r[step.due];
      if (!due) continue; // old records without a deadline
      const k = step.key;
      if (!r.reminders) r.reminders = {};
      const employee = r.userId;
      let changed = false;

      if (now > due) {
        if (!r.reminders[`${k}BlockedAt`]) {
          r.reminders[`${k}BlockedAt`] = now;
          log(r, 'Approver access blocked', null, `${step.label} overdue since ${formatDate(due)}`);
          summary.blocked += 1;
          changed = true;
        }
      } else {
        const dueDay = sameDay(now, due);
        const day4 = await previousWorkingDay(due);
        const template = dueDay ? 'E3' : now >= new Date(day4.setHours(0, 0, 0, 0)) ? 'E2' : null;
        if (template && !r.reminders[`${k}${template}At`]) {
          // Current approver only: the TL at the TL step, otherwise the HR mailbox.
          const tl = employee?.teamLeadId;
          const to = k === 'tl' ? tl?.email : teamConfig(r.team).HR_EMAIL;
          const approverName = k === 'tl' ? fullName(tl) || 'there' : 'HR';
          const mail = reminderMail(template, approverName, employee, due);
          const entry = await sendLogged({ template, to: [to], subject: mail.subject, html: mail.html, team: r.team });
          r.emails.push(entry);
          if (entry.sent) {
            r.reminders[`${k}${template}At`] = now;
            // E3 already says it's the last day: don't send E2 after it.
            if (template === 'E3' && !r.reminders[`${k}E2At`]) r.reminders[`${k}E2At`] = now;
            log(r, `Reminder ${template} sent`, null, `${step.label} · due ${formatDate(due)}`);
            summary[template.toLowerCase()] += 1;
          } else {
            summary.failed += 1;
          }
          changed = true;
        }
      }
      if (changed) {
        r.markModified('reminders');
        await r.save();
      }
    } catch (err) {
      summary.failed += 1;
      logger.error(`Resignation reminder failed for ${r.id}: ${err.message}`);
    }
  }
  logger.info(`Resignation reminders: ${JSON.stringify(summary)}`);
  return summary;
};

module.exports = {
  HR_ROLES,
  BLOCK_MESSAGE,
  getOverdueActions,
  getPendingActions,
  runReminders,
  CLEARANCES,
  getClearanceList,
  approveClearance,
  collectAsset,
  RESIGNATION_NOTICE,
  verifyPassword,
  verifyGoogleIdentity,
  getApplyConfig,
  getCcUsers,
  applyResignation,
  sendApplyOtp,
  withdraw,
  getMine,
  getForTl,
  getForHr,
  getAllExits,
  getById,
  tlAction,
  hrAction,
  changeLastWorkingDay,
  addComment,
};
