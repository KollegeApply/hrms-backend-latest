/**
 * Assets module emails (PRD section 10). Every email is logged in AssetLog
 * with its template, recipients and whether it went out. A failed send never
 * undoes the action that triggered it.
 */
const User = require('../models/userModel');
const AssetLog = require('../models/assetLogModel');
const Helper = require('../utility/helper');
const logger = require('../config/logger');
const { approverEmails, reportCcEmails } = require('../utility/assetRules');
const { EMPLOYEE_STATUS, getTeamEmailConfig } = require('../utility/constants');

const DEFAULT_TEAM = process.env.ASSET_MAIL_TEAM || 'KAP';

const escapeHtml = (s = '') =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const fullName = (u) => `${u?.firstName || ''} ${u?.lastName || ''}`.trim();

const fmtDate = (d) =>
  d
    ? new Date(d).toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      })
    : '—';
const fmtDateTime = (d) =>
  d
    ? new Date(d).toLocaleString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';

const frontendUrl = (path) =>
  `${(process.env.HRMS_FRONTEND_URL || '').replace(/\/$/, '')}${path}`;

const uniqueEmails = (list) => [
  ...new Set(
    (list || [])
      .map((e) =>
        String(e || '')
          .trim()
          .toLowerCase()
      )
      .filter((e) => e.includes('@'))
  ),
];

const html = (lines, action, table) => `
  <div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
    ${lines.map((l) => `<p>${l}</p>`).join('')}
    ${table || ''}
    ${
      action
        ? `<p><a href="${action.href}" style="display:inline-block;background:#16324F;color:#fff;padding:8px 16px;border-radius:6px;text-decoration:none;">${escapeHtml(action.label)}</a></p>`
        : ''
    }
    <p>Regards,<br/>HRMS · IT Admin</p>
  </div>`;

const htmlTable = (heads, rows) => `
  <table cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px;margin:8px 0;">
    <tr>${heads.map((h) => `<th style="background:#16324F;color:#fff;text-align:left;border:1px solid #16324F;">${escapeHtml(h)}</th>`).join('')}</tr>
    ${rows
      .map(
        (r) =>
          `<tr>${r.map((c) => `<td style="border:1px solid #ddd;">${escapeHtml(c)}</td>`).join('')}</tr>`
      )
      .join('')}
  </table>`;

/** Active IT Admins (role IT) plus the IT mailbox of the team, if set. */
const itAdminEmails = async () => {
  const users = await User.find({
    role: 'IT',
    isLoginDisabled: { $ne: true },
    status: { $nin: [EMPLOYEE_STATUS.TERMINATED, EMPLOYEE_STATUS.ABSCONDED] },
  })
    .select('email')
    .lean();
  let box = [];
  try {
    box = [getTeamEmailConfig(DEFAULT_TEAM)?.IT_EMAIL];
  } catch {
    box = [];
  }
  return uniqueEmails([...users.map((u) => u.email), ...box]);
};

/** Sends one email and logs it. Never throws. */
const send = async ({
  template,
  to,
  cc = [],
  subject,
  body,
  team,
  attachments,
  asset,
  ticket,
  approval,
  actor,
}) => {
  const toList = uniqueEmails(to);
  const toSet = new Set(toList);
  const ccList = uniqueEmails(cc).filter((e) => !toSet.has(e));
  const entry = { template, to: toList, cc: ccList, subject, sent: false };
  try {
    if (!toList.length) throw new Error('No recipient');
    const info = await Helper.sendEmail({
      receiverEmails: toList,
      cc: ccList,
      subject,
      message: body,
      team: team || DEFAULT_TEAM,
      attachments: attachments || [],
    });
    if (!info) throw new Error('Email not sent (mail settings missing)');
    entry.sent = true;
  } catch (err) {
    entry.error = err?.message || 'Send failed';
    logger.error(`Asset email ${template} failed: ${entry.error}`);
  }
  try {
    await AssetLog.create({
      action: `Email ${template}`,
      detail: `${subject} → ${toList.join(', ') || '(nobody)'}${entry.sent ? '' : ` · not sent: ${entry.error}`}`,
      asset,
      ticket,
      approval,
      by: actor?._id || actor?.id,
      byName: actor ? fullName(actor) : 'System',
      byRole: actor?.role,
      email: entry,
    });
  } catch (err) {
    logger.error(`Asset email log failed: ${err.message}`);
  }
  return entry;
};

// ---------------------------------------------------------------- verification (V1, V2, V3)

const assetRows = (assets) =>
  htmlTable(
    ['Asset ID', 'Asset', 'Type'],
    assets.map((a) => [a.assetId, a.assetName, a.assetType])
  );

/** V1 · working day 1: the monthly check is open. */
const verificationOpen = (employee, assets, cycle) =>
  send({
    template: 'V1',
    to: [employee.email],
    team: employee.team,
    subject: `Monthly asset check is open · verify by ${fmtDate(cycle.dueAt)}`,
    body: html(
      [
        `Hi ${escapeHtml(employee.firstName || fullName(employee))},`,
        `The ${escapeHtml(cycle.label)} asset check is open. For each asset below, type the serial number printed on it and take the photos. It takes about a minute per asset.`,
        `Please finish by <strong>${fmtDate(cycle.dueAt)}</strong> (the first 5 working days of the month). After that, Meetings, Tickets and Expenses are blocked until every asset is verified.`,
      ],
      { href: frontendUrl('/assets?tab=mine'), label: 'Verify my assets' },
      assetRows(assets)
    ),
  });

/** V2 · working day 5: reminder to people who haven't verified. */
const verificationReminder = (employee, assets, cycle, actor) =>
  send({
    template: 'V2',
    to: [employee.email],
    team: employee.team,
    actor,
    subject: `Reminder: verify your assets today (${cycle.label})`,
    body: html(
      [
        `Hi ${escapeHtml(employee.firstName || fullName(employee))},`,
        `Today is the last day of the ${escapeHtml(cycle.label)} asset check, and these assets are not verified yet.`,
        `From tomorrow, Meetings, Tickets and Expenses are blocked until you verify every asset.`,
      ],
      { href: frontendUrl('/assets?tab=mine'), label: 'Verify now' },
      assetRows(assets)
    ),
  });

/** V3 · working day 6: summary to IT Admin, CC Sanjay Meena and Shivam Chawla, with the report. */
const verificationSummary = async (cycle, departments, csvText) => {
  const total = departments.find((d) => d.department === 'Total') || {};
  return send({
    template: 'V3',
    to: await itAdminEmails(),
    cc: reportCcEmails(),
    subject: `Asset verification summary · ${cycle.label}`,
    body: html(
      [
        'Hi IT Admin,',
        `The ${escapeHtml(cycle.label)} asset check closed on ${fmtDate(cycle.dueAt)}. ${total.verified || 0} of ${total.allocated || 0} allocated assets are verified (${total.pct || 0}%).`,
        `${total.notVerified || 0} not verified · ${total.mismatch || 0} mismatch · ${total.flagged || 0} flagged. People who haven't verified are blocked from Meetings, Tickets and Expenses until they do. The full report is attached.`,
      ],
      { href: frontendUrl('/assets?tab=ver'), label: 'Open verification' },
      htmlTable(
        [
          'Department',
          'Allocated',
          'Verified',
          'Not verified',
          'Mismatch',
          'Flagged',
          '% verified',
        ],
        departments.map((d) => [
          d.department,
          d.allocated,
          d.verified,
          d.notVerified,
          d.mismatch,
          d.flagged,
          `${d.pct}%`,
        ])
      )
    ),
    attachments: [
      {
        filename: `asset-verification-${cycle.key}.csv`,
        content: `\uFEFF${csvText}`,
        contentType: 'text/csv',
      },
    ],
  });
};

// ---------------------------------------------------------------- assign / return

const assetAssigned = (employee, asset, actor) =>
  send({
    template: 'A1',
    to: [employee.email],
    team: employee.team,
    asset: asset._id,
    actor,
    subject: `Asset assigned to you: ${asset.assetName} (${asset.assetId})`,
    body: html(
      [
        `Hi ${escapeHtml(employee.firstName || fullName(employee))},`,
        `${escapeHtml(asset.assetName)} (${escapeHtml(asset.assetId)} · ${escapeHtml(asset.assetType)}) is now assigned to you. Photos were taken at issue and are on the asset's page.`,
        'You will verify it in the monthly asset check, starting next month.',
      ],
      { href: frontendUrl(`/assets/${asset._id}`), label: 'View asset' }
    ),
  });

const assetReturned = (employee, asset, actor) =>
  send({
    template: 'A2',
    to: [employee.email],
    team: employee.team,
    asset: asset._id,
    actor,
    subject: `Asset returned: ${asset.assetName} (${asset.assetId})`,
    body: html([
      `Hi ${escapeHtml(employee.firstName || fullName(employee))},`,
      `IT Admin has collected ${escapeHtml(asset.assetName)} (${escapeHtml(asset.assetId)}) from you, with return photos. It is no longer assigned to you.`,
    ]),
  });

// ---------------------------------------------------------------- Shivam's approvals

const approvalRaised = async (approval, asset, actor) =>
  send({
    template: 'S1',
    to: approverEmails(),
    asset: asset._id,
    approval: approval._id,
    actor,
    subject: `${approval.kind === 'edit' ? 'Asset update' : 'Asset deletion'} waiting for your approval: ${asset.assetName} (${asset.assetId})`,
    body: html(
      [
        'Hi Shivam,',
        `${escapeHtml(fullName(actor))} has asked to ${approval.kind === 'edit' ? 'update the details of' : 'delete'} ${escapeHtml(asset.assetName)} (${escapeHtml(asset.assetId)}, serial ${escapeHtml(asset.serialNumber)}).`,
        approval.kind === 'edit'
          ? `Reason: ${escapeHtml(approval.reason)}`
          : `Reason: ${escapeHtml(approval.reason)} · Remarks: ${escapeHtml(approval.remarks)}`,
        `Please approve or reject by <strong>${fmtDateTime(approval.dueAt)}</strong>. After that, Meetings, Tickets and Expenses are blocked until you decide.`,
      ],
      { href: frontendUrl('/assets?tab=appr'), label: 'Open approvals' },
      approval.kind === 'edit'
        ? htmlTable(
            ['Field', 'Now', 'Change to'],
            approval.changes.map((c) => [c.label, c.from || '—', c.to || '—'])
          )
        : ''
    ),
  });

const approvalReminder = async (approval, asset, day) =>
  send({
    template: day === 1 ? 'S2' : 'S3',
    to: approverEmails(),
    asset: asset._id,
    approval: approval._id,
    subject: `${day === 2 ? 'Action needed today' : 'Reminder'}: ${approval.kind === 'edit' ? 'asset update' : 'asset deletion'} waiting for you (${asset.assetId})`,
    body: html(
      [
        'Hi Shivam,',
        `The ${approval.kind === 'edit' ? 'update' : 'deletion'} of ${escapeHtml(asset.assetName)} (${escapeHtml(asset.assetId)}) is still waiting for your decision. It is due by <strong>${fmtDateTime(approval.dueAt)}</strong>.`,
        day === 2
          ? 'If it is not decided by then, Meetings, Tickets and Expenses are blocked until you act.'
          : '',
      ].filter(Boolean),
      { href: frontendUrl('/assets?tab=appr'), label: 'Open approvals' }
    ),
  });

const approvalDecided = async (approval, asset, actor, requester) =>
  send({
    template: 'S4',
    to: uniqueEmails([requester?.email, ...(await itAdminEmails())]),
    asset: asset._id,
    approval: approval._id,
    actor,
    subject: `${approval.status}: ${approval.kind === 'edit' ? 'update' : 'deletion'} of ${asset.assetName} (${asset.assetId})`,
    body: html(
      [
        'Hi IT Admin,',
        `${escapeHtml(approval.decidedByName)} ${approval.status.toLowerCase()} the ${approval.kind === 'edit' ? 'update' : 'deletion'} of ${escapeHtml(asset.assetName)} (${escapeHtml(asset.assetId)}).`,
        approval.decisionRemarks
          ? `Remarks: ${escapeHtml(approval.decisionRemarks)}`
          : '',
      ].filter(Boolean),
      { href: frontendUrl(`/assets/${asset._id}`), label: 'View asset' }
    ),
  });

// ---------------------------------------------------------------- requests

const reqId = (t) => `REQ-${String(t.reqNo).padStart(3, '0')}`;

/** One email per request step: to whoever acts next, and to the employee. */
const requestStep = async ({ ticket, employee, step, actor, note, comment }) => {
  const id = reqId(ticket);
  const what = `${ticket.kind.toLowerCase()} request (${ticket.assetType})`;
  const empName = escapeHtml(fullName(employee));
  const toEmployee = (subject, lines) =>
    send({
      template: `R-${step}-EMP`,
      to: [employee.email],
      team: employee.team,
      ticket: ticket._id,
      asset: ticket.asset,
      actor,
      subject: `${id}: ${subject}`,
      body: html(
        [
          `Hi ${escapeHtml(employee.firstName || fullName(employee))},`,
          ...lines,
        ],
        {
          href: frontendUrl('/assets?tab=myreq'),
          label: 'Track request',
        }
      ),
    });
  const toActor = async (to, who, subject, lines, tab) =>
    send({
      template: `R-${step}`,
      to,
      team: employee.team,
      ticket: ticket._id,
      asset: ticket.asset,
      actor,
      subject: `${id}: ${subject}`,
      body: html([`Hi ${escapeHtml(who)},`, ...lines], {
        href: frontendUrl(`/assets?tab=${tab}`),
        label: 'Open request',
      }),
    });

  const detail = `${escapeHtml(ticket.reason || '')}${ticket.details ? ` · ${escapeHtml(ticket.details)}` : ''}`;
  if (step === 'raised') {
    if (ticket.status === 'Pending TL') {
      const tl = await User.findById(ticket.tl)
        .select('email firstName lastName')
        .lean();
      await toActor(
        [tl?.email],
        fullName(tl) || 'Team Lead',
        `${fullName(employee)} raised a ${what}`,
        [
          `${empName} raised a ${escapeHtml(what)}: ${detail}.`,
          `Please approve or reject by <strong>${fmtDateTime(ticket.dueAt)}</strong>.`,
        ],
        'teamreq'
      );
    } else {
      await toActor(
        await itAdminEmails(),
        'IT Admin',
        `${fullName(employee)} raised a ${what}`,
        [
          `${empName} raised a ${escapeHtml(what)}: ${detail}. It skips the TL step.`,
          `Please fulfil it by <strong>${fmtDateTime(ticket.dueAt)}</strong>.`,
        ],
        'allreq'
      );
    }
    return toEmployee(`your ${what} is raised`, [
      `Your ${escapeHtml(what)} is raised and is now with ${ticket.status === 'Pending TL' ? `your TL ${escapeHtml(ticket.tlName || '')}` : 'IT Admin'}. You'll get an email at each step.`,
    ]);
  }
  if (step === 'tl-approved') {
    await toActor(
      await itAdminEmails(),
      'IT Admin',
      `approved by TL, ready to fulfil`,
      [
        `${escapeHtml(note || 'The TL')} approved ${empName}'s ${escapeHtml(what)}: ${detail}.`,
        ...(comment ? [`TL's comment: ${escapeHtml(comment)}`] : []),
        `Please fulfil it by <strong>${fmtDateTime(ticket.dueAt)}</strong>.`,
      ],
      'allreq'
    );
    return toEmployee('approved by your TL', [
      `Your ${escapeHtml(what)} was approved by your TL. It's with IT Admin now.`,
      ...(comment ? [`TL's comment: ${escapeHtml(comment)}`] : []),
    ]);
  }
  if (step === 'assigned') {
    return toEmployee('asset assigned, please acknowledge', [
      `${escapeHtml(note || 'An asset is assigned to you.')}`,
      ...(comment ? [`IT Admin's comment: ${escapeHtml(comment)}`] : []),
      'Please open the request and acknowledge that you received it. The request closes once you do.',
    ]);
  }
  if (step === 'acknowledged') {
    return toActor(
      await itAdminEmails(),
      'IT Admin',
      `acknowledged by ${fullName(employee)}`,
      [
        `${empName} acknowledged the asset for their ${escapeHtml(what)}. The request is closed.`,
        ...(comment ? [`Comment: ${escapeHtml(comment)}`] : []),
      ],
      'allreq'
    );
  }
  if (step === 'rejected') {
    return toEmployee('rejected', [
      `Your ${escapeHtml(what)} was rejected by ${escapeHtml(ticket.rejectedAt === 'TL' ? 'your TL' : 'IT Admin')}.`,
      `Reason: ${escapeHtml(ticket.rejectionReason || '')}`,
    ]);
  }
  if (step === 'repair-sent') {
    return toEmployee('sent for repair', [
      `Your asset has gone to ${escapeHtml(ticket.vendor)} for repair. Expected back by ${fmtDate(ticket.backBy)}.`,
      ...(comment ? [`IT Admin's comment: ${escapeHtml(comment)}`] : []),
    ]);
  }
  if (step === 'repair-back') {
    return toEmployee('back from repair', [
      `Your asset is back from repair: ${escapeHtml(ticket.repairNote || '')}.`,
    ]);
  }
  if (step === 'fulfilled') {
    return toEmployee('fulfilled', [
      `Your ${escapeHtml(what)} is done. ${escapeHtml(note || '')}`,
      ...(comment ? [`IT Admin's comment: ${escapeHtml(comment)}`] : []),
    ]);
  }
  return null;
};

module.exports = {
  send,
  itAdminEmails,
  verificationOpen,
  verificationReminder,
  verificationSummary,
  assetAssigned,
  assetReturned,
  approvalRaised,
  approvalReminder,
  approvalDecided,
  requestStep,
  reqId,
  fmtDate,
  fmtDateTime,
};
