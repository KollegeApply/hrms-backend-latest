/**
 * Assets module (PRD · Assets): fixed lists, roles and the monthly
 * verification cycle. Shared by the service, the cron and the access block.
 */
const Holiday = require('../models/holidayModel');
const { isWeeklyOff } = require('./common');

// ---------------------------------------------------------------- lists

/** Asset types, in the order the forms show them. */
const ASSET_TYPES = [
  'Windows Laptop',
  'Apple Laptop',
  'Charger',
  'Mobile Phone',
  'Monitor',
  'Mouse',
  'Keyboard',
  'Headset',
  'Connector / Dongle',
];

const OWNERSHIP_TYPES = ['Purchased', 'Rental', 'Others'];

/** Stored lowercase; shown capitalised. */
const CONDITIONS = ['new', 'good', 'fair', 'damaged'];

const DEFAULT_BRANDS = [
  'Apple',
  'Lenovo',
  'Dell',
  'HP',
  'Samsung',
  'Xiaomi',
  'Logitech',
  'Jabra',
  'Portronics',
];

/** Asset statuses (PRD section 2). There is no "In repair" status. */
const STATUS = {
  SPARE: 'spare',
  ALLOCATED: 'allocated',
  REMOVAL_PENDING: 'removal_pending',
  REMOVED: 'removed',
};
const STATUS_LABEL = {
  spare: 'Spare',
  allocated: 'Allocated',
  edit_pending: 'Edit pending',
  removal_pending: 'Removal pending',
  removed: 'Deleted',
};

/**
 * What is saved in the database. The existing statuses are kept as they are
 * (available, assigned, under_repair, returned_to_vendor); only
 * removal_pending and removed are new. The PRD names are shown by the
 * frontend.
 */
const DB_STATUS = {
  SPARE: 'available',
  ALLOCATED: 'assigned',
  REMOVAL_PENDING: 'removal_pending',
  /** A deleted asset stays in the database with this status. */
  REMOVED: 'deleted',
};

/** Saved statuses read as the PRD ones, for the rules in this module. */
const LEGACY_STATUS = {
  available: STATUS.SPARE,
  under_repair: STATUS.SPARE,
  assigned: STATUS.ALLOCATED,
  returned_to_vendor: STATUS.REMOVED,
  deleted: STATUS.REMOVED,
};
const normalizeStatus = (s) => LEGACY_STATUS[s] || s || STATUS.SPARE;

/** Conditions: the existing needs_repair is shown as Damaged. */
const storeCondition = (c) => {
  const k = String(c || '')
    .trim()
    .toLowerCase();
  return k === 'damaged' ? 'needs_repair' : k;
};
const conditionKey = (c) => {
  const k = String(c || '')
    .trim()
    .toLowerCase();
  return k === 'needs_repair' ? 'damaged' : k;
};

const isLaptop = (type) => /laptop/i.test(String(type || ''));
const isMobile = (type) => /mobile|phone/i.test(String(type || ''));

/** Required photo angles by asset type (PRD section 9). */
const photoSlots = (type) => {
  if (isLaptop(type)) return ['Front', 'Back', 'Screen', 'Keyboard', 'Edges'];
  if (isMobile(type)) return ['Front', 'Back', 'Edges'];
  return ['Front', 'Back'];
};

/** Existing type values that have a PRD name. */
const LEGACY_TYPE = {
  mobile: 'Mobile Phone',
  connector: 'Connector / Dongle',
};

/** Saved types (laptop + macos/windows, mobile, connector) read as the PRD list. */
const normalizeType = (type, laptopType) => {
  const t = String(type || '').trim();
  if (t.toLowerCase() === 'laptop')
    return laptopType === 'macos' ? 'Apple Laptop' : 'Windows Laptop';
  if (LEGACY_TYPE[t.toLowerCase()]) return LEGACY_TYPE[t.toLowerCase()];
  const hit = ASSET_TYPES.find((x) => x.toLowerCase() === t.toLowerCase());
  if (hit) return hit;
  return t.replace(/\b\w/g, (c) => c.toUpperCase());
};

/** A PRD type saved the existing way: laptops as laptop + windows/macos. */
const storeType = (type) => {
  if (type === 'Windows Laptop')
    return { assetType: 'laptop', laptopType: 'windows' };
  if (type === 'Apple Laptop')
    return { assetType: 'laptop', laptopType: 'macos' };
  const legacy = Object.keys(LEGACY_TYPE).find((k) => LEGACY_TYPE[k] === type);
  return { assetType: legacy || type, laptopType: undefined };
};

// ---------------------------------------------------------------- requests

const REQUEST_KINDS = ['New asset', 'Replacement', 'Repair', 'Return'];
const REQUEST_STATUS = {
  PENDING_TL: 'Pending TL',
  PENDING_ADMIN: 'Pending Admin',
  AT_SERVICE: 'At service centre',
  /** IT assigned the asset; the employee must acknowledge it to close the request. */
  PENDING_ACK: 'Pending acknowledgement',
  FULFILLED: 'Fulfilled',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};
const OPEN_REQUEST = [
  REQUEST_STATUS.PENDING_TL,
  REQUEST_STATUS.PENDING_ADMIN,
  REQUEST_STATUS.AT_SERVICE,
  REQUEST_STATUS.PENDING_ACK,
];
const PRIORITIES = ['Low', 'Normal', 'Urgent'];
const REQUEST_REASONS = {
  'New asset': [
    'New joiner',
    'Need for work',
    'Additional device',
    'Temporary need',
    'Other',
  ],
  Replacement: [
    'Not working',
    'Too slow',
    'Damaged',
    'Upgrade needed',
    'Other',
  ],
  Repair: [
    'Not turning on',
    'Screen issue',
    'Battery issue',
    'Keyboard / touchpad',
    'Physical damage',
    'Other',
  ],
  Return: [
    'Not needed any more',
    'Leaving the company',
    'Moving to another device',
    'Other',
  ],
};

const REMOVAL_REASONS = [
  'Scrapped',
  'Sold',
  'Lost',
  'Stolen',
  'Damaged beyond repair',
  'Returned to vendor',
  'Other',
];

/** Every approval step has 2 working days. Shivam has 48 hours. */
const REQUEST_STEP_WORKING_DAYS = 2;
const APPROVAL_HOURS = 48;
const WARRANTY_MONTHS = 12;
/** Warranty choices when the asset is under warranty. */
const WARRANTY_OPTIONS = [3, 6, 12];
const VERIFY_WINDOW_DAYS = 5;

// ---------------------------------------------------------------- people

const csv = (v) =>
  String(v || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

/**
 * The approver (Shivam Chawla): approves updates and deletions. Set in env
 * ASSEST_APPROVAL_EMAIL; several emails can be given, comma-separated.
 */
const approverEmails = () => csv(process.env.ASSEST_APPROVAL_EMAIL);
/** CC on the day-6 verification summary (PRD section 10): the approver plus ASSET_REPORT_CC. */
const reportCcEmails = () => [
  ...new Set([
    ...csv(process.env.ASSET_REPORT_CC || 'sanjay.meena@kollegeapply.com'),
    ...approverEmails(),
  ]),
];

const ROLE = {
  IT_ADMIN: 'IT',
  SUPER_ADMIN: 'admin',
};

const isItAdmin = (u) => u?.role === ROLE.IT_ADMIN;
const isSuperAdmin = (u) => u?.role === ROLE.SUPER_ADMIN;
/** Only IT Admin and Super Admin manage assets. */
const canManage = (u) => isItAdmin(u) || isSuperAdmin(u);
const isShivam = (u) =>
  !!u?.email && approverEmails().includes(String(u.email).toLowerCase());
const canDecideApprovals = (u) => isShivam(u) || isSuperAdmin(u);
const isTeamLead = (u) => ['teamlead', 'subteamlead'].includes(u?.role);
const isHr = (u) => ['hr', 'subadmin'].includes(u?.role);
/** These people's own requests skip the TL step. */
const skipsTlStep = (u) => isTeamLead(u) || isHr(u) || canManage(u);

// ---------------------------------------------------------------- working days

const pad = (n) => String(n).padStart(2, '0');
const localKey = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const holidayKeys = async (from, to) => {
  const rows = await Holiday.find({
    isDeleted: false,
    date: {
      $gte: new Date(from.getTime() - 86400000),
      $lte: new Date(to.getTime() + 86400000),
    },
  })
    .select('date')
    .lean();
  const keys = new Set();
  rows.forEach((h) => {
    const d = new Date(h.date);
    keys.add(localKey(d));
    keys.add(d.toISOString().slice(0, 10));
  });
  return keys;
};

const isWorkingDay = (d, holidays) =>
  !isWeeklyOff(d) && !holidays.has(localKey(d));

/** The first `n` working days of a month, as local dates at noon. */
const firstWorkingDays = async (year, month, n) => {
  const start = new Date(year, month, 1, 12);
  const end = new Date(year, month + 1, 0, 12);
  const holidays = await holidayKeys(start, end);
  const days = [];
  const d = new Date(start);
  while (days.length < n && d <= end) {
    if (isWorkingDay(d, holidays)) days.push(new Date(d));
    d.setDate(d.getDate() + 1);
  }
  return days;
};

/** End of working day `n` after `start` (start itself is day 0). */
const addWorkingDays = async (start, n) => {
  const from = new Date(start);
  const holidays = await holidayKeys(
    from,
    new Date(from.getTime() + 60 * 86400000)
  );
  const d = new Date(from);
  d.setHours(12, 0, 0, 0);
  let count = 0;
  let guard = 0;
  while (count < n && guard < 120) {
    d.setDate(d.getDate() + 1);
    guard += 1;
    if (isWorkingDay(d, holidays)) count += 1;
  }
  d.setHours(23, 59, 59, 999);
  return d;
};

// ---------------------------------------------------------------- verification cycle

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/**
 * The monthly verification cycle (PRD section 8): the first 5 working days of
 * the month. `day` is today's working-day number in the month (1, 2, …), or 0
 * on a non-working day before the first one.
 */
const getCycle = async (now = new Date()) => {
  const y = now.getFullYear();
  const m = now.getMonth();
  const days = await firstWorkingDays(y, m, VERIFY_WINDOW_DAYS + 1);
  const window = days.slice(0, VERIFY_WINDOW_DAYS);
  const last = window[window.length - 1] || new Date(y, m, 7, 12);
  const dueAt = new Date(last);
  dueAt.setHours(23, 59, 59, 999);
  const todayKey = localKey(now);
  const idx = days.findIndex((d) => localKey(d) === todayKey);
  const next = new Date(y, m + 1, 1);
  return {
    key: `${y}-${pad(m + 1)}`,
    month: MONTHS[m],
    label: `${MONTHS[m]} ${y}`,
    start: new Date(y, m, 1, 0, 0, 0, 0),
    opensOn: window[0] || new Date(y, m, 1, 12),
    dueAt,
    day: idx >= 0 ? idx + 1 : 0,
    open: now <= dueAt,
    overdue: now > dueAt,
    nextOpensOn: new Date(next.getFullYear(), next.getMonth(), 1, 12),
  };
};

/**
 * Does this asset need verifying in this cycle? Only allocated assets held
 * since before the month started (a new allocation is first checked next month).
 */
const needsCycle = (asset, cycle) =>
  normalizeStatus(asset.status) === STATUS.ALLOCATED &&
  !!asset.assignedTo &&
  (!asset.allocatedAt || new Date(asset.allocatedAt) < cycle.start);

/** Verified, Mismatch or Flagged count as done; anything else is Not verified. */
const verificationStatus = (asset, cycle) => {
  const v = asset.verification;
  if (!v || v.cycle !== cycle.key)
    return needsCycle(asset, cycle) ? 'Not verified' : 'Not due';
  return v.status || 'Verified';
};

module.exports = {
  ASSET_TYPES,
  OWNERSHIP_TYPES,
  CONDITIONS,
  DEFAULT_BRANDS,
  STATUS,
  STATUS_LABEL,
  normalizeStatus,
  DB_STATUS,
  storeCondition,
  conditionKey,
  storeType,
  normalizeType,
  isLaptop,
  photoSlots,
  REQUEST_KINDS,
  REQUEST_STATUS,
  OPEN_REQUEST,
  PRIORITIES,
  REQUEST_REASONS,
  REMOVAL_REASONS,
  REQUEST_STEP_WORKING_DAYS,
  APPROVAL_HOURS,
  WARRANTY_MONTHS,
  WARRANTY_OPTIONS,
  VERIFY_WINDOW_DAYS,
  approverEmails,
  reportCcEmails,
  isItAdmin,
  isSuperAdmin,
  canManage,
  isShivam,
  canDecideApprovals,
  isTeamLead,
  isHr,
  skipsTlStep,
  addWorkingDays,
  getCycle,
  needsCycle,
  verificationStatus,
  localKey,
};
