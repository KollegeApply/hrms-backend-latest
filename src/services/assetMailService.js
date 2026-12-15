/**
 * Assets module emails (PRD section 10). Every email is logged in AssetLog
 * with its template, recipients and whether it went out. A failed send never
 * undoes the action that triggered it.
 */
const User = require('../models/userModel');
const AssetLog = require('../models/assetLogModel');
const Department = require('../models/departmentModel');
const Helper = require('../utility/helper');
const logger = require('../config/logger');
const {
  approverEmails,
  reportCcEmails,
  ASSET_MAIL_ROUTES,
  founderEmails,
  skipsTlStep,
} = require('../utility/assetRules');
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
      [].concat(action || []).length
        ? `<p>${[]
            .concat(action)
            .map(
              (a, i) =>
                `<a href="${a.href}" style="display:inline-block;margin-right:8px;background:${i ? '#fff' : '#16324F'};color:${i ? '#16324F' : '#fff'};border:1px solid #16324F;padding:8px 16px;border-radius:6px;text-decoration:none;">${escapeHtml(a.label)}</a>`
            )
            .join('')}</p>`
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

/**
 * IT Admin mailbox, the same way as the rest of HRMS: env IT_EMAIL_<TEAM> of
 * the employee's team (getTeamEmailConfig). No team (company-wide mails such
 * as the verification summary): the IT mailbox of every team.
 */
const itAdminEmails = async (team) => {
  const teams = team ? [team] : ['SD', 'KAP'];
  const out = [];
  teams.forEach((t) => {
    try {
      out.push(getTeamEmailConfig(t)?.IT_EMAIL);
    } catch {
      /* team mail settings missing */
    }
  });
  return uniqueEmails(out);
};

/**
 * Active users of the Finance department (by department name, not env).
 * The raiser's team first; everyone in Finance when that team has nobody.
 */
const financeEmails = async (team) => {
  const depts = await Department.find({
    name: { $regex: /^\s*finance\s*$/i },
    isDeleted: { $ne: true },
  })
    .select('_id')
    .lean();
  if (!depts.length) return [];
  const users = await User.find({
    department: { $in: depts.map((d) => d._id) },
    isLoginDisabled: { $ne: true },
    isDeleted: { $ne: true },
    status: { $nin: [EMPLOYEE_STATUS.TERMINATED, EMPLOYEE_STATUS.ABSCONDED] },
  })
    .select('email team')
    .lean();
  const sameTeam = team ? users.filter((u) => u.team === team) : [];
  return uniqueEmails((sameTeam.length ? sameTeam : users).map((u) => u.email));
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
    to: uniqueEmails([requester?.email, ...(await itAdminEmails(requester?.team))]),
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

const money = (n) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** A link into the Assets page that opens the request (and an action). */
const reqLink = (ticket, tab, act) =>
  frontendUrl(
    `/assets?tab=${tab}&req=${reqId(ticket)}${act ? `&do=${act}` : ''}`
  );

/**
 * Who a route name means (assetRules.ASSET_MAIL_ROUTES): raiser, tl, it,
 * founder (env ADMIN_EMAILS of the team) or finance (active users of the Finance department).
 */
const resolveRole = async (role, ticket, employee) => {
  if (role === 'raiser') return [employee?.email];
  if (role === 'it') return itAdminEmails(employee?.team);
  if (role === 'founder') return founderEmails(employee?.team);
  if (role === 'finance') return financeEmails(employee?.team);
  if (role === 'tl') {
    // The TL who approved, or (purchase) the raiser's TL. Nobody when the
    // raiser is a TL, HR, IT Admin or admin (they skip the TL step).
    if (ticket.tl) {
      const tl = await User.findById(ticket.tl).select('email').lean();
      return [tl?.email];
    }
    if (ticket.kind !== 'Purchase' || !employee?._id) return [];
    const me = await User.findById(employee._id)
      .select('role email teamLeadId')
      .lean();
    if (!me?.teamLeadId || skipsTlStep(me)) return [];
    const tl = await User.findById(me.teamLeadId).select('email').lean();
    return [tl?.email];
  }
  return [];
};

const route = async (name, ticket, employee) => {
  const r = ASSET_MAIL_ROUTES[name] || { to: [], cc: [] };
  const pick = async (roles) =>
    (
      await Promise.all(roles.map((x) => resolveRole(x, ticket, employee)))
    ).flat();
  return { to: await pick(r.to), cc: await pick(r.cc) };
};

/** Purchase details as a table (item, qty, estimate, links, why). */
const purchaseTable = (ticket) => {
  const p = ticket.purchase || {};
  const total = Number(p.qty || 1) * Number(p.costPerUnit || 0);
  return `${htmlTable(
    ['Item', 'Category', 'Qty', 'Cost per unit', 'Estimated total', 'For'],
    [
      [
        p.itemName || ticket.assetType || '',
        p.category || '',
        String(p.qty || 1),
        money(p.costPerUnit),
        money(total),
        p.forWho || '',
      ],
    ]
  )}${
    (p.links || []).length
      ? `<p>Links:<br/>${p.links
          .map((l) => `<a href="${escapeHtml(l)}">${escapeHtml(l)}</a>`)
          .join('<br/>')}</p>`
      : ''
  }${p.why ? `<p>Why it's needed: ${escapeHtml(p.why)}</p>` : ''}`;
};

/**
 * One email per request step, sent to the people ASSET_MAIL_ROUTES names for
 * that step. Buttons open the request on the Assets page.
 */
const requestStep = async ({ ticket, employee, step, actor, note, comment }) => {
  const id = reqId(ticket);
  const isPurchase = ticket.kind === 'Purchase';
  const itemName = isPurchase
    ? ticket.purchase?.itemName || ticket.assetType
    : ticket.assetType;
  const what = isPurchase
    ? `purchase request (${itemName})`
    : `${ticket.kind.toLowerCase()} request (${ticket.assetType})`;
  const emp = fullName(employee);
  const empName = escapeHtml(emp);
  const first = escapeHtml(employee?.firstName || emp);
  const detail = `${escapeHtml(ticket.reason || '')}${ticket.details ? ` · ${escapeHtml(ticket.details)}` : ''}`;
  const dateLine =
    ticket.kind === 'Return' && ticket.neededBy
      ? [`Return date: <strong>${fmtDate(ticket.neededBy)}</strong>`]
      : [];
  const commentLine = (who) =>
    comment ? [`${who}'s comment: ${escapeHtml(comment)}`] : [];

  const mailTo = async (name, { subject, greet, lines, buttons, table }) => {
    const { to, cc } = await route(name, ticket, employee);
    const toRaiser = (ASSET_MAIL_ROUTES[name]?.to || [])[0] === 'raiser';
    return send({
      template: `R-${name}${toRaiser && !name.endsWith('-me') ? '-EMP' : ''}`,
      to,
      cc,
      team: employee?.team,
      ticket: ticket._id,
      asset: ticket.asset,
      actor,
      subject: `${id}: ${subject}`,
      body: html([`Hi ${greet},`, ...lines], buttons, table),
    });
  };
  const track = [{ href: reqLink(ticket, 'myreq'), label: 'Track request' }];

  if (step === 'raised' && isPurchase) {
    await mailTo('purchase-raised', {
      subject: `${emp} wants to buy ${itemName}`,
      greet: 'Founder and IT Admin',
      lines: [
        `${empName} raised a purchase request for an item that isn't in the asset list.`,
        `Founder: please approve or reject the budget by <strong>${fmtDateTime(ticket.dueAt)}</strong>. IT Admin buys it once the budget is approved.`,
      ],
      table: purchaseTable(ticket),
      buttons: [
        { href: reqLink(ticket, 'allreq', 'approve'), label: 'Approve budget' },
        { href: reqLink(ticket, 'allreq', 'reject'), label: 'Reject' },
      ],
    });
    return mailTo('purchase-raised-me', {
      subject: 'your purchase request is raised',
      greet: first,
      lines: [
        `Your purchase request for ${escapeHtml(itemName)} is raised and is now with the Founder for budget approval. IT Admin is copied. You'll get an email at each step.`,
      ],
      table: purchaseTable(ticket),
      buttons: track,
    });
  }
  if (step === 'raised') {
    const viaTl = ticket.status === 'Pending TL';
    await mailTo(viaTl ? 'raised-tl' : 'raised-it', {
      subject: `${emp} raised a ${what}`,
      greet: viaTl ? escapeHtml(ticket.tlName || 'Team Lead') : 'IT Admin',
      lines: [
        `${empName} raised a ${escapeHtml(what)}: ${detail}.${viaTl ? '' : ' It skips the TL step.'}`,
        ...dateLine,
        viaTl
          ? `Please approve or reject by <strong>${fmtDateTime(ticket.dueAt)}</strong>.`
          : `Please fulfil it by <strong>${fmtDateTime(ticket.dueAt)}</strong>.`,
      ],
      buttons: viaTl
        ? [
            { href: reqLink(ticket, 'teamreq', 'approve'), label: 'Approve' },
            { href: reqLink(ticket, 'teamreq', 'reject'), label: 'Reject' },
          ]
        : [{ href: reqLink(ticket, 'allreq'), label: 'Open request' }],
    });
    return mailTo('raised-me', {
      subject: `your ${what} is raised`,
      greet: first,
      lines: [
        `Your ${escapeHtml(what)} is raised and is now with ${viaTl ? `your TL ${escapeHtml(ticket.tlName || '')}` : 'IT Admin'}. You'll get an email at each step.`,
        ...dateLine,
      ],
      buttons: track,
    });
  }
  if (step === 'tl-reminder') {
    return mailTo('tl-reminder', {
      subject: `reminder: ${emp}'s ${what} is waiting for you`,
      greet: escapeHtml(ticket.tlName || 'Team Lead'),
      lines: [
        `${empName}'s ${escapeHtml(what)} has waited 2 working days for your decision: ${detail}.`,
        ...dateLine,
        'Please approve or reject it. IT Admin is copied.',
      ],
      buttons: [
        { href: reqLink(ticket, 'teamreq', 'approve'), label: 'Approve' },
        { href: reqLink(ticket, 'teamreq', 'reject'), label: 'Reject' },
      ],
    });
  }
  if (step === 'purchase-reminder') {
    return mailTo('purchase-reminder', {
      subject: `reminder: budget approval for ${itemName}`,
      greet: 'Founder',
      lines: [
        `${empName}'s purchase request has waited 48 hours for your budget decision. IT Admin is copied.`,
      ],
      table: purchaseTable(ticket),
      buttons: [
        { href: reqLink(ticket, 'allreq', 'approve'), label: 'Approve budget' },
        { href: reqLink(ticket, 'allreq', 'reject'), label: 'Reject' },
      ],
    });
  }
  if (step === 'tl-approved') {
    return mailTo('tl-approved', {
      subject: 'approved by TL, ready to fulfil',
      greet: 'IT Admin',
      lines: [
        `${escapeHtml(note || 'The TL')} approved ${empName}'s ${escapeHtml(what)}: ${detail}. ${empName} is copied.`,
        ...dateLine,
        ...commentLine('TL'),
        `Please fulfil it by <strong>${fmtDateTime(ticket.dueAt)}</strong>.`,
      ],
      buttons: [{ href: reqLink(ticket, 'allreq'), label: 'Open request' }],
    });
  }
  if (step === 'purchase-approved') {
    return mailTo('purchase-approved', {
      subject: `budget approved for ${itemName}, please buy it`,
      greet: 'IT Admin',
      lines: [
        `${escapeHtml(note || 'The Founder')} approved the budget for ${empName}'s purchase request. ${empName} and Finance are copied.`,
        ...commentLine('Founder'),
        `Please order it and mark it as ordered by <strong>${fmtDateTime(ticket.dueAt)}</strong>.`,
      ],
      table: purchaseTable(ticket),
      buttons: [
        { href: reqLink(ticket, 'allreq', 'ordered'), label: 'Mark as ordered' },
      ],
    });
  }
  if (step === 'rejected' || step === 'purchase-rejected') {
    const by =
      ticket.rejectedAt === 'TL'
        ? 'your TL'
        : ticket.rejectedAt === 'Founder'
          ? 'the Founder'
          : 'IT Admin';
    return mailTo(step, {
      subject: 'rejected',
      greet: first,
      lines: [
        `Your ${escapeHtml(what)} was rejected by ${by}.`,
        `Reason: ${escapeHtml(ticket.rejectionReason || '')}`,
      ],
      buttons: track,
    });
  }
  if (step === 'purchase-ordered') {
    return mailTo('purchase-ordered', {
      subject: `${itemName} is ordered`,
      greet: first,
      lines: [
        `IT Admin has ordered ${escapeHtml(itemName)} for you. Expected by <strong>${fmtDate(ticket.purchase?.expectedBy)}</strong>.`,
        ...commentLine("IT Admin"),
        'Once it arrives, IT Admin assigns it to you and you acknowledge it here.',
      ],
      buttons: track,
    });
  }
  if (step === 'assigned') {
    return mailTo('assigned', {
      subject: 'asset assigned, please acknowledge',
      greet: first,
      lines: [
        escapeHtml(note || 'An asset is assigned to you.'),
        ...commentLine('IT Admin'),
        'Please open the request and acknowledge that you received it. The request closes once you do.',
      ],
      buttons: [{ href: reqLink(ticket, 'myreq', 'ack'), label: 'Acknowledge' }],
    });
  }
  if (step === 'acknowledged' || step === 'purchase-closed') {
    return mailTo(step, {
      subject: `acknowledged by ${emp}`,
      greet: step === 'purchase-closed' ? 'IT Admin and Founder' : 'IT Admin',
      lines: [
        `${empName} acknowledged the asset for their ${escapeHtml(what)}. The request is closed.`,
        ...(comment ? [`Comment: ${escapeHtml(comment)}`] : []),
      ],
      buttons: [{ href: reqLink(ticket, 'allreq'), label: 'Open request' }],
    });
  }
  if (step === 'repair-sent') {
    return mailTo('repair-sent', {
      subject: 'sent for repair',
      greet: first,
      lines: [
        `Your asset has gone to ${escapeHtml(ticket.vendor)} for repair. Expected back by ${fmtDate(ticket.backBy)}.`,
        ...commentLine('IT Admin'),
      ],
      buttons: track,
    });
  }
  if (step === 'repair-back') {
    return mailTo('repair-back', {
      subject: 'back from repair',
      greet: first,
      lines: [`Your asset is back from repair: ${escapeHtml(ticket.repairNote || '')}.`],
      buttons: track,
    });
  }
  if (step === 'fulfilled') {
    return mailTo('fulfilled', {
      subject: 'fulfilled',
      greet: first,
      lines: [
        `Your ${escapeHtml(what)} is done. ${escapeHtml(note || '')}`,
        ...commentLine('IT Admin'),
      ],
      buttons: track,
    });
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
