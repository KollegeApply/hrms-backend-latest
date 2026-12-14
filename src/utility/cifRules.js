/*
 * CIF rules by Employment Type, server side.
 *
 * Reads src/config/cifFieldRules.json, the same rules the frontend reads from
 * hrms-frontend-latest/constants/cifFieldRules.json (keep both copies identical).
 * The frontend reader is constants/cifRules.js; this file mirrors it.
 *
 * "ctx" is who the form belongs to: { employeeStatus | employmentType, esicRequired }.
 */
const RULES = require('../config/cifFieldRules.json');

const FIELDS = new Map(RULES.fields.map((f) => [f.path, f]));

const JOB_LABELS = {
  organization: 'Organization',
  jobTitle: 'Job Title',
  from: 'From',
  to: 'To',
};

const getPath = (obj, path) =>
  String(path)
    .split('.')
    .reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);

/** fullTime | intern | freelancer | contract. Unknown or empty types read as Full time. */
const cifTypeKey = (ctx) => {
  const raw = String((ctx && (ctx.employeeStatus || ctx.employmentType)) || '').trim().toLowerCase();
  return RULES.employmentTypes[raw] || RULES.defaultType;
};

const isEmptyValue = (v) => {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (v instanceof Date) return Number.isNaN(v.getTime());
  return false;
};

/** Fresher = Work Experience (Years) is exactly 0. */
const isFresher = (values) => {
  const w = values && values.personalInfo ? values.personalInfo.workExp : undefined;
  if (isEmptyValue(w)) return false;
  const n = Number(w);
  return !Number.isNaN(n) && n === 0;
};

const matches = (value, expected) => {
  if (expected === true || expected === 'yes') return value === true || value === 'yes';
  if (expected === false || expected === 'no') return value === false || value === 'no';
  return String(value == null ? '' : value) === String(expected == null ? '' : expected);
};

const showIfMet = (showIf, values, ctx) => {
  if (!showIf) return true;
  const value = showIf.candidate ? ctx && ctx[showIf.candidate] : getPath(values, showIf.path);
  if (Object.prototype.hasOwnProperty.call(showIf, 'notEquals')) return !matches(value, showIf.notEquals);
  return matches(value, showIf.equals);
};

const resolve = (entry, values, ctx) => {
  const base = entry[cifTypeKey(ctx)] || 'required';
  if (base === 'hidden') return 'hidden';
  if (!showIfMet(entry.showIf, values, ctx)) return 'hidden';
  if (base === 'requiredUnlessFresher') return isFresher(values) ? 'optional' : 'required';
  return base;
};

/**
 * "required" | "optional" | "hidden" for a path, or null when the rules don't
 * cover it. Employment entries follow the Employment row: hidden with it,
 * otherwise Organization / Job Title / From / To are required in each job.
 */
const fieldRule = (path, values, ctx) => {
  const p = String(path || '');
  const job = p.match(/^employment\.(\d+)(?:\.(.+))?$/);
  if (job) {
    if (fieldRule('employment', values, ctx) === 'hidden') return 'hidden';
    if (!job[2]) return 'optional';
    return RULES.employmentJobRequired.includes(job[2]) ? 'required' : 'optional';
  }
  const entry = FIELDS.get(p);
  return entry ? resolve(entry, values, ctx) : null;
};

/** A section is hidden when every row in it is hidden by the type or a candidate setting. */
const isSectionVisible = (sectionKey, ctx) => {
  const rows = RULES.fields.filter((f) => f.path === sectionKey || f.path.startsWith(`${sectionKey}.`));
  if (!rows.length) return true;
  return rows.some((f) => {
    const base = f[cifTypeKey(ctx)] || 'required';
    if (base === 'hidden') return false;
    if (f.showIf && f.showIf.candidate) return showIfMet(f.showIf, {}, ctx);
    return true;
  });
};

/** Whether a review / send-back path is still asked of this candidate. */
const isPathVisible = (path, values, ctx) => {
  const p = String(path || '');
  if (!p.startsWith('employment') && !isSectionVisible(p.split('.')[0], ctx)) return false;
  return fieldRule(p, values, ctx) !== 'hidden';
};

/** Whether "ESIC Required" may be ticked for this Employment Type. */
const esicAllowedFor = (employeeStatus) =>
  isSectionVisible('esicDetails', { employeeStatus, esicRequired: true });

/** Required items still missing in a full submission: [{ path, label }]. */
const missingItems = (values, ctx) => {
  const missing = [];
  RULES.fields.forEach((f) => {
    if (f.path === 'employment') return;
    if (resolve(f, values, ctx) !== 'required') return;
    if (isEmptyValue(getPath(values, f.path))) missing.push({ path: f.path, label: f.label });
  });
  const jobRule = fieldRule('employment', values, ctx);
  if (jobRule !== 'hidden') {
    const jobs = Array.isArray(values && values.employment) ? values.employment : [];
    if (jobRule === 'required' && jobs.length === 0) {
      missing.push({ path: 'employment', label: 'At least one previous job' });
    }
    jobs.forEach((job, i) => {
      RULES.employmentJobRequired.forEach((k) => {
        if (isEmptyValue(job && job[k])) {
          missing.push({ path: `employment.${i}.${k}`, label: `Employment ${i + 1} ${JOB_LABELS[k] || k}` });
        }
      });
    });
  }
  return missing;
};

const setIn = (obj, parts, i, value) => {
  const copy = Array.isArray(obj) ? [...obj] : { ...(obj || {}) };
  copy[parts[i]] = i === parts.length - 1 ? value : setIn(obj ? obj[parts[i]] : undefined, parts, i + 1, value);
  return copy;
};

/**
 * A copy of a full submission with everything this candidate isn't asked
 * emptied (by Employment Type or by an earlier answer), so it is never checked.
 */
const withoutHidden = (values, ctx) => {
  let out = values || {};
  RULES.fields.forEach((f) => {
    if (resolve(f, values, ctx) !== 'hidden') return;
    if (f.path === 'employment') {
      const jobs = getPath(out, 'employment');
      if (Array.isArray(jobs) && jobs.length) out = { ...out, employment: [] };
      return;
    }
    if (isEmptyValue(getPath(out, f.path))) return;
    out = setIn(out, f.path.split('.'), 0, '');
  });
  return out;
};

/**
 * Follow-up answers hidden by an earlier "No" (UAN, relation, medical,
 * conviction and court details), for this data. Saving clears them.
 */
const hiddenAnswerPaths = (values, ctx) =>
  RULES.fields.filter((f) => f.clearWhenHidden && !showIfMet(f.showIf, values, ctx)).map((f) => f.path);

module.exports = {
  CIF_RULES: RULES,
  cifTypeKey,
  esicAllowedFor,
  fieldRule,
  getPath,
  hiddenAnswerPaths,
  isFresher,
  isPathVisible,
  isSectionVisible,
  missingItems,
  withoutHidden,
};
