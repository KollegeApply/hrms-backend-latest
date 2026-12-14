/**
 * View Team (TL) and View User (HR): who is in scope, the 4 summary tiles,
 * the Status filter, and the per-person fields the tables show
 * (employment status, notice period, on notice).
 *
 * "On notice" = a resignation in progress: waiting for the TL, waiting for
 * HR, or approved by HR with the last working day not passed yet. HR
 * approval already sets the user's status to "resigned", so those people
 * are added back into scope here until their last working day.
 */
const Resignation = require('../models/resignationModel');
const { RESIGNATION_STATUS, storedValues } = require('../models/resignationModel');
const Department = require('../models/departmentModel');
const { getNoticePeriod } = require('../utility/employmentUtils');
const {
  EMPLOYMENT_TYPES,
  PROBATION_STATUS,
  NOTICE_PERIODS,
} = require('../utility/constants');

const ACTIVE_STATUSES = ['probation', 'onroll'];
const PENDING_RESIGNATION = storedValues(
  RESIGNATION_STATUS.TL_PENDING,
  RESIGNATION_STATUS.HR_PENDING
);
// HR approved: serving notice until the final last working day.
// Approved and still in clearance: the employee is serving notice until IT Admin clears.
const APPROVED_RESIGNATION = storedValues(RESIGNATION_STATUS.IN_CLEARANCE);

/** Tile keys sent by the frontend. */
const TEAM_VIEW_TILES = ['all', 'fulltime', 'probation', 'notice'];
/** Status filter values sent by the frontend. */
const TEAM_VIEW_STATUSES = ['probation', 'intern', 'full_time', 'full_time_head'];

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Resignations in progress, keyed by user id.
 * @returns {Promise<Map<string, {stage: string, lastWorkingDay: Date|null}>>}
 */
const getOnNoticeMap = async (userIds = null) => {
  const query = {
    $or: [
      { status: { $in: PENDING_RESIGNATION } },
      { status: { $in: APPROVED_RESIGNATION } },
    ],
  };
  if (Array.isArray(userIds)) query.userId = { $in: userIds };

  const rows = await Resignation.find(query)
    .select('userId status lastWorkingDay createdAt')
    .sort({ createdAt: -1 })
    .lean();

  const map = new Map();
  rows.forEach((r) => {
    const key = String(r.userId);
    if (map.has(key)) return; // newest first
    map.set(key, {
      stage:
        r.status === RESIGNATION_STATUS.TL_PENDING
          ? 'TL Pending'
          : PENDING_RESIGNATION.includes(r.status)
            ? 'HR Pending'
            : 'Serving notice',
      lastWorkingDay: r.lastWorkingDay || null,
    });
  });
  return map;
};

/** Everyone in scope: active employees plus anyone still on notice. */
const scopeCondition = (onNoticeIds) => ({
  $or: [
    { status: { $in: ACTIVE_STATUSES } },
    { _id: { $in: onNoticeIds } },
  ],
});

/** Condition for a tile. Counts and the table use the same rules. */
const tileCondition = (tile, onNoticeIds) => {
  switch (tile) {
    case 'fulltime':
      // Everyone not on probation: Intern, Full-time and Full-time head.
      return { status: 'onroll' };
    case 'probation':
      return { status: 'probation' };
    case 'notice':
      return { _id: { $in: onNoticeIds } };
    default:
      return null;
  }
};

/**
 * Condition for the Status filter. Users created before Employment type
 * existed have none: they count as Intern if their role is intern,
 * otherwise as Full-time.
 */
const statusViewCondition = (statusView) => {
  const noType = { employmentType: { $in: [null] } };
  switch (statusView) {
    case 'probation':
      return { status: 'probation' };
    case 'intern':
      return {
        status: 'onroll',
        $or: [
          { employmentType: EMPLOYMENT_TYPES.INTERN },
          { ...noType, role: 'intern' },
        ],
      };
    case 'full_time':
      return {
        status: 'onroll',
        $or: [
          { employmentType: EMPLOYMENT_TYPES.FULL_TIME },
          { ...noType, role: { $ne: 'intern' } },
        ],
      };
    case 'full_time_head':
      return { status: 'onroll', employmentType: EMPLOYMENT_TYPES.FULL_TIME_HEAD };
    default:
      return null;
  }
};

/** Search by name, employee ID or department name. */
const searchCondition = async (search) => {
  const term = String(search || '').trim();
  if (!term) return null;
  const rx = new RegExp(escapeRegex(term), 'i');
  const or = [{ firstName: rx }, { lastName: rx }, { email: rx }, { employeeId: rx }];

  const words = term.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const a = new RegExp(escapeRegex(words[0]), 'i');
    const b = new RegExp(escapeRegex(words[1]), 'i');
    or.push({ $and: [{ firstName: a }, { lastName: b }] });
    or.push({ $and: [{ firstName: b }, { lastName: a }] });
  }

  const depts = await Department.find({ name: rx, isDeleted: false }).select('_id').lean();
  if (depts.length) or.push({ department: { $in: depts.map((d) => d._id) } });

  return { $or: or };
};

/** Effective employment type, with the legacy fallback described above. */
const effectiveType = (user) => {
  if (user?.employmentType) return user.employmentType;
  return user?.role === 'intern' ? EMPLOYMENT_TYPES.INTERN : EMPLOYMENT_TYPES.FULL_TIME;
};

const TYPE_LABEL = {
  [EMPLOYMENT_TYPES.INTERN]: 'Intern',
  [EMPLOYMENT_TYPES.FULL_TIME]: 'Full-time',
  [EMPLOYMENT_TYPES.FULL_TIME_HEAD]: 'Full-time head',
  [EMPLOYMENT_TYPES.FREELANCER]: 'Freelancer',
};


/** Fields the tables show for one person. */
const buildTeamViewInfo = (user, onNotice) => {
  let employmentStatus;
  if (user?.status === 'probation') employmentStatus = 'Probation';
  else if (user?.status === 'onroll') employmentStatus = TYPE_LABEL[effectiveType(user)];
  else if (user?.status === 'terminated') employmentStatus = 'Terminated';
  else if (user?.status === 'absconded') employmentStatus = 'Absconding';
  else employmentStatus = user?.employmentType ? TYPE_LABEL[user.employmentType] : 'Resigned';

  const confirmed = user?.status === 'onroll' || user?.probationStatus === PROBATION_STATUS.CONFIRMED;
  const noticePeriod =
    user?.noticePeriod ||
    (confirmed
      ? getNoticePeriod(effectiveType(user), PROBATION_STATUS.CONFIRMED)
      : NOTICE_PERIODS.DAYS_15);

  return {
    employmentStatus,
    noticePeriod,
    isOnNotice: Boolean(onNotice),
    resignationStage: onNotice?.stage || null,
    lastWorkingDay: onNotice?.lastWorkingDay || null,
  };
};

/** Sets `teamView` on each user document (kept by the User toJSON transform). */
const attachTeamViewInfo = (users, onNoticeMap) => {
  (users || []).forEach((u) => {
    const id = String(u?._id || u?.id);
    u.teamView = buildTeamViewInfo(u, onNoticeMap.get(id));
  });
};

/**
 * Tile counts for a scope. They always show the full scope and don't
 * change with the filter bar.
 */
const getTileCounts = async (User, baseQuery, onNoticeIds) => {
  const scoped = { $and: [baseQuery, scopeCondition(onNoticeIds)] };
  const count = (cond) => User.countDocuments(cond ? { $and: [scoped, cond] } : scoped);
  const [total, fulltime, probation, notice] = await Promise.all([
    count(null),
    count(tileCondition('fulltime', onNoticeIds)),
    count(tileCondition('probation', onNoticeIds)),
    count(tileCondition('notice', onNoticeIds)),
  ]);
  return { total, fulltime, probation, notice };
};

module.exports = {
  TEAM_VIEW_TILES,
  TEAM_VIEW_STATUSES,
  getOnNoticeMap,
  scopeCondition,
  tileCondition,
  statusViewCondition,
  searchCondition,
  attachTeamViewInfo,
  getTileCounts,
};
