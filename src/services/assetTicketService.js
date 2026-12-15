/**
 * Assets module: employee requests (PRD section 7). New asset, Replacement,
 * Repair and Return. Pending TL → Pending Admin → Fulfilled (repairs pass
 * through At service centre). TL, HR and Admin skip the TL step. 2 working
 * days at the TL and IT Admin steps; overdue only shows red (no block).
 *
 * Fulfilment of New asset / Replacement is the Assign flow, and of Return is
 * the Return flow (assetMgmtService), both called with the request id.
 */
const { default: httpStatus } = require('http-status');
const mongoose = require('mongoose');
const AssetTicket = require('../models/assetTicketModel');
const AssetInventory = require('../models/assetInventoryModel');
const Assets = require('../models/assetsModel');
const Counter = require('../models/counterModel');
const User = require('../models/userModel');
const ApiError = require('../utility/ApiError');
const { uploadToAWS } = require('../utility/awsBlob');
const R = require('../utility/assetRules');
const mail = require('./assetMailService');
const svc = require('./assetMgmtService');

const RS = R.REQUEST_STATUS;
const bad = (msg) => new ApiError(httpStatus.BAD_REQUEST, msg);
const forbidden = (msg = 'You do not have access to this request.') =>
  new ApiError(httpStatus.FORBIDDEN, msg);
const notFound = () => new ApiError(httpStatus.NOT_FOUND, 'Request not found.');
const idOf = (x) => String(x?._id || x?.id || x || '');
const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const { fullName, actorLabel, logAction } = svc;

/** Requests that hand an asset over; the employee acknowledges these to close them. */
const NEEDS_ACK = ['New asset', 'Replacement'];

const nextReqNo = async () => {
  const c = await Counter.findOneAndUpdate(
    { key: 'asset_ticket' },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return c.seq;
};

const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

const EMP_POPULATE = {
  path: 'employee',
  select: 'firstName lastName employeeId email department team teamLeadId',
  populate: [
    { path: 'department', select: 'name' },
    { path: 'teamLeadId', select: 'firstName lastName' },
  ],
};

const shape = (t) => {
  const e = t.employee || {};
  const a = t.asset && t.asset._id ? t.asset : null;
  const f = t.fulfilledAsset && t.fulfilledAsset._id ? t.fulfilledAsset : null;
  const open = [
    RS.PENDING_TL,
    RS.PENDING_ADMIN,
    RS.PENDING_FOUNDER,
    RS.PENDING_PURCHASE,
  ].includes(t.status);
  const p = t.purchase || null;
  let withWho = '—';
  if (t.status === RS.PENDING_TL) withWho = t.tlName || 'TL';
  else if (t.status === RS.PENDING_ADMIN) withWho = 'IT Admin';
  else if (t.status === RS.PENDING_FOUNDER) withWho = 'Founder';
  else if ([RS.PENDING_PURCHASE, RS.ORDERED].includes(t.status))
    withWho = 'IT Admin';
  else if (t.status === RS.AT_SERVICE) withWho = t.vendor || 'Service centre';
  else if (t.status === RS.PENDING_ACK) withWho = fullName(e) || 'Employee';
  return {
    id: String(t._id),
    reqId: mail.reqId(t),
    reqNo: t.reqNo,
    kind: t.kind,
    status: t.status,
    employee: {
      id: idOf(e),
      name: fullName(e),
      employeeId: e.employeeId || '',
      department: e.department?.name || '',
      teamLead: e.teamLeadId ? fullName(e.teamLeadId) : t.tlName || '',
    },
    assetType: t.assetType,
    asset: a
      ? { id: String(a._id), assetId: a.assetId, name: a.assetName }
      : null,
    fulfilledAsset: f
      ? { id: String(f._id), assetId: f.assetId, name: f.assetName }
      : null,
    reason: t.reason,
    details: t.details,
    priority: t.priority,
    neededBy: t.neededBy,
    photoUrl: t.photo?.path ? svc.fileUrl(t.photo.path) : '',
    createdAt: t.createdAt,
    dueAt: t.dueAt,
    overdue: open && t.dueAt && new Date(t.dueAt) < new Date(),
    with: withWho,
    viaTl: t.viaTl,
    tlName: t.tlName,
    tlComment: t.tlComment || '',
    adminComment: t.adminComment || '',
    acknowledgedAt: t.acknowledgedAt || null,
    acknowledgeComment: t.acknowledgeComment || '',
    rejectionReason: t.rejectionReason,
    rejectedAt: t.rejectedAt,
    vendor: t.vendor,
    repairIssue: t.repairIssue,
    backBy: t.backBy,
    repairNote: t.repairNote,
    purchase: p
      ? {
          itemName: p.itemName,
          category: p.category,
          qty: p.qty || 1,
          costPerUnit: p.costPerUnit ?? null,
          total:
            p.costPerUnit !== undefined && p.costPerUnit !== null
              ? p.costPerUnit * (p.qty || 1)
              : null,
          links: p.links || [],
          why: p.why,
          forWho: p.forWho,
          decidedByName: p.decidedByName || '',
          decidedAt: p.decidedAt || null,
          founderComment: p.founderComment || '',
          orderedAt: p.orderedAt || null,
          expectedBy: p.expectedBy || null,
        }
      : null,
    activity: (t.activity || []).map((x) => ({
      at: x.at,
      text: x.text,
      byName: x.byName,
    })),
  };
};

const ASSET_SELECT = 'assetId assetName assetType laptopType assignedTo status';

const load = async (id) => {
  // Email buttons link to a request by its number (REQ-004).
  const m = /^REQ-(\d+)$/i.exec(String(id || '').trim());
  if (m) {
    const byNo = await AssetTicket.findOne({ reqNo: Number(m[1]) })
      .select('_id')
      .lean();
    if (!byNo) throw notFound();
    id = byNo._id; // eslint-disable-line no-param-reassign
  }
  if (!isValidId(id)) throw notFound();
  const t = await AssetTicket.findById(id)
    .populate(EMP_POPULATE)
    .populate('asset', ASSET_SELECT)
    .populate('fulfilledAsset', ASSET_SELECT);
  if (!t) throw notFound();
  return t;
};

/** Can this TL decide the request? Its TL, or the employee's sub TL. */
const isRequestTl = async (actor, t) => {
  if (idOf(t.tl) === actor.id) return true;
  if (!R.isTeamLead(actor)) return false;
  const emp = await User.findById(idOf(t.employee))
    .select('teamLeadId subTeamLeadId')
    .lean();
  return [idOf(emp?.teamLeadId), idOf(emp?.subTeamLeadId)].includes(actor.id);
};

const canSee = async (actor, t) =>
  idOf(t.employee) === actor.id ||
  R.canManage(actor) ||
  (t.kind === 'Purchase' && R.canDecidePurchase(actor)) ||
  (await isRequestTl(actor, t));

const validLink = (u) => {
  try {
    return ['http:', 'https:'].includes(new URL(String(u)).protocol);
  } catch {
    return false;
  }
};

/** Validates the purchase popup fields. */
const purchaseFields = (raw) => {
  let b = raw;
  if (typeof b === 'string') {
    try {
      b = JSON.parse(b);
    } catch {
      b = {};
    }
  }
  b = b || {};
  const itemName = String(b.itemName || '').trim();
  if (!itemName) throw bad('Add the item name.');
  if (itemName.length > 120) throw bad('Keep the item name under 120 characters.');
  const qty = b.qty === undefined || b.qty === '' ? 1 : Number(b.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 50)
    throw bad('Quantity must be a whole number from 1 to 50.');
  let costPerUnit;
  if (b.costPerUnit !== undefined && b.costPerUnit !== null && b.costPerUnit !== '') {
    costPerUnit = Number(b.costPerUnit);
    if (!Number.isFinite(costPerUnit) || costPerUnit < 0)
      throw bad('The estimated cost must be 0 or more.');
  }
  const links = (Array.isArray(b.links) ? b.links : [b.links])
    .map((u) => String(u || '').trim())
    .filter(Boolean);
  if (!links.length) throw bad('Add at least one product link.');
  if (links.length > 3) throw bad('Add up to 3 product links.');
  if (!links.every(validLink)) throw bad('This doesn’t look like a web link.');
  const why = String(b.why || '').trim();
  if (why.length < 10 || why.length > 500)
    throw bad('Tell us why you need it (10 to 500 characters).');
  const category = String(b.category || 'Other').trim().slice(0, 60) || 'Other';
  const forWho = R.PURCHASE_FOR.includes(b.forWho) ? b.forWho : 'Just me';
  return { itemName, category, qty, costPerUnit, links, why, forWho };
};

// ---------------------------------------------------------------- raise

const raise = async (rawActor, body, files) => {
  const actor = await svc.loadActor(rawActor);
  const kind = String(body.kind || '');
  if (!R.REQUEST_KINDS.includes(kind)) throw bad('Pick what you need.');
  let asset = null;
  let assetType;
  let purchase;
  if (kind === 'Purchase') {
    purchase = purchaseFields(body.purchase);
    assetType = purchase.itemName;
  } else if (kind === 'New asset') {
    assetType = String(body.assetType || '');
    const types = await activeTypes();
    if (!types.includes(assetType))
      throw bad('Pick the asset type you need.');
  } else {
    if (!isValidId(body.assetId))
      throw bad('Pick which of your assets this is about.');
    asset = await AssetInventory.findOne({
      _id: body.assetId,
      assignedTo: actor.id,
      isDeleted: { $ne: true },
    }).lean();
    if (!asset) throw bad('Pick which of your assets this is about.');
    assetType = R.normalizeType(asset.assetType, asset.laptopType);
    const open = await AssetTicket.findOne({
      asset: asset._id,
      status: { $in: R.OPEN_REQUEST },
    }).lean();
    if (open)
      throw bad(
        `You already have an open ${open.kind.toLowerCase()} request for this asset (${mail.reqId(open)}, ${open.status}).`
      );
  }
  const reason = String(body.reason || '').trim();
  const reasons = await activeList(
    `requestReasons.${kind}`,
    R.REQUEST_REASONS[kind] || []
  );
  if (!reasons.includes(reason)) throw bad('Pick a reason.');
  const details = String(body.details || '').trim();
  if (details.length < 15)
    throw bad('Add at least 15 characters so IT knows what you need.');
  if (details.length > 400) throw bad('Keep the details under 400 characters.');
  const priority = (await activeList('priorities', R.PRIORITIES)).includes(
    body.priority
  )
    ? body.priority
    : 'Normal';
  // Return: the return date, today by default; never in the past.
  const rawDate =
    body.neededBy || (kind === 'Return' ? new Date().toISOString() : '');
  const neededBy = rawDate
    ? new Date(`${String(rawDate).slice(0, 10)}T12:00:00`)
    : null;
  if (!neededBy || Number.isNaN(neededBy.getTime())) throw bad('Pick a date.');
  if (kind === 'Return') {
    if (neededBy < startOfToday())
      throw bad('The return date can’t be before today.');
  } else if (
    neededBy <= startOfToday() ||
    neededBy.toDateString() === new Date().toDateString()
  )
    throw bad('Pick a date after today.');

  let photo;
  const file = (files || [])[0];
  if (file) {
    if (!String(file.mimetype || '').startsWith('image/'))
      throw bad('The photo must be an image.');
    photo = {
      path: await uploadToAWS(
        file.buffer,
        file.originalname || 'photo.jpg',
        'hrms-asset-requests/'
      ),
      name: file.originalname,
    };
  }

  const me = await User.findById(actor.id)
    .populate('teamLeadId', 'firstName lastName email')
    .lean();
  // A purchase skips the TL (only copied) and goes to the Founder first.
  const isPurchase = kind === 'Purchase';
  const viaTl = !isPurchase && !R.skipsTlStep(actor) && !!me?.teamLeadId;
  const now = new Date();
  let status = viaTl ? RS.PENDING_TL : RS.PENDING_ADMIN;
  if (isPurchase) status = RS.PENDING_FOUNDER;
  const dueAt = isPurchase
    ? new Date(now.getTime() + R.FOUNDER_HOURS * 3600000)
    : await R.addWorkingDays(now, R.REQUEST_STEP_WORKING_DAYS);
  const sentTo = isPurchase
    ? 'Sent to the Founder and IT Admin for budget approval'
    : 'Sent to IT Admin (no TL step for team leads, HR and Admin)';
  const t = await AssetTicket.create({
    reqNo: await nextReqNo(),
    kind,
    employee: actor.id,
    asset: asset?._id,
    assetType,
    reason,
    details,
    priority,
    neededBy,
    photo,
    status,
    viaTl,
    tl: viaTl ? me.teamLeadId._id : undefined,
    tlName: viaTl ? fullName(me.teamLeadId) : undefined,
    dueAt,
    team: actor.team,
    purchase,
    activity: [
      {
        at: now,
        text: `Raised by ${fullName(actor)}`,
        by: actor.id,
        byName: fullName(actor),
      },
      ...(viaTl
        ? []
        : [
            {
              at: new Date(now.getTime() + 1),
              text: sentTo,
            },
          ]),
    ],
  });
  await logAction(
    actor,
    'Asset request raised',
    `${mail.reqId(t)} · ${kind} · ${assetType}`,
    { ticket: t._id, asset: asset?._id }
  );
  mail.requestStep({ ticket: t, employee: me, step: 'raised', actor });
  return shape(await load(t._id));
};

// ---------------------------------------------------------------- lists

/** scope: mine · team (TL) · all (IT Admin, Super Admin). */
const list = async (rawActor, scope = 'mine') => {
  const actor = await svc.loadActor(rawActor);
  let q;
  if (scope === 'mine') q = { employee: actor.id };
  else if (scope === 'team') {
    if (!R.isTeamLead(actor)) throw forbidden();
    const ids = await svc.reporteeIds(actor);
    q = {
      $or: [{ tl: actor.id }, { employee: { $in: ids } }],
      employee: { $ne: actor.id },
    };
  } else if (scope === 'all') {
    if (!R.canManage(actor)) {
      // The Founder sees purchase requests only.
      if (!R.canDecidePurchase(actor)) throw forbidden();
      q = { kind: 'Purchase' };
    } else q = {};
  } else if (scope === 'founder') {
    if (!R.canDecidePurchase(actor)) throw forbidden();
    q = { kind: 'Purchase' };
  } else throw bad('Unknown list.');
  const rows = await AssetTicket.find(q)
    .populate(EMP_POPULATE)
    .populate('asset', ASSET_SELECT)
    .populate('fulfilledAsset', ASSET_SELECT)
    .sort({ createdAt: -1 })
    .limit(5000);
  return { rows: rows.map(shape) };
};

const get = async (rawActor, id) => {
  const actor = await svc.loadActor(rawActor);
  const t = await load(id);
  if (!(await canSee(actor, t))) throw forbidden();
  const holding = await AssetInventory.find({
    assignedTo: idOf(t.employee),
    isDeleted: { $ne: true },
  })
    .select('assetId assetName assetType laptopType allocatedAt')
    .lean();
  const tl = await isRequestTl(actor, t);
  return {
    request: shape(t),
    alreadyHas: holding.map((a) => ({
      id: String(a._id),
      assetId: a.assetId,
      name: a.assetName,
      type: R.normalizeType(a.assetType, a.laptopType),
      since: a.allocatedAt,
    })),
    route: t.kind === 'Purchase' ? purchaseRoute(t) : [
      { step: 'Raised', done: true, at: t.createdAt },
      ...(t.viaTl
        ? [
            {
              step: `TL ${t.tlName || ''}`.trim(),
              done: t.activity.some((x) => /^Approved by/.test(x.text)),
            },
          ]
        : []),
      {
        step: 'IT Admin',
        done: [RS.AT_SERVICE, RS.PENDING_ACK, RS.FULFILLED].includes(t.status),
      },
      ...(t.kind === 'Repair'
        ? [{ step: 'Service centre', done: t.status === RS.FULFILLED }]
        : []),
      ...(NEEDS_ACK.includes(t.kind)
        ? [
            {
              step: 'Acknowledged by employee',
              done: t.status === RS.FULFILLED,
              at: t.acknowledgedAt,
            },
          ]
        : []),
      { step: 'Fulfilled', done: t.status === RS.FULFILLED },
    ],
    can: {
      cancel:
        idOf(t.employee) === actor.id &&
        [RS.PENDING_TL, RS.PENDING_ADMIN, RS.PENDING_FOUNDER].includes(t.status),
      tlDecide: t.status === RS.PENDING_TL && (tl || R.isSuperAdmin(actor)),
      adminDecide: t.status === RS.PENDING_ADMIN && R.canManage(actor),
      repairBack: t.status === RS.AT_SERVICE && R.canManage(actor),
      acknowledge: idOf(t.employee) === actor.id && t.status === RS.PENDING_ACK,
      founderDecide:
        t.status === RS.PENDING_FOUNDER && R.canDecidePurchase(actor),
      markOrdered: t.status === RS.PENDING_PURCHASE && R.canManage(actor),
      purchaseReject:
        (t.status === RS.PENDING_FOUNDER && R.canDecidePurchase(actor)) ||
        (t.status === RS.PENDING_PURCHASE && R.canManage(actor)),
      addAndAssign: t.status === RS.ORDERED && R.canManage(actor),
    },
  };
};

const purchaseRoute = (t) => {
  const after = (list) => list.includes(t.status);
  return [
    { step: 'Raised', done: true, at: t.createdAt },
    {
      step: 'Founder (budget)',
      done: after([RS.PENDING_PURCHASE, RS.ORDERED, RS.PENDING_ACK, RS.FULFILLED]),
      at: t.purchase?.decidedAt,
    },
    {
      step: 'IT Admin buys',
      done: after([RS.ORDERED, RS.PENDING_ACK, RS.FULFILLED]),
      at: t.purchase?.orderedAt,
    },
    { step: 'Assigned', done: after([RS.PENDING_ACK, RS.FULFILLED]) },
    {
      step: 'Acknowledged by employee',
      done: t.status === RS.FULFILLED,
      at: t.acknowledgedAt,
    },
  ];
};

/** Active values of a Dropdown Center list (falls back to the constants). */
const activeList = async (id, fallback) => {
  try {
    // eslint-disable-next-line global-require
    const keys = await require('./dropdownService').activeKeys(id);
    return keys && keys.length ? keys : fallback;
  } catch {
    return fallback;
  }
};
const activeTypes = () => activeList('assetTypes', R.ASSET_TYPES);

// ---------------------------------------------------------------- decisions

const tlApprove = async (rawActor, id, body = {}) => {
  const actor = await svc.loadActor(rawActor);
  const t = await load(id);
  if (t.status !== RS.PENDING_TL)
    throw bad('This request is not waiting for the TL.');
  if (!(await isRequestTl(actor, t)) && !R.isSuperAdmin(actor))
    throw forbidden('Only the employee’s TL can approve this.');
  const comment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  if (!comment) throw bad('Add a comment to approve.');
  t.status = RS.PENDING_ADMIN;
  t.tlComment = comment;
  t.dueAt = await R.addWorkingDays(new Date(), R.REQUEST_STEP_WORKING_DAYS);
  const by =
    R.isSuperAdmin(actor) && !(await isRequestTl(actor, t))
      ? `Super Admin ${fullName(actor)} (on behalf of TL)`
      : `TL ${fullName(actor)}`;
  t.activity.push({
    text: `Approved by ${by}: “${comment}”`,
    by: actor.id,
    byName: fullName(actor),
  });
  await t.save();
  await logAction(
    actor,
    'Asset request approved by TL',
    `${mail.reqId(t)} · ${comment}`,
    {
      ticket: t._id,
      asset: t.asset?._id,
    }
  );
  mail.requestStep({
    ticket: t,
    employee: t.employee,
    step: 'tl-approved',
    actor,
    note: by,
    comment,
  });
  return shape(await load(t._id));
};

const reject = async (rawActor, id, body) => {
  const actor = await svc.loadActor(rawActor);
  const t = await load(id);
  const reason = String(body.reason || '')
    .trim()
    .slice(0, 1000);
  if (!reason) throw bad('Add a reason. The employee will see it.');
  let by;
  if (t.status === RS.PENDING_TL) {
    const tl = await isRequestTl(actor, t);
    if (!tl && !R.isSuperAdmin(actor)) throw forbidden();
    t.rejectedAt = 'TL';
    by = tl ? `TL ${fullName(actor)}` : `Super Admin ${fullName(actor)} (TL)`;
  } else if (t.status === RS.PENDING_ADMIN) {
    if (!R.canManage(actor)) throw forbidden();
    t.rejectedAt = 'IT Admin';
    by = R.isSuperAdmin(actor)
      ? `Super Admin ${fullName(actor)} (IT Admin)`
      : `IT Admin ${fullName(actor)}`;
  } else if (t.status === RS.PENDING_FOUNDER) {
    if (!R.canDecidePurchase(actor)) throw forbidden();
    t.rejectedAt = 'Founder';
    by = R.isFounder(actor)
      ? `Founder ${fullName(actor)}`
      : `Super Admin ${fullName(actor)} (Founder)`;
  } else if (t.status === RS.PENDING_PURCHASE) {
    if (!R.canManage(actor)) throw forbidden();
    t.rejectedAt = 'IT Admin';
    by = R.isSuperAdmin(actor)
      ? `Super Admin ${fullName(actor)} (IT Admin)`
      : `IT Admin ${fullName(actor)}`;
  } else throw bad('This request can’t be rejected now.');
  t.status = RS.REJECTED;
  t.rejectionReason = reason;
  t.activity.push({
    text: `Rejected by ${by}: “${reason}”`,
    by: actor.id,
    byName: fullName(actor),
  });
  await t.save();
  await logAction(
    actor,
    'Asset request rejected',
    `${mail.reqId(t)} · ${reason}`,
    { ticket: t._id, asset: t.asset?._id }
  );
  mail.requestStep({
    ticket: t,
    employee: t.employee,
    step: t.kind === 'Purchase' ? 'purchase-rejected' : 'rejected',
    actor,
  });
  return shape(await load(t._id));
};

const cancel = async (rawActor, id) => {
  const actor = await svc.loadActor(rawActor);
  const t = await load(id);
  if (idOf(t.employee) !== actor.id)
    throw forbidden('Only the person who raised it can cancel it.');
  if (![RS.PENDING_TL, RS.PENDING_ADMIN, RS.PENDING_FOUNDER].includes(t.status))
    throw bad('This request can’t be cancelled now.');
  t.status = RS.CANCELLED;
  t.activity.push({
    text: `Cancelled by ${fullName(actor)}`,
    by: actor.id,
    byName: fullName(actor),
  });
  await t.save();
  await logAction(actor, 'Asset request cancelled', mail.reqId(t), {
    ticket: t._id,
  });
  return shape(await load(t._id));
};

// ---------------------------------------------------------------- acknowledge

/**
 * The employee confirms they received the asset IT assigned against their
 * request. Only then is the request Fulfilled (closed).
 */
const acknowledge = async (rawActor, id, body = {}) => {
  const actor = await svc.loadActor(rawActor);
  const t = await load(id);
  if (idOf(t.employee) !== actor.id)
    throw forbidden('Only the person who raised it can acknowledge it.');
  if (t.status !== RS.PENDING_ACK)
    throw bad('This request is not waiting for your acknowledgement.');
  const comment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  const now = new Date();
  t.status = RS.FULFILLED;
  t.fulfilledAt = now;
  t.acknowledgedAt = now;
  t.acknowledgeComment = comment;
  t.activity.push({
    text: `Acknowledged by ${fullName(actor)}${comment ? `: “${comment}”` : ''} · request closed`,
    by: actor.id,
    byName: fullName(actor),
  });
  await t.save();

  const assetId = idOf(t.fulfilledAsset);
  if (assetId) {
    const asset = await AssetInventory.findById(assetId).select(
      'assignmentRef assetId'
    );
    if (asset?.assignmentRef) {
      await Assets.updateOne(
        { _id: asset.assignmentRef },
        { $set: { status: 'acknowledged', acknowledgedDate: now } }
      );
    }
    await AssetInventory.updateOne(
      { _id: assetId },
      {
        $push: {
          history: {
            kind: 'acknowledged',
            text: `Acknowledged by ${fullName(actor)} (${mail.reqId(t)})${comment ? ` · ${comment}` : ''}`,
            at: now,
            by: actor.id,
            byName: fullName(actor),
            employee: actor.id,
            employeeName: fullName(actor),
            ref: mail.reqId(t),
          },
        },
      }
    );
  }
  await logAction(actor, 'Request acknowledged', mail.reqId(t), {
    ticket: t._id,
    asset: assetId || undefined,
  });
  mail.requestStep({
    ticket: t,
    employee: t.employee,
    step: t.kind === 'Purchase' ? 'purchase-closed' : 'acknowledged',
    actor,
    comment,
  });
  return shape(await load(t._id));
};

// ---------------------------------------------------------------- purchase

/** Founder (or Super Admin) approves or rejects the budget. */
const founderDecide = async (rawActor, id, body = {}) => {
  const actor = await svc.loadActor(rawActor);
  if (!R.canDecidePurchase(actor))
    throw forbidden('Only the Founder or Super Admin can approve a budget.');
  const t = await load(id);
  if (t.kind !== 'Purchase' || t.status !== RS.PENDING_FOUNDER)
    throw bad('This purchase request is not waiting for the Founder.');
  const decision = String(body.decision || '').toLowerCase();
  if (decision === 'reject')
    return reject(rawActor, id, { reason: body.reason || body.comment });
  if (decision !== 'approve') throw bad('Approve or reject the budget.');
  const comment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  const now = new Date();
  const by = R.isFounder(actor)
    ? `Founder ${fullName(actor)}`
    : `Super Admin ${fullName(actor)} (on behalf of the Founder)`;
  t.status = RS.PENDING_PURCHASE;
  t.purchase.decidedBy = actor.id;
  t.purchase.decidedByName = fullName(actor);
  t.purchase.decidedAt = now;
  t.purchase.founderComment = comment;
  t.dueAt = await R.addWorkingDays(now, R.REQUEST_STEP_WORKING_DAYS);
  t.activity.push({
    text: `Budget approved by ${by}${comment ? `: “${comment}”` : ''}`,
    by: actor.id,
    byName: fullName(actor),
  });
  await t.save();
  await logAction(actor, 'Purchase budget approved', mail.reqId(t), {
    ticket: t._id,
  });
  mail.requestStep({
    ticket: t,
    employee: t.employee,
    step: 'purchase-approved',
    actor,
    note: by,
    comment,
  });
  return shape(await load(t._id));
};

/** IT Admin has ordered the item; adds the expected delivery date. */
const markOrdered = async (rawActor, id, body = {}) => {
  const actor = await svc.loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const t = await load(id);
  if (t.kind !== 'Purchase' || t.status !== RS.PENDING_PURCHASE)
    throw bad('This purchase request is not waiting to be ordered.');
  const expectedBy = body.expectedBy
    ? new Date(`${String(body.expectedBy).slice(0, 10)}T12:00:00`)
    : null;
  if (!expectedBy || Number.isNaN(expectedBy.getTime()))
    throw bad('Add the expected delivery date.');
  if (expectedBy < startOfToday())
    throw bad('The expected delivery date can’t be in the past.');
  const comment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  const now = new Date();
  t.status = RS.ORDERED;
  t.purchase.orderedAt = now;
  t.purchase.expectedBy = expectedBy;
  if (comment) t.adminComment = comment;
  t.dueAt = undefined;
  t.activity.push({
    text: `Marked as ordered by ${actorLabel(actor)} · expected by ${mail.fmtDate(expectedBy)}${comment ? `: “${comment}”` : ''}`,
    by: actor.id,
    byName: actorLabel(actor),
  });
  await t.save();
  await logAction(
    actor,
    'Purchase ordered',
    `${mail.reqId(t)} · expected ${mail.fmtDate(expectedBy)}`,
    { ticket: t._id }
  );
  mail.requestStep({
    ticket: t,
    employee: t.employee,
    step: 'purchase-ordered',
    actor,
    comment,
  });
  return shape(await load(t._id));
};

/**
 * Daily: one reminder per request when the TL (2 working days) or the Founder
 * (48 hours) hasn't acted. Logged, so it is never sent twice.
 */
const remindOverdue = async (now = new Date()) => {
  const AssetLog = require('../models/assetLogModel'); // eslint-disable-line global-require
  const rows = await AssetTicket.find({
    status: { $in: [RS.PENDING_TL, RS.PENDING_FOUNDER] },
    dueAt: { $lte: now },
  }).populate(EMP_POPULATE);
  let sent = 0;
  for (const t of rows) {
    const action = `Request reminder ${t.status}`;
    // eslint-disable-next-line no-await-in-loop
    if (await AssetLog.exists({ action, ticket: t._id })) continue;
    // eslint-disable-next-line no-await-in-loop
    await mail.requestStep({
      ticket: t,
      employee: t.employee,
      step: t.status === RS.PENDING_FOUNDER ? 'purchase-reminder' : 'tl-reminder',
    });
    // eslint-disable-next-line no-await-in-loop
    await AssetLog.create({
      action,
      detail: mail.reqId(t),
      ticket: t._id,
      byName: 'System',
    });
    sent += 1;
  }
  return sent;
};

// ---------------------------------------------------------------- repair

const repairSend = async (rawActor, id, body) => {
  const actor = await svc.loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const t = await load(id);
  if (t.kind !== 'Repair' || t.status !== RS.PENDING_ADMIN)
    throw bad('This repair request is not waiting for IT Admin.');
  const issue = String(body.issue || '')
    .trim()
    .slice(0, 1000);
  const vendor = String(body.vendor || '')
    .trim()
    .slice(0, 200);
  const backBy = body.backBy
    ? new Date(`${String(body.backBy).slice(0, 10)}T12:00:00`)
    : null;
  if (!issue || !vendor || !backBy || Number.isNaN(backBy.getTime()))
    throw bad('Fill in the issue, the service centre and the expected date.');
  const comment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  if (!comment)
    throw bad('Add a comment for the request. The employee will see it.');
  if (backBy <= startOfToday())
    throw bad('The expected back-by date must be after today.');
  t.status = RS.AT_SERVICE;
  t.vendor = vendor;
  t.repairIssue = issue;
  t.backBy = backBy;
  t.adminComment = comment;
  t.activity.push({
    text: `Sent to ${vendor} by ${actorLabel(actor)} · back by ${mail.fmtDate(backBy)}: “${comment}”`,
    by: actor.id,
    byName: actorLabel(actor),
  });
  await t.save();
  if (t.asset?._id) {
    await AssetInventory.updateOne(
      { _id: t.asset._id },
      {
        $push: {
          history: {
            kind: 'repair-sent',
            text: `Sent for repair to ${vendor} (${mail.reqId(t)}): ${issue} · back by ${mail.fmtDate(backBy)}`,
            at: new Date(),
            by: actor.id,
            byName: actorLabel(actor),
            ref: mail.reqId(t),
          },
        },
      }
    );
  }
  await logAction(actor, 'Sent for repair', `${mail.reqId(t)} · ${vendor}`, {
    ticket: t._id,
    asset: t.asset?._id,
  });
  mail.requestStep({
    ticket: t,
    employee: t.employee,
    step: 'repair-sent',
    actor,
    comment,
  });
  return shape(await load(t._id));
};

const repairBack = async (rawActor, id, body) => {
  const actor = await svc.loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const t = await load(id);
  if (t.status !== RS.AT_SERVICE)
    throw bad('This asset is not at the service centre.');
  const note = String(body.note || '')
    .trim()
    .slice(0, 1000);
  if (!note) throw bad('Add what was fixed.');
  const condition = body.condition === 'Damaged' ? 'Damaged' : 'Good';
  t.status = RS.FULFILLED;
  t.repairNote = note;
  t.fulfilledAt = new Date();
  t.activity.push({
    text: `Back from repair: ${note} · condition ${condition} · closed by ${actorLabel(actor)}`,
    by: actor.id,
    byName: actorLabel(actor),
  });
  await t.save();
  if (t.asset?._id) {
    await AssetInventory.updateOne(
      { _id: t.asset._id },
      {
        $set: { condition: R.storeCondition(condition) },
        $push: {
          history: {
            kind: 'repair-back',
            text: `Back from repair (${mail.reqId(t)}): ${note} · condition ${condition}`,
            at: new Date(),
            by: actor.id,
            byName: actorLabel(actor),
            ref: mail.reqId(t),
          },
        },
      }
    );
  }
  await logAction(actor, 'Back from repair', `${mail.reqId(t)} · ${note}`, {
    ticket: t._id,
    asset: t.asset?._id,
  });
  mail.requestStep({
    ticket: t,
    employee: t.employee,
    step: 'repair-back',
    actor,
  });
  return shape(await load(t._id));
};

module.exports = {
  raise,
  list,
  get,
  tlApprove,
  reject,
  cancel,
  acknowledge,
  repairSend,
  repairBack,
  founderDecide,
  markOrdered,
  remindOverdue,
  shape,
};
