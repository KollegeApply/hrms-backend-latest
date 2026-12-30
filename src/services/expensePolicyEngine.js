/**
 * expensePolicyEngine — evaluates expense lines against the KollegeApply
 * Travel & Expense Policy. Every number comes from expensePolicyConstants, so
 * the classic module and Expense v2 enforce the same caps.
 *
 * Caps inform: they tag a line in-policy / out-of-policy with the reasons and
 * never block filing (the approver decides). Only the filing deadline blocks.
 * Everything here is pure (no DB access) — callers pass the month's lines in.
 */
const C = require('../utility/expensePolicyConstants');

const REJECTED_STATUSES = ['tl-rejected', 'zonal-rejected', 'expense-rejected'];
const APPROVED_STATUSES = ['expense-approved', 'paid'];
const PERSONAL_VEHICLES = ['2 Wheeler', '4 Wheeler'];
const INTERCITY_SUBCATEGORIES = ['Train', 'Flight'];

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sum = (lines) => round(lines.reduce((s, l) => s + (Number(l.amount) || 0), 0));

/* ---------------- IST calendar helpers ---------------- */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function istParts(d) {
  const t = new Date(new Date(d).getTime() + IST_OFFSET_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, day: t.getUTCDate() };
}
/** YYYY-MM-DD of the IST calendar day. */
function istDay(d) {
  const p = istParts(d);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
/** Instant of `day`/`hour` IST in a month (month may overflow, e.g. 13). */
function istInstant(y, m, day, hour = 0) {
  return new Date(Date.UTC(y, m - 1, day, hour, 0, 0) - IST_OFFSET_MS);
}
/** [start, end) of an IST calendar month. */
function istMonthWindow(y, m) {
  return { start: istInstant(y, m, 1), end: istInstant(y, m + 1, 1) };
}

/* ---------------- Classification ---------------- */
function bandFor(user) {
  const b = (user?.expenseBand || 'K4').toUpperCase();
  return ['K1', 'K2', 'K3', 'K4'].includes(b) ? b : 'K4';
}
const roleCategory = (band) => C.EXPENSE_ROLE_CATEGORY[band] || 'Account Manager';
const isAccountManager = (band) => band === 'K3' || band === 'K4';
const perMeetingCap = (band) => C.BASE_LOCATION_TRAVEL_PER_MEETING_CAP[band] ?? 250;
const outstationAddon = (band, mandateCompleted) =>
  mandateCompleted ? C.OUTSTATION_LOCAL_ADDON_CAP[band] || 0 : 0;
const monthlyCap = (band, mandateCompleted) =>
  C.BASE_LOCATION_TRAVEL_MONTHLY_CAP + outstationAddon(band, mandateCompleted);

/** One KAAP ID + date = one meeting. Null when the line isn't tied to a meeting. */
function meetingKey(line) {
  const kapp = String(line.crmAccountId || line.kappId || '').trim();
  if (kapp) return `${kapp}|${istDay(line.date)}`;
  return line.crmMeetingId ? `m:${line.crmMeetingId}` : null;
}

/** Group of v2 lines without a CRM meeting, even when they carry a typed KAAP ID. */
const NON_MEETING_GROUP = 'non-meeting';
/**
 * Filed in v2 without a meeting. The per-meeting cap still applies to its account
 * and day (so a meeting's cap can't be split up), but it is never counted as a meeting.
 */
const isNonMeeting = (line) => !line.crmMeetingId && line.expenseGroupId === NON_MEETING_GROUP;

/** Travel is intracity unless it is marked outstation (or is a train / flight). */
function isIntracityTravel(line) {
  return (
    line.type === 'Travel' &&
    line.tripContext !== C.TRIP_CONTEXTS.OUTSTATION &&
    !INTERCITY_SUBCATEGORIES.includes(line.subCategory)
  );
}
/** Local commute in an outstation city — met only by the conditional add-on. */
function isOutstationLocal(line) {
  return (
    line.type === 'Travel' &&
    line.tripContext === C.TRIP_CONTEXTS.OUTSTATION &&
    C.OUTSTATION_LOCAL_COMMUTE_SUBCATEGORIES.includes(line.subCategory)
  );
}

/** Head bucket for a line (used for bifurcations). */
function headOf(line) {
  if (line.type === 'Travel') {
    if (isIntracityTravel(line)) return 'conveyance';
    return isOutstationLocal(line) ? 'outstation' : 'intercity';
  }
  if (line.type === 'Food') return 'food';
  if (line.type === 'Stay') return 'stay';
  if (line.type === 'Mobile Bill') return 'mobile';
  if (line.type === 'Technical Tools') return 'tools';
  if (line.type === 'Team Lunch') return 'team';
  if (line.subCategory === 'Hotel Accommodation') return 'hotel';
  if (line.subCategory === 'Flight') return 'intercity';
  return 'misc';
}

const foodTier = (line) => (line.subCategory === 'Non-Metro' ? 'nonMetro' : 'metro');
const hotelTier = (line) => (line.cityTier === 'Non-Metro' ? 'nonMetro' : 'metro');

/** Reason this intracity line is not reimbursable at all, or null. */
function notReimbursable(line, band) {
  if (!isIntracityTravel(line)) return null;
  if (isAccountManager(band) && C.AM_DISALLOWED_INTRACITY_SUBCATEGORIES.includes(line.subCategory)) {
    return {
      rule: 'travel-mode-not-allowed',
      label: 'Travel mode not allowed for your role',
      message: `${line.subCategory} is not allowed for an Account Manager (Bus, Auto, Metro and personal 2-wheeler only).`,
    };
  }
  const endpoint = line.tripLeg === C.TRIP_LEGS.RETURN ? line.tripReturnTo : line.tripOrigin;
  if (endpoint && endpoint !== C.TRIP_ORIGINS.OFFICE) {
    return {
      rule: 'trip-origin-not-office',
      label: 'Route not reimbursable',
      message: 'Only Office → Client → Office travel is reimbursable. Home-leg and unplanned travel is not.',
    };
  }
  return null;
}

/** Amount for a personal vehicle at the policy per-km rate; null for other modes. */
function personalVehicleAmount(line, band) {
  if (line.type !== 'Travel' || !PERSONAL_VEHICLES.includes(line.subCategory)) return null;
  const rate = C.travelPerKmRate(line.subCategory, band);
  return { rate, amount: round(Number(line.distanceKm) * rate) };
}

function requiresReceipt(line) {
  return (
    Number(line.amount) >= C.ATTACHMENT_THRESHOLD_AMOUNT ||
    ['Mobile Bill', 'Technical Tools', 'Team Lunch'].includes(line.type) ||
    (line.type === 'Miscellaneous' && ['Client Gifting', 'Client Lunch'].includes(line.subCategory))
  );
}

/**
 * What a line still needs before it can go for approval, or null. New lines are
 * checked when saved; this catches drafts saved before a detail became mandatory.
 */
function missingDetail(line) {
  if (requiresReceipt(line) && !line.attachments?.length && !line.attachmentUrl) return 'a receipt';
  if (line.type === 'Travel' && !line.destination) return 'the destination';
  if (line.type === 'Team Lunch' && !line.attendeeUserIds?.length) return 'the attendees';
  return null;
}

/**
 * Tag one line. `monthLines` are all of the person's live (not deleted, not
 * rejected) lines of the same IST month, including this one, so shared caps
 * (per meeting, per day, per month) see the full total.
 */
function tagLine(line, band, { monthLines = [line], mandateCompleted = false } = {}) {
  const breaches = [];
  const add = (rule, label, capAmount, enteredAmount, message) =>
    breaches.push({ rule, label, capAmount, enteredAmount: round(enteredAmount), message });

  const blocked = notReimbursable(line, band);
  if (blocked) add(blocked.rule, blocked.label, 0, line.amount, blocked.message);

  if (isIntracityTravel(line)) {
    const intracity = monthLines.filter(isIntracityTravel);
    const key = meetingKey(line);
    if (key) {
      const cap = perMeetingCap(band);
      const total = sum(intracity.filter((l) => meetingKey(l) === key));
      if (total > cap) {
        add('base-location-travel-per-meeting', 'Per-meeting cap', cap, total,
          `₹${total} claimed for this meeting is over the ₹${cap} per-meeting cap.`);
      }
    }
    const monthTotal = sum(intracity);
    const cap = C.BASE_LOCATION_TRAVEL_MONTHLY_CAP;
    if (monthTotal > cap) {
      add('base-location-travel-monthly', 'Monthly cap', cap, monthTotal,
        `Intracity travel this month is ₹${monthTotal}, over the ₹${cap} monthly cap.`);
    }
  }

  if (isOutstationLocal(line)) {
    const cap = outstationAddon(band, mandateCompleted);
    const total = sum(monthLines.filter(isOutstationLocal));
    if (total > cap) {
      add('outstation-local-addon', 'Outstation add-on', cap, total,
        mandateCompleted
          ? `Outstation local commute this month is ₹${total}, over the ₹${cap} add-on.`
          : 'The outstation mandate is not marked complete for this month, so the add-on is withheld.');
    }
  }

  if (line.type === 'Food') {
    const cap = C.FOOD_DAILY_CAP[band][foodTier(line)];
    const day = istDay(line.date);
    const total = sum(monthLines.filter(
      (l) => l.type === 'Food' && foodTier(l) === foodTier(line) && istDay(l.date) === day));
    if (total > cap) {
      add('food-daily', 'Food daily cap', cap, total, `Food for this day is ₹${total}, over the ₹${cap} daily cap.`);
    }
  }

  if (headOf(line) === 'hotel') {
    const cap = C.HOTEL_PER_NIGHT_CAP[band][hotelTier(line)];
    if (Number(line.amount) > cap) {
      add('hotel-per-night', 'Hotel per-night cap', cap, line.amount,
        `₹${line.amount} is over the ₹${cap} per-night hotel cap.`);
    }
  }

  if (line.type === 'Mobile Bill') {
    const cap = C.MOBILE_BILL_FIXED_AMOUNT;
    const total = sum(monthLines.filter((l) => l.type === 'Mobile Bill'));
    if (total > cap) {
      add('mobile-bill-monthly', 'Mobile bill limit', cap, total,
        `Mobile bills this month are ₹${total}, over the ₹${cap} monthly limit.`);
    }
  }

  if (requiresReceipt(line) && !line.attachments?.length && !line.attachmentUrl) {
    add('receipt-missing', 'Receipt missing', undefined, line.amount,
      'Attach a receipt. It is required for this expense.');
  }

  return {
    policyTag: breaches.length ? C.EXPENSE_POLICY_TAGS.OUT_OF_POLICY : C.EXPENSE_POLICY_TAGS.IN_POLICY,
    policyBreaches: breaches,
  };
}

/**
 * Finally sanctioned amount of a line. Claims approved in the classic module
 * carry no approvedAmount — they were approved in full.
 */
function approvedOf(line) {
  if (!APPROVED_STATUSES.includes(line.status)) return 0;
  return Number(line.approvedAmount ?? line.amount) || 0;
}

/** Total allowed when every group of lines shares one cap. */
function cappedByGroup(lines, keyOf, capOf) {
  const groups = {};
  for (const l of lines) {
    const k = keyOf(l);
    (groups[k] = groups[k] || { total: 0, cap: capOf(l) }).total += Number(l.amount) || 0;
  }
  return Object.values(groups).reduce((s, g) => s + Math.min(g.total, g.cap), 0);
}

/**
 * Evaluate a whole month of lines for one person: filed vs as-per-policy,
 * meeting averages and bifurcation. filed = policyTotal + outOfPolicyTotal.
 */
function evaluateMonthly(lines, band, { mandateCompleted = false } = {}) {
  const cap = perMeetingCap(band);
  const filed = sum(lines);
  const heads = {};
  for (const l of lines) (heads[headOf(l)] = heads[headOf(l)] || []).push(l);

  // Intracity: per-meeting cap first, then the monthly cap. A disallowed mode
  // or route is not reimbursable at all, so it adds nothing to the policy amount.
  const travel = heads.conveyance || [];
  const byMeeting = {};
  const modeBreaches = [];
  let looseAllowed = 0; // intracity travel with no meeting: only the monthly cap applies
  for (const l of travel) {
    const amt = Number(l.amount) || 0;
    const blocked = notReimbursable(l, band);
    const label = l.meetingName || l.instituteName || l.kappId || istDay(l.date);
    if (blocked) modeBreaches.push({ subCategory: l.subCategory || 'Travel', amount: amt, message: blocked.message, meeting: label });
    const key = meetingKey(l);
    if (!key) {
      if (!blocked) looseAllowed += amt;
      continue;
    }
    const g = (byMeeting[key] = byMeeting[key] || { total: 0, allowed: 0, label });
    g.total += amt;
    if (!blocked) g.allowed += amt;
  }
  const overMeeting = Object.entries(byMeeting)
    .filter(([, g]) => g.total > cap)
    .map(([meeting, g]) => ({ meeting, label: g.label, spent: round(g.total), cap, over: round(g.total - cap) }));
  const withinMeetingCaps =
    looseAllowed + Object.values(byMeeting).reduce((s, g) => s + Math.min(g.allowed, cap), 0);
  const intracityFiled = sum(travel);
  const intracityPolicy = Math.min(withinMeetingCaps, C.BASE_LOCATION_TRAVEL_MONTHLY_CAP);

  const policyByHead = {
    conveyance: intracityPolicy,
    outstation: Math.min(sum(heads.outstation || []), outstationAddon(band, mandateCompleted)),
    food: cappedByGroup(heads.food || [], (l) => `${istDay(l.date)}|${foodTier(l)}`, (l) => C.FOOD_DAILY_CAP[band][foodTier(l)]),
    hotel: (heads.hotel || []).reduce((s, l) => s + Math.min(Number(l.amount) || 0, C.HOTEL_PER_NIGHT_CAP[band][hotelTier(l)]), 0),
    mobile: Math.min(sum(heads.mobile || []), C.MOBILE_BILL_FIXED_AMOUNT),
  };

  const byHead = {};
  for (const [head, hl] of Object.entries(heads)) {
    const headFiled = sum(hl);
    byHead[head] = {
      filed: headFiled,
      policy: round(policyByHead[head] ?? headFiled),
      approved: round(hl.reduce((s, l) => s + approvedOf(l), 0)),
      count: hl.length,
    };
  }
  const headRows = Object.values(byHead);
  const policyTotal = round(headRows.reduce((s, h) => s + h.policy, 0));
  const meetings = new Set(lines.filter((l) => !isNonMeeting(l)).map(meetingKey).filter(Boolean)).size;

  return {
    band,
    roleCategory: roleCategory(band),
    perMeetingCap: cap,
    monthlyCap: monthlyCap(band, mandateCompleted),
    mandateCompleted,
    filed,
    approved: round(headRows.reduce((s, h) => s + h.approved, 0)),
    policyTotal,
    outOfPolicyTotal: round(filed - policyTotal),
    approvedWithinPolicy: round(headRows.reduce((s, h) => s + Math.min(h.approved, h.policy), 0)),
    compliancePct: filed > 0 ? Math.round((policyTotal / filed) * 100) : 100,
    meetings,
    avgCostPerMeeting: meetings ? Math.round(intracityFiled / meetings) : 0,
    meetingsWithinCap: meetings - overMeeting.length,
    intracityFiled,
    intracityPolicy: round(intracityPolicy),
    overMeeting,
    modeBreaches,
    byHead,
  };
}

/* ---------------- Filing deadlines (2nd submit / 4th TL approve / 15th pay) ---------------- */
/**
 * A month's claims must be submitted by the 2nd (17:00 IST) of the next month;
 * after that the month is closed.
 */
function submissionStatus(expenseDate, now = new Date()) {
  const e = istParts(expenseDate);
  const n = istParts(now);
  const deadline = istInstant(e.y, e.m + 1, C.EXPENSE_SUBMISSION_DEADLINE_DAY, C.EXPENSE_SUBMISSION_DEADLINE_HOUR_IST);
  const tooOld = e.y * 12 + e.m < n.y * 12 + n.m - 1;
  const late = new Date(now) > deadline;
  return { deadline, late, tooOld, ok: !late && !tooOld };
}

/**
 * Dates for the filing-window banner. While last month is still open these are
 * its deadlines; afterwards they roll over to the current month's cycle.
 */
function filingWindow(now = new Date()) {
  const n = istParts(now);
  const thisCycle = istInstant(n.y, n.m, C.EXPENSE_SUBMISSION_DEADLINE_DAY, C.EXPENSE_SUBMISSION_DEADLINE_HOUR_IST);
  const previousMonthOpen = new Date(now) <= thisCycle;
  const dueMonth = previousMonthOpen ? n.m : n.m + 1;
  const claim = istParts(istInstant(n.y, dueMonth - 1, 1));
  return {
    previousMonthOpen,
    claimMonth: { month: claim.m, year: claim.y },
    submissionDeadline: istInstant(n.y, dueMonth, C.EXPENSE_SUBMISSION_DEADLINE_DAY, C.EXPENSE_SUBMISSION_DEADLINE_HOUR_IST),
    tlApprovalDeadline: istInstant(n.y, dueMonth, 4),
    paymentDate: istInstant(n.y, dueMonth, 15),
  };
}

module.exports = {
  REJECTED_STATUSES,
  APPROVED_STATUSES,
  round,
  istParts,
  istDay,
  istMonthWindow,
  bandFor,
  roleCategory,
  isAccountManager,
  perMeetingCap,
  monthlyCap,
  meetingKey,
  NON_MEETING_GROUP,
  isNonMeeting,
  isIntracityTravel,
  headOf,
  personalVehicleAmount,
  requiresReceipt,
  missingDetail,
  tagLine,
  approvedOf,
  evaluateMonthly,
  submissionStatus,
  filingWindow,
};
