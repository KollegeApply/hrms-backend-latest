/**
 * CIF flow: the closed review loop between HR and a candidate.
 *
 * Statuses used: pending → draft → submitted → underReview → approved →
 * completed ("User created"), and backout. The older resent / redraft /
 * resubmitted values are no longer set; records that still carry them are
 * read as pending / draft (changes requested) / submitted.
 */
const httpStatus = require('http-status-codes');
const jwt = require('jsonwebtoken');
const Candidate = require('../models/candidateModel');
const UserDetails = require('../models/userDetailsModel');
const ApiError = require('../utility/ApiError');
const { generateCIFToken } = require('../utility/common');
const cifRules = require('../utility/cifRules');

const WAITING = ['pending', 'draft', 'resent', 'redraft'];
const IN_REVIEW = ['submitted', 'resubmitted', 'underReview'];
const BACKOUT_REASONS = [
  "Didn't join",
  'Declined the offer',
  'Not cleared in document review',
  'Other',
];
const REACTIVATE_APPROVED_DAYS = 30;

const SECTIONS = [
  'personalInfo',
  'addressDetails',
  'educationDetails',
  'employment',
  'medicalInfo',
  'backgroundInfo',
  'bankDetails',
  'esicDetails',
];
const EDIT_PATH = new RegExp(`^(${SECTIONS.join('|')})(\\.[A-Za-z0-9]+)+$`);
const DOC_KEY = /^[A-Za-z0-9]+$/;

const STATUS_LABEL = {
  pending: 'Pending',
  draft: 'Draft',
  submitted: 'Submitted',
  underReview: 'Under Review',
  approved: 'Approved',
  completed: 'User created',
  backout: 'Backout',
};

const fullName = (c) => `${c?.firstName || ''} ${c?.lastName || ''}`.trim();

/** "Asha Rao", or "Asha Rao (Super Admin)" for an admin. */
const actorName = (user) => {
  if (!user) return 'Candidate';
  const name = fullName(user) || 'HR';
  return user.role === 'admin' ? `${name} (Super Admin)` : name;
};

const log = (candidate, action, text, user) => {
  candidate.history.push({
    action,
    text,
    byName: actorName(user),
    by: user?._id || undefined,
    at: new Date(),
  });
};

const leaf = (v) => {
  // An unticked box and a missing value are the same thing
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return v.slice(0, 10);
  return String(v).trim();
};

/** { 'personalInfo.firstName': 'Asha', 'employment.0.organization': … } */
const flatten = (details) => {
  const out = {};
  const walk = (value, path) => {
    if (value === null || value === undefined) return;
    if (value instanceof Date || typeof value !== 'object') {
      const text = leaf(value);
      if (text !== '') out[path] = text;
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}.${i}`));
      return;
    }
    Object.keys(value).forEach((key) => {
      if (key === '_id' || key === '__v') return;
      walk(value[key], `${path}.${key}`);
    });
  };
  const plain = details?.toObject ? details.toObject() : details || {};
  SECTIONS.forEach((section) => walk(plain[section], section));
  return out;
};

/** Who a CIF belongs to, for the Employment Type rules (src/config/cifFieldRules.json). */
const ruleContext = (candidate) => ({
  employeeStatus: candidate?.employeeStatus,
  employmentType: candidate?.employmentType,
  esicRequired: !!candidate?.esicRequired,
});

/**
 * The rules context for the form behind a CIF link. An employee's own form
 * follows their employment type; ESIC Required comes from their CIF record.
 */
const ruleContextForEmail = async (email, User) => {
  const candidate = await Candidate.findOne({ personalEmail: email, isDeleted: false, status: { $ne: 'backout' } })
    .select('employeeStatus esicRequired')
    .lean();
  const user = User ? await User.findOne({ email, isDeleted: false }).select('employmentType').lean() : null;
  if (user) {
    return { employmentType: user.employmentType, employeeStatus: user.employmentType ? undefined : candidate?.employeeStatus, esicRequired: !!candidate?.esicRequired };
  }
  return ruleContext(candidate);
};

const getCandidate = async (id) => {
  const candidate = await Candidate.findById(id);
  if (!candidate || candidate.isDeleted) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Candidate not found');
  }
  return candidate;
};

/** One email may have only one open CIF (any status except Backout). */
const ensureNoOpenCif = async (email, exceptId = null) => {
  const query = {
    personalEmail: new RegExp(`^${String(email).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
    isDeleted: false,
    status: { $ne: 'backout' },
  };
  if (exceptId) query._id = { $ne: exceptId };
  if (await Candidate.exists(query)) {
    throw new ApiError(
      httpStatus.CONFLICT,
      'This email already has an open CIF. Back it out first, or use a different email.'
    );
  }
};

const cleanItems = (items) =>
  (Array.isArray(items) ? items : [])
    .filter((i) => i && typeof i.path === 'string' && ['valid', 'change'].includes(i.state))
    .map((i) => ({
      path: i.path,
      state: i.state,
      comment: i.state === 'change' ? String(i.comment || '').trim() : '',
      label: String(i.label || i.path),
    }));

const storeItems = (candidate, items, note, total) => {
  candidate.review.items = items.map(({ path, state, comment }) => ({ path, state, comment }));
  candidate.review.validCount = items.filter((i) => i.state === 'valid').length;
  candidate.review.flagCount = items.filter((i) => i.state === 'change').length;
  if (Number.isFinite(Number(total))) candidate.review.total = Number(total);
  if (note !== undefined) candidate.review.note = String(note || '').trim();
};

const needInReview = (candidate) => {
  if (!IN_REVIEW.includes(candidate.status)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'This form is not in review. Only a submitted form can be reviewed.'
    );
  }
};

/* ------------------------------ Invite ------------------------------ */

const logInvited = async (candidate, user) => {
  log(candidate, 'invited', `Invited by ${actorName(user)}`, user);
  await candidate.save();
};

/** Edit details: only while the candidate still has the form. */
const updateInvite = async (id, rawData, user) => {
  const candidate = await getCandidate(id);
  // ESIC Required can't be set for an Employment Type without ESIC (Freelancer, Contract)
  const nextType = rawData?.employeeStatus !== undefined ? rawData.employeeStatus : candidate.employeeStatus;
  const data =
    rawData?.esicRequired && !cifRules.esicAllowedFor(nextType) ? { ...rawData, esicRequired: false } : rawData;

  if (!WAITING.includes(candidate.status)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Details can be edited only while the form is Pending or Draft.'
    );
  }
  const oldEmail = String(candidate.personalEmail || '').toLowerCase();
  const newEmail = String(data.personalEmail || '').trim().toLowerCase();
  const emailChanged = !!newEmail && newEmail !== oldEmail;
  if (emailChanged) await ensureNoOpenCif(newEmail, candidate._id);

  const changes = [];
  const fields = [
    ['firstName', 'First name'],
    ['lastName', 'Last name'],
    ['personalEmail', 'Email'],
    ['phoneNumber', 'Phone'],
    ['designation', 'Designation'],
    ['employeeStatus', 'Employment type'],
    ['department', 'Department'],
    ['reportingLocation', 'Reporting location'],
    ['esicRequired', 'ESIC required'],
  ];
  fields.forEach(([key, label]) => {
    if (data[key] === undefined) return;
    const next = key === 'personalEmail' ? newEmail : data[key];
    if (String(candidate[key] ?? '') === String(next ?? '')) return;
    if (key === 'department') changes.push(label);
    else changes.push(`${label}: ${candidate[key] ?? '—'} → ${next ?? '—'}`);
    candidate[key] = next === '' && key === 'department' ? undefined : next;
  });

  // ESIC Required only for the Employment Types that have ESIC (Full time, Intern)
  if (candidate.esicRequired && !cifRules.esicAllowedFor(candidate.employeeStatus)) {
    candidate.esicRequired = false;
    if (!changes.some((c) => c.startsWith('ESIC required'))) changes.push('ESIC required: true → false');
  }

  if (!changes.length) return { candidate, emailChanged: false, token: null };

  // The link is tied to the email, so the form moves with it.
  log(candidate, 'detailsEdited', `Details edited by ${actorName(user)} · ${changes.join(' · ')}`, user);
  if (emailChanged) log(candidate, 'inviteResent', `Link sent to the new email ${newEmail}`, user);
  await candidate.save();
  return {
    candidate,
    emailChanged,
    token: emailChanged ? generateCIFToken(candidate.personalEmail) : null,
  };
};

/**
 * Resend invite / Send reminder. Never changes the status.
 * mode: 'invite' (form not opened), 'reminder' (draft not submitted),
 *       'changes' (changes asked and not made yet)
 */
const remind = async (id, user) => {
  const candidate = await Candidate.findById(id).populate('pointOfContact');
  if (!candidate || candidate.isDeleted) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Candidate not found');
  }
  if (!WAITING.includes(candidate.status)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'A reminder can be sent only while the form is with the candidate.'
    );
  }
  const changes = isChangesRequested(candidate);
  const mode = changes ? 'changes' : candidate.status === 'pending' ? 'invite' : 'reminder';
  log(
    candidate,
    mode === 'invite' ? 'inviteResent' : 'reminder',
    mode === 'invite'
      ? `Invite resent by ${actorName(user)}`
      : `Reminder sent by ${actorName(user)}`,
    user
  );
  await candidate.save();
  return { candidate, mode, token: generateCIFToken(candidate.personalEmail) };
};

const isChangesRequested = (candidate) =>
  WAITING.includes(candidate.status) &&
  (!!candidate.review?.changesRequested || ['resent', 'redraft'].includes(candidate.status));

/* --------------------------- Candidate side --------------------------- */

/** Opening the link sets Draft. */
const markOpened = async (candidate) => {
  if (!candidate || !['pending', 'resent'].includes(candidate.status)) return candidate;
  if (candidate.status === 'resent') candidate.review.changesRequested = true;
  candidate.status = 'draft';
  log(candidate, 'opened', 'Form opened by the candidate', null);
  await candidate.save();
  return candidate;
};

/** What the candidate sees of the review: the flagged items and HR's note. */
const candidateView = (candidate) => {
  const plain = candidate.toObject ? candidate.toObject() : { ...candidate };
  delete plain.history;
  delete plain.backout;
  const review = plain.review || {};
  const changes = isChangesRequested(plain);
  plain.review = {
    changesRequested: changes,
    note: changes ? review.note || '' : '',
    flagged: changes ? review.flagged || [] : [],
  };
  return plain;
};

/**
 * Before a submit is saved. After a send-back every flagged item must have
 * changed. Returns what to record once the submit is stored.
 */
const prepareSubmit = async (email, data, uploadedKeys = []) => {
  const candidate = await Candidate.findOne({
    personalEmail: email,
    isDeleted: false,
    status: { $ne: 'backout' },
  });
  if (!candidate) return null;
  if (!WAITING.includes(candidate.status)) return null;

  const changes = isChangesRequested(candidate);
  let before = {};
  try {
    before = candidate.review?.snapshot ? JSON.parse(candidate.review.snapshot) : {};
  } catch (e) {
    before = {};
  }
  const after = flatten(data);
  const uploaded = new Set(uploadedKeys.map((k) => `documents.${k}`));
  const changedPaths = new Set(uploaded);

  if (changes && candidate.review?.snapshot) {
    new Set([...Object.keys(before), ...Object.keys(after)]).forEach((path) => {
      if ((before[path] || '') !== (after[path] || '')) changedPaths.add(path);
    });
  }

  if (changes) {
    const ctx = ruleContext(candidate);
    const untouched = (candidate.review.flagged || []).filter((f) => {
      // An item the candidate's answer has since hidden (UAN after PF = No) needs no change
      if (!cifRules.isPathVisible(f.path, data, ctx)) return false;
      if (changedPaths.has(f.path)) return false;

      // A list item (e.g. one employment entry) counts when anything in it changed
      return ![...changedPaths].some((p) => p.startsWith(`${f.path}.`));
    });
    if (untouched.length) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        `Update this before submitting: ${untouched.map((f) => f.label || f.path).join(', ')}.`
      );
    }
  }

  return {
    candidateId: candidate._id,
    wasChangesRequested: changes,
    changed: changes
      ? [...changedPaths].map((path) => ({
          path,
          before: path.startsWith('documents.') ? 'Earlier file' : before[path] || '',
        }))
      : [],
  };
};

/** After the submit is stored: Submitted, fresh checks, History. */
const finishSubmit = async (prep) => {
  if (!prep) return;
  const candidate = await Candidate.findById(prep.candidateId);
  if (!candidate) return;
  candidate.status = 'submitted';
  candidate.review.changesRequested = false;
  candidate.review.items = [];
  candidate.review.validCount = 0;
  candidate.review.flagCount = 0;
  candidate.review.flagged = [];
  candidate.review.hrEdited = [];
  candidate.review.changed = prep.changed;
  candidate.review.snapshot = undefined;
  log(
    candidate,
    prep.wasChangesRequested ? 'resubmitted' : 'submitted',
    prep.wasChangesRequested
      ? `Submitted again by the candidate · ${prep.changed.length} item${prep.changed.length === 1 ? '' : 's'} updated`
      : 'Submitted by the candidate',
    null
  );
  await candidate.save();
};

const logDraftSaved = async (email) => {
  const candidate = await Candidate.findOne({
    personalEmail: email,
    isDeleted: false,
    status: { $ne: 'backout' },
  });
  if (!candidate) return;
  // One "draft saved" entry per sitting is enough
  const last = candidate.history[candidate.history.length - 1];
  if (last?.action === 'draftSaved' && Date.now() - new Date(last.at).getTime() < 30 * 60 * 1000) return;
  log(candidate, 'draftSaved', 'Draft saved by the candidate', null);
  await candidate.save();
};

/** For the public page once the link no longer opens the form. */
const linkState = async (token) => {
  let email;
  try {
    email = jwt.verify(token, process.env.CIF_TOKEN_SECRET).email;
  } catch (e) {
    return { state: 'invalid' };
  }
  const candidate = await Candidate.findOne({ personalEmail: email, isDeleted: false }).sort({ createdAt: -1 });
  if (!candidate) return { state: 'invalid' };
  const name = candidate.firstName;
  if (IN_REVIEW.includes(candidate.status)) return { state: 'submitted', name };
  if (['approved', 'completed'].includes(candidate.status)) return { state: 'approved', name };
  if (candidate.status === 'backout') return { state: 'closed', name };
  return { state: 'open', name };
};

/* ------------------------------ HR review ------------------------------ */

/** Opening the review sets Under Review. */
const openReview = async (id, user) => {
  const candidate = await getCandidate(id);
  if (['submitted', 'resubmitted'].includes(candidate.status)) {
    candidate.status = 'underReview';
    log(candidate, 'reviewStarted', `Review started by ${actorName(user)}`, user);
    await candidate.save();
  }
  return candidate;
};

const saveReview = async (id, { items, note, total }, user) => {
  const candidate = await getCandidate(id);
  needInReview(candidate);
  const list = cleanItems(items);
  storeItems(candidate, list, note, total);
  candidate.status = 'underReview';
  log(
    candidate,
    'reviewSaved',
    `Review saved by ${actorName(user)} · ${candidate.review.validCount} valid · ${candidate.review.flagCount} need changes`,
    user
  );
  await candidate.save();
  return candidate;
};

/** HR corrects one value inline. Logged old → new; not marked valid. */
const editField = async (id, { path, value, label }, user) => {
  const candidate = await getCandidate(id);
  needInReview(candidate);
  if (typeof path !== 'string' || !EDIT_PATH.test(path)) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'This field cannot be edited.');
  }
  if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Enter a valid value.');
  }
  if (!candidate.userDetails) throw new ApiError(httpStatus.BAD_REQUEST, 'The form has no details yet.');
  const details = await UserDetails.findById(candidate.userDetails);
  if (!details) throw new ApiError(httpStatus.NOT_FOUND, 'Form details not found');

  const show = (v) => (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : leaf(v) || '—');
  const oldText = show(details.get(path));
  const next = typeof value === 'string' ? value.trim() : value;
  await UserDetails.updateOne({ _id: details._id }, { $set: { [path]: next } }, { runValidators: false });

  const newText = show(next);
  if (!candidate.review.hrEdited.includes(path)) candidate.review.hrEdited.push(path);
  // An edited value has to be looked at again
  candidate.review.items = candidate.review.items.filter((i) => i.path !== path);
  candidate.status = 'underReview';
  log(candidate, 'hrEdit', `${label || path} edited by ${actorName(user)}: ${oldText} → ${newText}`, user);
  await candidate.save();
  return candidate;
};

/** HR replaces a document, or uploads one on the candidate's behalf. */
const replaceDocument = async (id, { key, relativePath, label }, user) => {
  const candidate = await getCandidate(id);
  needInReview(candidate);
  if (!DOC_KEY.test(String(key || ''))) throw new ApiError(httpStatus.BAD_REQUEST, 'Unknown document.');
  if (!candidate.userDetails) throw new ApiError(httpStatus.BAD_REQUEST, 'The form has no details yet.');
  const details = await UserDetails.findById(candidate.userDetails).lean();
  const had = !!details?.documents?.[key];
  await UserDetails.updateOne({ _id: candidate.userDetails }, { $set: { [`documents.${key}`]: relativePath } });

  const path = `documents.${key}`;
  if (!candidate.review.hrEdited.includes(path)) candidate.review.hrEdited.push(path);
  candidate.review.items = candidate.review.items.filter((i) => i.path !== path);
  candidate.status = 'underReview';
  log(
    candidate,
    'hrEdit',
    `${label || key} ${had ? 'replaced' : 'uploaded on the candidate’s behalf'} by ${actorName(user)}`,
    user
  );
  await candidate.save();
  return candidate;
};

/** Send back for changes: Pending + "Changes requested". */
const sendBack = async (id, { items, note, total }, user) => {
  const candidate = await Candidate.findById(id).populate('pointOfContact');
  if (!candidate || candidate.isDeleted) throw new ApiError(httpStatus.NOT_FOUND, 'Candidate not found');
  needInReview(candidate);
  const list = cleanItems(items);
  const flagged = list.filter((i) => i.state === 'change');
  if (!flagged.length) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Mark at least one item as “Needs change” to send the form back.');
  }
  const missing = flagged.filter((i) => !i.comment);
  if (missing.length) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      `Add a comment for: ${missing.map((i) => i.label).join(', ')}.`
    );
  }

  const details = candidate.userDetails ? await UserDetails.findById(candidate.userDetails) : null;
  // Only items this candidate is asked can be sent back (Employment Type rules)
  const plainDetails = details?.toObject ? details.toObject() : details || {};
  const hidden = flagged.filter((i) => !cifRules.isPathVisible(i.path, plainDetails, ruleContext(candidate)));
  if (hidden.length) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      `These aren't asked of this candidate, so they can't be sent back: ${hidden.map((i) => i.label).join(', ')}.`
    );
  }
  const flat = flatten(details);
  const docs = details?.documents?.toObject ? details.documents.toObject() : details?.documents || {};

  storeItems(candidate, list, note, total);
  candidate.review.flagged = flagged.map((i) => ({
    path: i.path,
    label: i.label,
    comment: i.comment,
    before: i.path.startsWith('documents.') ? docs[i.path.slice(10)] || '' : flat[i.path] || '',
  }));
  candidate.review.snapshot = JSON.stringify(flat);
  candidate.review.changed = [];
  candidate.review.changesRequested = true;
  candidate.review.sentBackAt = new Date();
  candidate.status = 'pending';
  log(
    candidate,
    'sentBack',
    `Sent back for changes by ${actorName(user)} · ${flagged.map((i) => `${i.label}: ${i.comment}`).join(' · ')}`,
    user
  );
  await candidate.save();

  // The candidate must confirm the form again
  if (details) {
    details.certification = false;
    details.comments = candidate.review.note || '';
    details.lockedFields = [];
    await details.save();
  }
  return { candidate, token: generateCIFToken(candidate.personalEmail) };
};

/** Approve. Nothing may be flagged; unchecked items are approved in bulk. */
const approve = async (id, { items, note, total, bulkCount } = {}, user) => {
  const candidate = await getCandidate(id);
  needInReview(candidate);
  const list = cleanItems(items);
  if (list.some((i) => i.state === 'change')) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Some items still need changes. Send the form back, or clear those marks before approving.'
    );
  }
  if (list.length) storeItems(candidate, list, note, total);
  candidate.review.flagged = [];
  candidate.review.changed = [];
  candidate.review.changesRequested = false;
  candidate.review.snapshot = undefined;
  candidate.status = 'approved';
  candidate.approvedAt = new Date();
  const bulk = Number(bulkCount) || 0;
  const noteText = candidate.review.note ? ` · Note: ${candidate.review.note}` : '';
  log(
    candidate,
    'approved',
    `Approved by ${actorName(user)}${bulk ? ` · ${bulk} item${bulk === 1 ? '' : 's'} approved in bulk` : ''}${noteText}`,
    user
  );
  await candidate.save();
  return candidate;
};

/* ------------------------- Backout / Reactivate ------------------------- */

const backout = async (id, { reason, note } = {}, user) => {
  const candidate = await getCandidate(id);
  if (candidate.status === 'completed') {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'A user has already been created. Use Resignation or Termination for an exit.'
    );
  }
  if (candidate.status === 'backout') {
    throw new ApiError(httpStatus.BAD_REQUEST, 'This candidate is already backed out.');
  }
  if (!BACKOUT_REASONS.includes(reason)) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Choose a reason for the backout.');
  }
  const text = String(note || '').trim();
  if (reason === 'Other' && !text) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Add a note for the reason “Other”.');
  }
  candidate.backout = {
    reason,
    note: text,
    fromStatus: candidate.status,
    at: new Date(),
    by: user?._id,
  };
  candidate.status = 'backout';
  log(candidate, 'backout', `Backout by ${actorName(user)} · ${reason}${text ? ` · ${text}` : ''}`, user);
  await candidate.save();
  return candidate;
};

/** Where Reactivate sends a backed-out record. */
const reactivateTarget = (candidate, details) => {
  const from = candidate.backout?.fromStatus;
  if (WAITING.includes(from)) return 'pending';
  if (IN_REVIEW.includes(from)) return 'submitted';
  if (from === 'approved') {
    const since = candidate.approvedAt || candidate.backout?.at;
    const days = since ? (Date.now() - new Date(since).getTime()) / 86400000 : Infinity;
    return days <= REACTIVATE_APPROVED_DAYS ? 'approved' : 'submitted';
  }
  // Older backouts have no "from" status: go by whether the form was submitted
  return details?.certification ? 'submitted' : 'pending';
};

const reactivateInfo = async (id) => {
  const candidate = await getCandidate(id);
  const details = candidate.userDetails
    ? await UserDetails.findById(candidate.userDetails).select('certification').lean()
    : null;
  return { candidate, target: reactivateTarget(candidate, details) };
};

const reactivate = async (id, user) => {
  const { candidate, target } = await reactivateInfo(id);
  if (candidate.status !== 'backout') {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Only a backed-out candidate can be reactivated.');
  }
  await ensureNoOpenCif(candidate.personalEmail, candidate._id);

  candidate.status = target;
  if (target !== 'approved') {
    // Fresh review: every check is cleared
    candidate.review.items = [];
    candidate.review.validCount = 0;
    candidate.review.flagCount = 0;
    candidate.review.flagged = [];
    candidate.review.changed = [];
    candidate.review.hrEdited = [];
    candidate.review.changesRequested = false;
    candidate.review.snapshot = undefined;
  }
  log(candidate, 'reactivated', `Reactivated by ${actorName(user)} · back to ${STATUS_LABEL[target]}`, user);
  await candidate.save();
  return {
    candidate,
    target,
    token: target === 'pending' ? generateCIFToken(candidate.personalEmail) : null,
  };
};

module.exports = {
  WAITING,
  ruleContext,
  ruleContextForEmail,

  IN_REVIEW,
  BACKOUT_REASONS,
  STATUS_LABEL,
  actorName,
  log,
  flatten,
  ensureNoOpenCif,
  isChangesRequested,
  logInvited,
  updateInvite,
  remind,
  markOpened,
  candidateView,
  prepareSubmit,
  finishSubmit,
  logDraftSaved,
  linkState,
  openReview,
  saveReview,
  editField,
  replaceDocument,
  sendBack,
  approve,
  backout,
  reactivateTarget,
  reactivateInfo,
  reactivate,
};
