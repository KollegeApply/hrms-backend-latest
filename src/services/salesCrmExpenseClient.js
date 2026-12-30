/**
 * salesCrmExpenseClient — read-only HRMS → Sales CRM client.
 *
 * Talks to the CRM's token-authenticated HRMS surface
 * (`/integrations/hrms/expenses/*`), sending the shared secret HRMS_API_KEY
 * in the `X-KAPP-HRMS-Token` header. It is the same key the CRM uses to call
 * our /external/sales-crm routes. HRMS only reads meetings, collections and
 * revenue plans from the CRM; expense data is never written back.
 *
 * Reads fail soft ({ ok: false }) so a CRM outage never breaks the module.
 */
const axios = require('axios');
const logger = require('../config/logger');

const PREFIX = '/integrations/hrms/expenses';
const PAGE_SIZE = 50; // the most the CRM returns per call

/** Why a call failed, so the screen can say something more useful than "unreachable". */
function failureReason(err) {
  const { status, data } = err.response || {};
  if (data?.code === 'EMPLOYEE_NOT_FOUND') return 'NO_CRM_USER';
  // Reached the CRM, but its side of the link is off, has another key, or lacks this endpoint.
  if (status === 401 || status === 404 || data?.code === 'DISABLED') return 'CRM_NOT_LINKED';
  return 'CRM_UNREACHABLE';
}

async function get(path, params) {
  const base = (process.env.CRM_API_BASE_URL || '').replace(/\/$/, '');
  const token = process.env.HRMS_API_KEY || '';
  if (!base || !token) return { ok: false, reason: 'CRM_NOT_LINKED', data: null };
  try {
    const { data } = await axios.get(`${base}${PREFIX}${path}`, {
      params,
      timeout: 8000,
      headers: { 'X-KAPP-HRMS-Token': token },
    });
    return { ok: true, data };
  } catch (err) {
    logger.warn(`[crm] GET ${path} failed: ${err.message} ${err.response?.data?.message || ''}`);
    return { ok: false, reason: failureReason(err), data: null };
  }
}

/** The employee's own CRM meetings (host or attendee). `from` / `to` are YYYY-MM-DD. */
async function getMeetings(email, { from, to } = {}) {
  const meetings = new Map();
  let until = to;
  for (;;) {
    const res = await get('/meetings', { employee_email: email, from, to: until, limit: PAGE_SIZE });
    if (!res.ok) return { ...res, data: [] };
    const page = res.data?.data || [];
    const before = meetings.size;
    page.forEach((m) => meetings.set(String(m.meeting_id), m));
    // Newest first: a full page means there may be older ones, so ask again up to its last day.
    if (page.length < PAGE_SIZE || meetings.size === before) break;
    until = String(page[page.length - 1].meeting_date).slice(0, 10);
  }
  return { ok: true, data: [...meetings.values()] };
}

/** Per-meeting expected cost, account names, collections and revenue plans. */
async function getInsights({ team } = {}) {
  const res = await get('/insights', { team });
  return { ...res, data: res.data || {} };
}

module.exports = { getMeetings, getInsights };
