/**
 * Working days for approval deadlines: Sundays, weekly-off Saturdays and
 * every holiday in All Holidays are skipped.
 */
const Holiday = require('../models/holidayModel');
const { isWeeklyOff } = require('./common');

const pad = (n) => String(n).padStart(2, '0');
const localKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const getHolidayKeys = async (from, to) => {
  const rows = await Holiday.find({
    isDeleted: false,
    date: { $gte: new Date(from.getTime() - 86400000), $lte: new Date(to.getTime() + 86400000) },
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

/**
 * End of working day `n`, where day 1 is the first working day after `start`.
 * E.g. submitted on a Friday with Saturday off → Monday is day 1.
 */
const workingDayDeadline = async (start, n = 5) => {
  const from = new Date(start);
  const holidays = await getHolidayKeys(from, new Date(from.getTime() + 60 * 86400000));
  const d = new Date(from);
  d.setHours(12, 0, 0, 0);
  let count = 0;
  let guard = 0;
  while (count < n && guard < 120) {
    d.setDate(d.getDate() + 1);
    guard += 1;
    if (!isWeeklyOff(d) && !holidays.has(localKey(d))) count += 1;
  }
  d.setHours(23, 59, 59, 999);
  return d;
};

/** The working day just before `date` (noon, local time). */
const previousWorkingDay = async (date) => {
  const d = new Date(date);
  const holidays = await getHolidayKeys(new Date(d.getTime() - 60 * 86400000), d);
  d.setHours(12, 0, 0, 0);
  let guard = 0;
  do {
    d.setDate(d.getDate() - 1);
    guard += 1;
  } while ((isWeeklyOff(d) || holidays.has(localKey(d))) && guard < 60);
  return d;
};

/** Same calendar day (local time). */
const sameDay = (a, b) => localKey(new Date(a)) === localKey(new Date(b));

module.exports = { workingDayDeadline, previousWorkingDay, sameDay, localKey };
