/**
 * Termination and absconding (PRD Module 4). HR marks an employee as
 * Terminated or Absconding; the HRMS changes the status, saves the record
 * and sends one email. No approval, no clearance, no exit documents.
 */
const { default: httpStatus } = require('http-status');
const User = require('../models/userModel');
const Assets = require('../models/assetsModel');
const EmployeeExit = require('../models/employeeExitModel');
const { EXIT_TYPES } = EmployeeExit;
const employeeHistory = require('../models/employeeHistory');
const teamViewService = require('./teamViewService');
const ApiError = require('../utility/ApiError');
const Helper = require('../utility/helper');
const logger = require('../config/logger');
const {
  getTeamEmailConfig,
  EMPLOYEE_STATUS,
  NOTICE_PERIODS,
} = require('../utility/constants');
const { noticePeriodDays } = require('../utility/employmentUtils');

const ACTIVE_STATUSES = [EMPLOYEE_STATUS.PROBATION, EMPLOYEE_STATUS.ONROLL];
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

const uniqueEmails = (list) => [
  ...new Set(list.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)),
];

const fullName = (u) => `${u?.firstName || ''} ${u?.lastName || ''}`.trim();

const imageBaseUrl = () =>
  (process.env.IMAGE_BASE_URL || process.env.AWS_S3_BASE_URL || '').replace(/\/$/, '');

/** Today + notice period: the pre-filled termination last working day. */
const noticeBasedLastWorkingDay = (noticePeriod) => {
  const d = toDay(new Date());
  if (noticePeriod === NOTICE_PERIODS.MONTH_1) d.setUTCMonth(d.getUTCMonth() + 1);
  else if (noticePeriod === NOTICE_PERIODS.MONTHS_2) d.setUTCMonth(d.getUTCMonth() + 2);
  else d.setUTCDate(d.getUTCDate() + (noticePeriodDays(noticePeriod) || 15));
  return d;
};

const loadEmployee = async (userId, actor) => {
  const user = await User.findOne({ _id: userId, isDeleted: { $ne: true } })
    .populate('teamLeadId', 'firstName lastName email')
    .populate('subTeamLeadId', 'email')
    .populate('department', 'name');
  if (!user) throw new ApiError(httpStatus.NOT_FOUND, 'Employee not found.');
  if (actor?.team && user.team && actor.team !== user.team) {
    throw new ApiError(httpStatus.FORBIDDEN, 'This employee is not in your team.');
  }
  return user;
};

/** Why the exit options are not offered for this employee (null = they are). */
const getBlockedState = (user, onNotice) => {
  if (user.status === EMPLOYEE_STATUS.TERMINATED) return { status: 'Terminated' };
  if (user.status === EMPLOYEE_STATUS.ABSCONDED) return { status: 'Absconding' };
  if (onNotice) return { status: `Resignation in progress (${onNotice.stage})` };
  if (!ACTIVE_STATUSES.includes(user.status)) {
    return { status: user.status === EMPLOYEE_STATUS.RESIGNED ? 'Resigned' : user.status };
  }
  return null;
};

/** Everything the Take action dialog and both forms show. */
const getContext = async (userId, actor) => {
  const user = await loadEmployee(userId, actor);
  const onNoticeMap = await teamViewService.getOnNoticeMap([user._id]);
  const onNotice = onNoticeMap.get(String(user._id));

  const plain = user.toObject();
  teamViewService.attachTeamViewInfo([plain], onNoticeMap);

  const assetsToRecover = await Assets.countDocuments({
    assignee: user._id,
    status: { $nin: NOT_HELD_ASSET_STATUSES },
  });

  return {
    employee: {
      id: String(user._id),
      name: fullName(user),
      employeeId: user.employeeId || '',
      department: user.department?.name || '',
      teamLead: user.teamLeadId ? fullName(user.teamLeadId) : '',
      status: user.status,
      employmentStatus: plain.teamView?.employmentStatus || '',
      noticePeriod: plain.teamView?.noticePeriod || NOTICE_PERIODS.DAYS_15,
    },
    assetsToRecover,
    blocked: getBlockedState(user, onNotice),
    suggestedLastWorkingDay: noticeBasedLastWorkingDay(plain.teamView?.noticePeriod),
  };
};

const ensureCanExit = async (user) => {
  const onNoticeMap = await teamViewService.getOnNoticeMap([user._id]);
  const blocked = getBlockedState(user, onNoticeMap.get(String(user._id)));
  if (blocked) {
    throw new ApiError(httpStatus.CONFLICT, `This employee is already: ${blocked.status}.`);
  }
};

/**
 * To / CC from the team's mail settings (.env), the same way as the other
 * modules: HR_EMAIL_<TEAM> in To, ADMIN_EMAILS_<TEAM> in CC with the TL and
 * Sub-TL.
 */
const exitRecipients = (user, employeeEmail) => {
  let config = {};
  try {
    config = getTeamEmailConfig(user.team) || {};
  } catch (err) {
    logger.error(`Exit email config error for team ${user.team}: ${err.message}`);
  }
  return {
    to: [employeeEmail, config.HR_EMAIL],
    cc: [user.teamLeadId?.email, user.subTeamLeadId?.email, ...(config.ADMIN_EMAILS || [])],
  };
};

const companyName = (team) => {
  try {
    return getTeamEmailConfig(team).TEAM_NAME || 'the company';
  } catch {
    return 'the company';
  }
};

/** Sends one email and returns its log entry. A failed send never undoes the exit. */
const sendExitEmail = async ({ template, to, cc, subject, html, team }) => {
  const toList = uniqueEmails(to);
  const toSet = new Set(toList);
  const ccList = uniqueEmails(cc).filter((e) => !toSet.has(e));
  const entry = { template, to: toList, cc: ccList, at: new Date(), sent: false };
  try {
    if (!toList.length) throw new Error('No recipient');
    // sendEmail returns nothing (without throwing) when the mail config is missing.
    const info = await Helper.sendEmail({ receiverEmails: toList, cc: ccList, subject, message: html, team });
    if (!info) throw new Error('Email not sent (mail settings missing)');
    entry.sent = true;
  } catch (err) {
    entry.error = err?.message || 'Send failed';
    logger.error(`Exit email ${template} failed: ${entry.error}`);
  }
  return entry;
};

const markStatus = async (user, newStatus, actor, effectiveAt) => {
  const previous = user.status;
  // updateOne: legacy user documents may not pass every current validator.
  await User.updateOne({ _id: user._id }, { $set: { status: newStatus } });
  await employeeHistory.create({
    employeeId: user._id,
    entity: 'status',
    previous: previous || null,
    changed: newStatus,
    changedBy: actor.id,
    actionAt: new Date(),
    effectiveAt,
  });
  return previous;
};

const terminate = async (userId, payload, actor) => {
  const user = await loadEmployee(userId, actor);
  await ensureCanExit(user);
  const context = await getContext(userId, actor);

  const lastWorkingDay = toDay(payload.lastWorkingDay);
  if (!lastWorkingDay) throw new ApiError(httpStatus.BAD_REQUEST, 'Fill in every field.');

  const previousStatus = await markStatus(user, EMPLOYEE_STATUS.TERMINATED, actor, lastWorkingDay);

  const exit = await EmployeeExit.create({
    userId: user._id,
    team: user.team,
    type: EXIT_TYPES.TERMINATED,
    previousStatus,
    employmentStatus: context.employee.employmentStatus,
    noticePeriod: context.employee.noticePeriod,
    reason: payload.reason,
    notes: payload.notes,
    lastWorkingDay,
    markedBy: actor.id,
  });

  // T1: employee + HR, CC TL and the fixed exit CC list.
  const name = fullName(user);
  const html = `
    <div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
      <p>Hi ${escapeHtml(name)},</p>
      <p>Your employment with ${escapeHtml(companyName(user.team))} ends on <strong>${formatDate(lastWorkingDay)}</strong>.</p>
      <p>Reason: ${escapeHtml(payload.reason)}</p>
      <p>Regards,<br/>HRMS</p>
    </div>`;
  const email = await sendExitEmail({
    template: 'T1',
    ...exitRecipients(user, user.email),
    subject: Helper.withEmployeeTag('Termination of employment', user),
    html,
    team: user.team,
  });
  exit.emails.push(email);
  await exit.save();

  logger.info(
    `Employee ${user.id} marked Terminated by ${actor.id}. LWD ${formatDate(lastWorkingDay)}. Email T1 sent: ${email.sent}`
  );
  return { exit, emailSent: email.sent };
};

const markAbsconding = async (userId, payload, file, actor) => {
  const user = await loadEmployee(userId, actor);
  await ensureCanExit(user);
  const context = await getContext(userId, actor);

  const lastDayAttended = toDay(payload.lastDayAttended);
  if (!lastDayAttended) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Reason, last day attended and a valid personal email are required.'
    );
  }

  // Upload the proof first: if it fails, nothing has changed yet.
  const proofs = [];
  if (file) {
    const { uploadToAWS } = require('../utility/awsBlob');
    const cleanName = String(file.originalname || 'proof')
      .replace(/[^\w.-]/g, '_')
      .replace(/_+/g, '_');
    try {
      const url = await uploadToAWS(file.buffer, cleanName, 'hrms-exit-proofs/');
      proofs.push({ url, name: file.originalname });
    } catch (err) {
      logger.error(`Absconding proof upload failed for ${user.id}: ${err?.message}`);
      throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not upload the proof file. Try again.');
    }
  }

  const previousStatus = await markStatus(user, EMPLOYEE_STATUS.ABSCONDED, actor, lastDayAttended);

  const exit = await EmployeeExit.create({
    userId: user._id,
    team: user.team,
    type: EXIT_TYPES.ABSCONDING,
    previousStatus,
    employmentStatus: context.employee.employmentStatus,
    noticePeriod: context.employee.noticePeriod,
    reason: payload.reason,
    notes: payload.notes || undefined,
    lastDayAttended,
    personalEmail: payload.personalEmail,
    proofs,
    markedBy: actor.id,
  });

  // A1: personal email + HR, CC TL and the fixed exit CC list.
  const name = fullName(user);
  const html = `
    <div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
      <p>Hi ${escapeHtml(name)},</p>
      <p>You haven’t reported to work since <strong>${formatDate(lastDayAttended)}</strong> and we haven’t been able to reach you. You’ve been marked as absconding as of ${formatDate(new Date())}.</p>
      <p>Reason: ${escapeHtml(payload.reason)}</p>
      <p>Please contact HR as soon as possible.</p>
      <p>Regards,<br/>HRMS</p>
    </div>`;
  const email = await sendExitEmail({
    template: 'A1',
    ...exitRecipients(user, payload.personalEmail),
    subject: Helper.withEmployeeTag('Absconding notice', user),
    html,
    team: user.team,
  });
  exit.emails.push(email);
  await exit.save();

  logger.info(
    `Employee ${user.id} marked Absconding by ${actor.id}. Last day attended ${formatDate(lastDayAttended)}. Email A1 sent: ${email.sent}`
  );
  return { exit, emailSent: email.sent };
};

/** Exit records of one employee, newest first (for View). */
const getForEmployee = async (userId, actor) => {
  await loadEmployee(userId, actor);
  const rows = await EmployeeExit.find({ userId })
    .populate('markedBy', 'firstName lastName email')
    .sort({ createdAt: -1 })
    .lean();
  const base = imageBaseUrl();
  rows.forEach((r) =>
    (r.proofs || []).forEach((p) => {
      if (base && p.url && !p.url.startsWith('http')) p.url = `${base}/${p.url}`;
    })
  );
  return rows;
};

module.exports = {
  getContext,
  terminate,
  markAbsconding,
  getForEmployee,
};
