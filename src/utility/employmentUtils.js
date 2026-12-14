const {
  EMPLOYMENT_TYPES,
  PROBATION_STATUS,
  NOTICE_PERIODS,
} = require('./constants');

/** Probation lasts this many months from the hire date, for every employment type. */
const PROBATION_MONTHS = 6;

/** Notice period once the probation review confirms the employee. */
const NOTICE_AFTER_PROBATION = {
  [EMPLOYMENT_TYPES.CONTRACT]: NOTICE_PERIODS.DAYS_30,
  [EMPLOYMENT_TYPES.FREELANCER]: NOTICE_PERIODS.DAYS_30,

  [EMPLOYMENT_TYPES.INTERN]: NOTICE_PERIODS.DAYS_15,
  [EMPLOYMENT_TYPES.FULL_TIME]: NOTICE_PERIODS.DAYS_30,
  [EMPLOYMENT_TYPES.FULL_TIME_HEAD]: NOTICE_PERIODS.DAYS_60,
};

/** Notice period while on probation (any employment type). */
const NOTICE_DURING_PROBATION = NOTICE_PERIODS.DAYS_15;

/** Hire date + 6 months. Returns null when there is no valid hire date. */
const getProbationEndDate = (hireDate) => {
  if (!hireDate) return null;
  const start = new Date(hireDate);
  if (Number.isNaN(start.getTime())) return null;
  // Clamp to the last day of the month, so 31 Aug + 6 months = 28/29 Feb.
  const end = new Date(start);
  end.setDate(1);
  end.setMonth(end.getMonth() + PROBATION_MONTHS);
  const lastDay = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
  end.setDate(Math.min(start.getDate(), lastDay));
  return end;
};

/** Current notice period for an employment type and probation status. */
const getNoticePeriod = (employmentType, probationStatus) => {
  if (probationStatus === PROBATION_STATUS.CONFIRMED) {
    return NOTICE_AFTER_PROBATION[employmentType] || NOTICE_DURING_PROBATION;
  }
  return NOTICE_DURING_PROBATION;
};

/** Days in a notice period label: '30 days' → 30, older '1 month' → 30, '2 months' → 60. */
const noticePeriodDays = (label) => {
  const m = String(label || '').match(/^(\d+)\s*(day|month)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return /month/i.test(m[2]) ? n * 30 : n;
};

module.exports = {
  PROBATION_MONTHS,
  noticePeriodDays,
  NOTICE_AFTER_PROBATION,
  NOTICE_DURING_PROBATION,
  getProbationEndDate,
  getNoticePeriod,
};
