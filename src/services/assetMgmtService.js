/**
 * Assets module (PRD · Assets): inventory, assign, return, update and delete
 * (with Shivam's approval), the asset page, monthly verification and the
 * access block. Requests live in assetTicketService.
 *
 * Roles: IT Admin is role `IT`, Super Admin is role `admin`. Shivam Chawla is
 * found by email (env ASSEST_APPROVAL_EMAIL). Only IT Admin and Super Admin manage
 * assets.
 */
const { default: httpStatus } = require('http-status');
const mongoose = require('mongoose');
const AssetInventory = require('../models/assetInventoryModel');
const Assets = require('../models/assetsModel');
const AssetApproval = require('../models/assetApprovalModel');
const AssetTicket = require('../models/assetTicketModel');
const AssetBrand = require('../models/assetBrandModel');
const AssetLog = require('../models/assetLogModel');
const Counter = require('../models/counterModel');
const User = require('../models/userModel');
const ApiError = require('../utility/ApiError');
const logger = require('../config/logger');
const { uploadToAWS } = require('../utility/awsBlob');
const { EMPLOYEE_STATUS } = require('../utility/constants');
const R = require('../utility/assetRules');
const mail = require('./assetMailService');

const PHOTO_FOLDER = 'hrms-asset-photos/';
const INVOICE_FOLDER = 'hrms-asset-invoices/';

// ---------------------------------------------------------------- small helpers

const fullName = (u) => `${u?.firstName || ''} ${u?.lastName || ''}`.trim();
const idOf = (x) => String(x?._id || x?.id || x || '');
const bad = (msg) => new ApiError(httpStatus.BAD_REQUEST, msg);
const forbidden = (msg = 'You do not have access to this.') =>
  new ApiError(httpStatus.FORBIDDEN, msg);
const notFound = (msg = 'Asset not found.') =>
  new ApiError(httpStatus.NOT_FOUND, msg);
const cap = (s) =>
  s
    ? String(s).charAt(0).toUpperCase() + String(s).slice(1).replace(/_/g, ' ')
    : '';
const cleanSerial = (s) =>
  String(s || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const addMonths = (d, n) => {
  const x = new Date(d);
  x.setMonth(x.getMonth() + n);
  return x;
};

const imageBase = () =>
  (process.env.IMAGE_BASE_URL || process.env.AWS_S3_BASE_URL || '').replace(
    /\/$/,
    ''
  );
const fileUrl = (p) => {
  if (!p) return '';
  if (/^https?:\/\//i.test(p)) return p;
  const base = imageBase();
  return base ? `${base}/${String(p).replace(/^\//, '')}` : p;
};
const withUrls = (photos) =>
  (photos || []).map((p) => ({
    label: p.label,
    path: p.path,
    url: fileUrl(p.path),
  }));

const HOLDER_POPULATE = {
  path: 'assignedTo',
  select:
    'firstName lastName employeeId email department team teamLeadId subTeamLeadId status',
  populate: [
    { path: 'department', select: 'name' },
    { path: 'teamLeadId', select: 'firstName lastName' },
  ],
};

const ownershipOf = (a) => {
  if (a.ownership) return a.ownership;
  const c = String(a.assetCategory || '');
  if (/rental/.test(c)) return 'Rental';
  if (c === 'others') return 'Others';
  return 'Purchased';
};

const history = (actor, kind, text, extra = {}) => ({
  kind,
  text,
  at: new Date(),
  by: actor?._id || actor?.id,
  byName: actor ? fullName(actor) : 'System',
  ...extra,
});

/** "by Super Admin" when Super Admin does it. */
const actorLabel = (actor) => {
  if (!actor) return 'System';
  if (R.isSuperAdmin(actor) && !R.isShivam(actor))
    return `${fullName(actor)} (Super Admin)`;
  return fullName(actor);
};

const logAction = async (actor, action, detail, refs = {}) => {
  try {
    await AssetLog.create({
      action,
      detail,
      ...refs,
      by: actor?._id || actor?.id,
      byName: actor ? actorLabel(actor) : 'System',
      byRole: actor?.role,
    });
  } catch (err) {
    logger.error(`Asset log failed: ${err.message}`);
  }
};

// ---------------------------------------------------------------- photos and files

/**
 * Required photos for the asset type, sent one per field named after the angle
 * (Front, Back, …). Extra photos are sent as Extra / Other fields.
 */
const takePhotos = async (files, type, { required = true } = {}) => {
  const slots = R.photoSlots(type);
  const byField = new Map();
  const extras = [];
  (files || []).forEach((f) => {
    if (/^(extra|other)/i.test(f.fieldname)) extras.push(f);
    else if (!byField.has(f.fieldname)) byField.set(f.fieldname, f);
  });
  const missing = slots.filter((s) => !byField.has(s));
  if (required && missing.length)
    throw bad(`Add all the photos: ${missing.join(', ')} missing.`);
  const all = [
    ...slots.filter((s) => byField.has(s)).map((s) => [s, byField.get(s)]),
    ...extras.map((f, i) => [`Other ${i + 1}`, f]),
  ];
  const notImage = all.find(
    ([, f]) => !String(f.mimetype || '').startsWith('image/')
  );
  if (notImage) throw bad(`The ${notImage[0]} photo must be an image.`);
  const out = [];
  for (const [label, f] of all) {
    const path = await uploadToAWS(
      f.buffer,
      `${label.replace(/\s+/g, '-')}-${f.originalname || 'photo.jpg'}`,
      PHOTO_FOLDER
    );
    out.push({ label, path });
  }
  return out;
};

// ---------------------------------------------------------------- people

const loadActor = async (actor) => {
  const u = await User.findById(actor.id || actor._id)
    .select(
      'firstName lastName email role team department teamLeadId subTeamLeadId canApproveAsSubTeamLead employeeId'
    )
    .populate('department', 'name')
    .lean();
  return u ? { ...u, id: String(u._id), team: actor.team || u.team } : null;
};

const isFinance = (u) =>
  String(u?.department?.name || '').toLowerCase() === 'finance';

/** Who can see every asset (All Assets / Inventory). */
const canViewInventory = (u) =>
  R.canManage(u) || R.canDecideApprovals(u) || isFinance(u);

/** People who report to a TL (team lead or sub team lead). */
const reporteeIds = async (actor) => {
  const users = await User.find({
    $or: [{ teamLeadId: actor.id }, { subTeamLeadId: actor.id }],
  })
    .select('_id')
    .lean();
  return users.map((u) => u._id);
};

const teamMemberIds = async (actor) => {
  if (R.isTeamLead(actor)) return reporteeIds(actor);
  if (R.isHr(actor)) {
    const users = await User.find(actor.team ? { team: actor.team } : {})
      .select('_id')
      .lean();
    return users.map((u) => u._id);
  }
  return null; // everyone
};

// ---------------------------------------------------------------- shaping

const decorate = (doc, cycle, { hideSerial = false } = {}) => {
  const a = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const holder =
    a.assignedTo && typeof a.assignedTo === 'object' && a.assignedTo._id
      ? a.assignedTo
      : null;
  const status = R.normalizeStatus(a.status);
  const v = a.verification;
  const vStatus = R.verificationStatus({ ...a, status }, cycle);
  const now = new Date();
  return {
    id: String(a._id),
    assetId: a.assetId,
    name: a.assetName,
    type: R.normalizeType(a.assetType, a.laptopType),
    ownership: ownershipOf(a),
    brand: a.brand || '',
    model: a.model || '',
    serial: hideSerial && vStatus !== 'Verified' ? null : a.serialNumber,
    serialHidden: hideSerial && vStatus !== 'Verified',
    condition: cap(R.conditionKey(a.condition)) || 'Good',
    specifications: a.specifications || '',
    notes: a.notes || '',
    /** As saved (available, assigned, …); the frontend shows the PRD name. */
    status: a.status || R.DB_STATUS.SPARE,
    pending: a.pending?.kind || null,
    holder: holder
      ? {
          id: String(holder._id),
          name: fullName(holder),
          employeeId: holder.employeeId || '',
          email: holder.email || '',
          department: holder.department?.name || '',
          teamLead: holder.teamLeadId ? fullName(holder.teamLeadId) : '',
          team: holder.team || '',
        }
      : null,
    allocatedAt: holder ? a.allocatedAt || a.updatedAt : null,
    assignmentType: holder ? a.assignmentType || 'Permanent' : null,
    invoiceDate: a.invoice?.date || a.purchaseDate || null,
    warrantyEnd: a.warrantyEnd || null,
    warrantyMonths: a.underWarranty === false ? 0 : a.warrantyMonths || null,
    warranty:
      a.underWarranty === false
        ? 'No warranty'
        : a.warrantyEnd
          ? new Date(a.warrantyEnd) > now
            ? 'Under warranty'
            : 'Out of warranty'
          : null,
    verification: {
      cycle: cycle.key,
      status: vStatus,
      serialEntered: v && v.cycle === cycle.key ? v.serialEntered || '' : '',
      at: v && v.cycle === cycle.key ? v.at : null,
      comment: v && v.cycle === cycle.key ? v.comment || '' : '',
      hasPhotos: !!(v && v.cycle === cycle.key && v.photos?.length),
    },
    removedReason: a.removedReason || '',
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
};

const loadAsset = async (id) => {
  if (!isValidId(id)) throw notFound();
  const a = await AssetInventory.findOne({
    _id: id,
    isDeleted: { $ne: true },
  }).populate(HOLDER_POPULATE);
  if (!a) throw notFound();
  return a;
};

const serialTaken = async (serial, exceptId) => {
  const q = {
    isDeleted: { $ne: true },
    serialNumber: { $regex: `^${escapeRe(serial)}$`, $options: 'i' },
  };
  if (exceptId) q._id = { $ne: exceptId };
  return AssetInventory.exists(q);
};

const nextAssetId = async () => {
  const counter = await Counter.findOneAndUpdate(
    { key: 'asset_inventory_ast' },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return `AST${String(counter.seq).padStart(3, '0')}`;
};

// ---------------------------------------------------------------- Dropdown Center

/** Active values of a Dropdown Center list (falls back to the constants). */
const dd = () => require('./dropdownService'); // eslint-disable-line global-require
const activeList = async (id, fallback) => {
  try {
    const keys = await dd().activeKeys(id);
    return keys && keys.length ? keys : fallback;
  } catch {
    return fallback;
  }
};
const labelsOf = async (id) => {
  try {
    return Object.fromEntries(
      (await dd().activeValues(id)).map((v) => [v.key, v.label])
    );
  } catch {
    return {};
  }
};

// ---------------------------------------------------------------- brands

const getBrands = async () => {
  const [saved, used] = await Promise.all([
    AssetBrand.find().select('name isActive').lean(),
    AssetInventory.distinct('brand', { isDeleted: { $ne: true } }),
  ]);
  const map = new Map();
  // Brands turned off in the Dropdown Center stay off, even if used.
  const off = new Set(
    saved
      .filter((b) => b.isActive === false)
      .map((b) => String(b.name).trim().toLowerCase())
  );
  [...saved.map((b) => b.name), ...R.DEFAULT_BRANDS, ...used].forEach((b) => {
    const name = String(b || '').trim();
    if (name && !off.has(name.toLowerCase()) && !map.has(name.toLowerCase()))
      map.set(name.toLowerCase(), name);
  });
  return [...map.values()].sort((a, b) => a.localeCompare(b));
};

const addBrand = async (actor, name) => {
  if (!R.canManage(actor)) throw forbidden();
  const clean = String(name || '')
    .trim()
    .slice(0, 60);
  if (!clean) throw bad('Type a brand name.');
  const existing = (await getBrands()).find(
    (b) => b.toLowerCase() === clean.toLowerCase()
  );
  if (!existing) {
    await AssetBrand.updateOne(
      { key: clean.toLowerCase() },
      {
        $setOnInsert: {
          name: clean,
          key: clean.toLowerCase(),
          createdBy: actor.id,
        },
      },
      { upsert: true }
    );
    await logAction(actor, 'Brand added', clean);
  }
  return { brand: existing || clean, brands: await getBrands() };
};

// ---------------------------------------------------------------- stock

/** Spare stock by type, for the request form and the assign wizard. */
const stockByType = async () => {
  const rows = await AssetInventory.find({ isDeleted: { $ne: true } })
    .select('assetType laptopType status assignedTo')
    .lean();
  const out = Object.fromEntries(
    R.ASSET_TYPES.map((t) => [t, { total: 0, allocated: 0, spare: 0 }])
  );
  rows.forEach((a) => {
    const t = R.normalizeType(a.assetType, a.laptopType);
    const st = R.normalizeStatus(a.status);
    if (st === R.STATUS.REMOVED) return;
    if (!out[t]) out[t] = { total: 0, allocated: 0, spare: 0 };
    out[t].total += 1;
    if (st === R.STATUS.ALLOCATED) out[t].allocated += 1;
    if (st === R.STATUS.SPARE) out[t].spare += 1;
  });
  return out;
};

// ---------------------------------------------------------------- meta: tabs and badges

const getMeta = async (rawActor) => {
  const actor = await loadActor(rawActor);
  if (!actor) throw forbidden();
  const cycle = await R.getCycle();
  const manage = R.canManage(actor);
  const decide = R.canDecideApprovals(actor);
  const tl = R.isTeamLead(actor);
  const hr = R.isHr(actor);

  const [
    mine,
    myOpen,
    teamPending,
    adminPending,
    tlPendingAll,
    approvals,
    mismatch,
  ] = await Promise.all([
    AssetInventory.find({ assignedTo: actor.id, isDeleted: { $ne: true } })
      .select('status assignedTo allocatedAt verification')
      .lean(),
    AssetTicket.countDocuments({
      employee: actor.id,
      status: { $in: R.OPEN_REQUEST },
    }),
    tl
      ? AssetTicket.countDocuments({
          tl: actor.id,
          status: R.REQUEST_STATUS.PENDING_TL,
        })
      : 0,
    manage
      ? AssetTicket.countDocuments({ status: R.REQUEST_STATUS.PENDING_ADMIN })
      : 0,
    R.isSuperAdmin(actor)
      ? AssetTicket.countDocuments({ status: R.REQUEST_STATUS.PENDING_TL })
      : 0,
    decide ? AssetApproval.countDocuments({ status: 'Pending' }) : 0,
    manage
      ? AssetInventory.countDocuments({
          'verification.cycle': cycle.key,
          'verification.status': 'Mismatch',
        })
      : 0,
  ]);
  const [purchasePending, founderPending] = await Promise.all([
    manage
      ? AssetTicket.countDocuments({
          status: {
            $in: [
              R.REQUEST_STATUS.PENDING_PURCHASE,
              R.REQUEST_STATUS.ORDERED,
              ...(R.canDecidePurchase(actor)
                ? [R.REQUEST_STATUS.PENDING_FOUNDER]
                : []),
            ],
          },
        })
      : 0,
    R.canDecidePurchase(actor)
      ? AssetTicket.countDocuments({ status: R.REQUEST_STATUS.PENDING_FOUNDER })
      : 0,
  ]);
  const toVerify = mine.filter(
    (a) => R.verificationStatus(a, cycle) === 'Not verified'
  ).length;

  const tabs = [
    { id: 'mine', label: 'My Assets', badge: toVerify },
    { id: 'myreq', label: 'My Requests', badge: myOpen },
  ];
  if (tl) {
    tabs.push({ id: 'teama', label: 'Team Assets' });
    tabs.push({ id: 'teamreq', label: 'Team Requests', badge: teamPending });
  } else if (hr) {
    tabs.push({ id: 'teama', label: 'Team Assets' });
  }
  if (manage) {
    tabs.push({ id: 'all', label: 'All Assets' });
    if (!tl && !hr) tabs.push({ id: 'teama', label: 'Assigned · Team-wise' });
    else tabs.find((t) => t.id === 'teama').label = 'Assigned · Team-wise';
    tabs.push({
      id: 'allreq',
      label: 'Requests',
      badge: adminPending + tlPendingAll + purchasePending,
    });
    tabs.push({ id: 'ver', label: 'Verification', badge: mismatch });
  }
  // The Founder sees purchase requests (Super Admin already has Requests).
  if (!manage && R.canDecidePurchase(actor))
    tabs.push({ id: 'allreq', label: 'Purchase requests', badge: founderPending });
  if (decide) tabs.push({ id: 'appr', label: 'Approvals', badge: approvals });
  if (!manage && canViewInventory(actor))
    tabs.push({ id: 'inv', label: 'Inventory' });

  const myTl = actor.teamLeadId
    ? await User.findById(actor.teamLeadId).select('firstName lastName').lean()
    : null;
  // Values from the Dropdown Center (active only, in their set order).
  const types = await activeList('assetTypes', R.ASSET_TYPES);
  const requestReasons = {};
  for (const kind of R.REQUEST_KINDS) {
    // eslint-disable-next-line no-await-in-loop
    requestReasons[kind] = await activeList(
      `requestReasons.${kind}`,
      R.REQUEST_REASONS[kind] || []
    );
  }
  const lists = {
    types,
    ownership: await activeList('ownership', R.OWNERSHIP_TYPES),
    conditions: (await activeList('conditions', R.CONDITIONS)).map(cap),
    requestKinds: R.REQUEST_KINDS,
    requestReasons,
    priorities: await activeList('priorities', R.PRIORITIES),
    removalReasons: await activeList('removalReasons', R.REMOVAL_REASONS),
    purchaseCategories: await activeList(
      'purchaseCategories',
      R.PURCHASE_CATEGORIES
    ),
    slots: Object.fromEntries(
      [...new Set([...R.ASSET_TYPES, ...types])].map((t) => [t, R.photoSlots(t)])
    ),
    warrantyMonths: R.WARRANTY_MONTHS,
    warrantyOptions: R.WARRANTY_OPTIONS,
    /** Display labels (a rename in the Dropdown Center changes only these). */
    labels: {
      types: await labelsOf('assetTypes'),
      purchaseCategories: await labelsOf('purchaseCategories'),
      priorities: await labelsOf('priorities'),
      reasons: Object.assign(
        {},
        ...(await Promise.all(
          R.REQUEST_KINDS.map((k) => labelsOf(`requestReasons.${k}`))
        ))
      ),
    },
  };

  return {
    title: manage ? 'Asset Management' : 'Assets',
    me: {
      id: actor.id,
      name: fullName(actor),
      employeeId: actor.employeeId || '',
      role: actor.role,
      department: actor.department?.name || '',
      teamLead: myTl ? fullName(myTl) : '',
    },
    roles: {
      manage,
      itAdmin: R.isItAdmin(actor),
      superAdmin: R.isSuperAdmin(actor),
      shivam: R.isShivam(actor),
      decide,
      teamLead: tl,
      hr,
      inventoryViewer: canViewInventory(actor),
      skipsTl: R.skipsTlStep(actor) || !actor.teamLeadId,
      founder: R.isFounder(actor),
      decidePurchase: R.canDecidePurchase(actor),
    },
    tabs,
    cycle: {
      ...cycle,
      toVerify,
      held: mine.filter(
        (a) => R.normalizeStatus(a.status) === R.STATUS.ALLOCATED
      ).length,
    },
    lists,
    brands: manage ? await getBrands() : [],
    stock: await stockByType(),
  };
};

// ---------------------------------------------------------------- lists

/**
 * scope: mine (my assets) · team (Team Assets / Assigned · Team-wise) ·
 * all (All Assets, Inventory).
 */
const listAssets = async (rawActor, scope = 'mine') => {
  const actor = await loadActor(rawActor);
  const cycle = await R.getCycle();
  const base = { isDeleted: { $ne: true } };

  if (scope === 'mine') {
    const rows = await AssetInventory.find({ ...base, assignedTo: actor.id })
      .populate(HOLDER_POPULATE)
      .sort({ allocatedAt: -1 });
    const returned = await AssetInventory.find({
      ...base,
      'assignments.employee': actor.id,
    })
      .select('assetId assetName assetType laptopType assignments')
      .lean();
    const past = [];
    returned.forEach((a) =>
      (a.assignments || [])
        .filter((x) => idOf(x.employee) === actor.id && x.to)
        .forEach((x) =>
          past.push({
            id: String(a._id),
            assetId: a.assetId,
            name: a.assetName,
            type: R.normalizeType(a.assetType, a.laptopType),
            from: x.from,
            returnedOn: x.to,
            comment: x.returnComment || '',
            condition: x.returnCondition || '',
          })
        )
    );
    past.sort((x, y) => new Date(y.returnedOn) - new Date(x.returnedOn));
    return {
      cycle,
      rows: rows
        .filter((a) => R.normalizeStatus(a.status) !== R.STATUS.REMOVED)
        .map((a) => decorate(a, cycle, { hideSerial: true })),
      returned: past,
    };
  }

  if (scope === 'team') {
    if (!R.isTeamLead(actor) && !R.isHr(actor) && !R.canManage(actor))
      throw forbidden();
    const q = { ...base, assignedTo: { $ne: null } };
    const ids = R.canManage(actor) ? null : await teamMemberIds(actor);
    if (ids) q.assignedTo = { $in: ids.filter((x) => String(x) !== actor.id) };
    const rows = await AssetInventory.find(q).populate(HOLDER_POPULATE);
    return {
      cycle,
      rows: rows
        .filter(
          (a) =>
            a.assignedTo && R.normalizeStatus(a.status) !== R.STATUS.REMOVED
        )
        .map((a) => decorate(a, cycle)),
    };
  }

  if (scope === 'all') {
    if (!canViewInventory(actor)) throw forbidden();
    const rows = await AssetInventory.find(base)
      .populate(HOLDER_POPULATE)
      .sort({ createdAt: -1 });
    return { cycle, rows: rows.map((a) => decorate(a, cycle)) };
  }
  throw bad('Unknown list.');
};

// ---------------------------------------------------------------- asset page

const canSeeAsset = async (actor, asset) => {
  if (canViewInventory(actor)) return true;
  const holderId = idOf(asset.assignedTo);
  if (holderId && holderId === actor.id) return true;
  if ((asset.assignments || []).some((x) => idOf(x.employee) === actor.id))
    return true;
  if (holderId && (R.isTeamLead(actor) || R.isHr(actor))) {
    const ids = (await teamMemberIds(actor)).map(String);
    return ids.includes(holderId);
  }
  return false;
};

const getAsset = async (rawActor, id) => {
  const actor = await loadActor(rawActor);
  const cycle = await R.getCycle();
  const asset = await loadAsset(id);
  if (!(await canSeeAsset(actor, asset))) throw forbidden();
  const viewerIsHolder =
    idOf(asset.assignedTo) === actor.id && !canViewInventory(actor);
  const plain = asset.toObject();

  const [approvals, tickets, logs] = await Promise.all([
    AssetApproval.find({ asset: asset._id }).sort({ createdAt: -1 }).lean(),
    AssetTicket.find({
      $or: [{ asset: asset._id }, { fulfilledAsset: asset._id }],
    })
      .populate('employee', 'firstName lastName employeeId')
      .sort({ createdAt: -1 })
      .lean(),
    canViewInventory(actor)
      ? AssetLog.find({ asset: asset._id }).sort({ at: -1 }).limit(300).lean()
      : [],
  ]);

  return {
    asset: decorate(asset, cycle, { hideSerial: viewerIsHolder }),
    photos: withUrls(plain.photos),
    issuePhotos: withUrls(plain.issuePhotos),
    invoice: plain.invoice?.path
      ? {
          name: plain.invoice.name || 'Invoice',
          url: fileUrl(plain.invoice.path),
          date: plain.invoice.date,
        }
      : null,
    history: (plain.history || [])
      .map((h) => ({
        id: String(h._id),
        kind: h.kind,
        text: h.text,
        at: h.at,
        byName: h.byName || '',
        employeeName: h.employeeName || '',
        photos: withUrls(h.photos),
      }))
      .sort((a, b) => new Date(b.at) - new Date(a.at)),
    assignments: (plain.assignments || [])
      .map((x) => ({
        employeeName: x.employeeName,
        from: x.from,
        to: x.to,
        type: x.type,
        notes: x.notes,
        returnCondition: x.returnCondition,
        returnComment: x.returnComment,
        issuePhotos: withUrls(x.issuePhotos),
        returnPhotos: withUrls(x.returnPhotos),
      }))
      .sort((a, b) => new Date(b.from) - new Date(a.from)),
    verifications: (plain.verifications || [])
      .map((v) => ({
        cycle: v.cycle,
        status: v.status,
        serialEntered: viewerIsHolder ? undefined : v.serialEntered,
        at: v.at,
        byName: v.byName,
        comment: v.comment,
        flagNote: v.flagNote,
        photos: withUrls(v.photos),
      }))
      .sort((a, b) => new Date(b.at) - new Date(a.at)),
    currentVerification:
      plain.verification && plain.verification.cycle === cycle.key
        ? {
            status: plain.verification.status,
            serialEntered: viewerIsHolder
              ? undefined
              : plain.verification.serialEntered,
            at: plain.verification.at,
            comment: plain.verification.comment,
            flagNote: plain.verification.flagNote,
            photos: withUrls(plain.verification.photos),
          }
        : null,
    approvals: approvals.map((x) => ({
      id: String(x._id),
      kind: x.kind,
      status: x.status,
      changes: x.changes,
      reason: x.reason,
      remarks: x.remarks,
      requestedByName: x.requestedByName,
      createdAt: x.createdAt,
      dueAt: x.dueAt,
      decidedByName: x.decidedByName,
      decidedAt: x.decidedAt,
      decisionRemarks: x.decisionRemarks,
    })),
    requests: tickets.map((t) => ({
      id: String(t._id),
      reqId: mail.reqId(t),
      kind: t.kind,
      status: t.status,
      employeeName: fullName(t.employee),
      createdAt: t.createdAt,
    })),
    logs: logs.map((l) => ({
      action: l.action,
      detail: l.detail,
      byName: l.byName,
      at: l.at,
    })),
    can: {
      manage: R.canManage(actor),
      verify: idOf(asset.assignedTo) === actor.id,
    },
  };
};

// ---------------------------------------------------------------- invoice + OCR

let openai = null;
const getOpenAi = () => {
  if (openai || !process.env.OPENAI_API_KEY) return openai;

  const OpenAI = require('openai');
  openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 25000 });
  return openai;
};

/** Reads the invoice date from a photo or PDF of the invoice. Null when it can't. */
const readInvoiceDate = async (file) => {
  const client = getOpenAi();
  if (!client) return null;
  const b64 = file.buffer.toString('base64');
  const isPdf = /pdf/i.test(file.mimetype || '');
  const part = isPdf
    ? {
        type: 'file',
        file: {
          filename: file.originalname || 'invoice.pdf',
          file_data: `data:application/pdf;base64,${b64}`,
        },
      }
    : {
        type: 'image_url',
        image_url: { url: `data:${file.mimetype};base64,${b64}` },
      };
  try {
    const res = await client.chat.completions.create({
      model:
        process.env.OPENAI_OCR_MODEL ||
        process.env.OPENAI_MODEL ||
        'gpt-4o-mini',
      temperature: 0,
      max_tokens: 100,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'This is a purchase invoice. Return JSON {"invoiceDate":"YYYY-MM-DD","invoiceNumber":"..."} with the invoice date and number. Use null for anything you cannot read.',
            },
            part,
          ],
        },
      ],
    });
    const json = JSON.parse(res.choices?.[0]?.message?.content || '{}');
    const d = json.invoiceDate
      ? new Date(`${json.invoiceDate}T12:00:00`)
      : null;
    if (
      !d ||
      Number.isNaN(d.getTime()) ||
      d > new Date() ||
      d.getFullYear() < 2000
    )
      return { date: null, number: json.invoiceNumber || null };
    return { date: d, number: json.invoiceNumber || null };
  } catch (err) {
    logger.warn(`Invoice OCR failed: ${err.message}`);
    return null;
  }
};

const uploadInvoice = async (rawActor, files) => {
  if (!R.canManage(rawActor)) throw forbidden();
  const file = (files || [])[0];
  if (!file) throw bad('Upload the invoice (PDF or photo).');
  if (
    !/^image\//.test(file.mimetype || '') &&
    !/pdf/i.test(file.mimetype || '')
  ) {
    throw bad('The invoice must be a PDF or a photo.');
  }
  const path = await uploadToAWS(
    file.buffer,
    file.originalname || 'invoice',
    INVOICE_FOLDER
  );
  const ocr = await readInvoiceDate(file);
  const date = ocr?.date || null;
  return {
    path,
    name: file.originalname || 'Invoice',
    url: fileUrl(path),
    date,
    number: ocr?.number || null,
    read: !!date,
    warrantyEnd: date ? addMonths(date, R.WARRANTY_MONTHS) : null,
  };
};

// ---------------------------------------------------------------- add asset

const createAsset = async (rawActor, body, files) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor))
    throw forbidden('Only IT Admin and Super Admin can add assets.');
  const type = String(body.type || '').trim();
  const ownership = String(body.ownership || '').trim();
  const name = String(body.name || '').trim();
  const brand = String(body.brand || '').trim();
  const serial = cleanSerial(body.serial);
  const condition = String(body.condition || '')
    .trim()
    .toLowerCase();
  const [types, ownerships] = await Promise.all([
    activeList('assetTypes', R.ASSET_TYPES),
    activeList('ownership', R.OWNERSHIP_TYPES),
  ]);
  if (!types.includes(type)) throw bad('Pick the asset type.');
  if (!ownerships.includes(ownership))
    throw bad('Pick the primary asset type.');
  // Bought for a purchase request: link it, so its History says so.
  let purchaseTicket = null;
  if (body.purchaseRequestId) {
    if (!isValidId(body.purchaseRequestId)) throw bad('Request not found.');
    purchaseTicket = await AssetTicket.findById(body.purchaseRequestId);
    if (
      !purchaseTicket ||
      purchaseTicket.kind !== 'Purchase' ||
      purchaseTicket.status !== R.REQUEST_STATUS.ORDERED
    )
      throw bad('This purchase request is not waiting for the item.');
  }
  if (!name || !brand || !serial) throw bad('Fill in all the required fields.');
  if (!R.CONDITIONS.includes(condition)) throw bad('Pick the condition.');
  if (await serialTaken(serial))
    throw bad('This serial number already exists in inventory.');
  if (!body.invoicePath)
    throw bad('Upload the invoice so the warranty can be worked out.');
  const invoiceDate = body.invoiceDate
    ? new Date(`${String(body.invoiceDate).slice(0, 10)}T12:00:00`)
    : null;
  if (!invoiceDate || Number.isNaN(invoiceDate.getTime()))
    throw bad('Add the invoice date.');
  if (invoiceDate > new Date())
    throw bad('The invoice date can’t be in the future.');

  // Under warranty? Then for 3, 6 or 12 months from the invoice date.
  const underWarranty = !['false', 'no', '0'].includes(
    String(body.underWarranty ?? 'true')
      .trim()
      .toLowerCase()
  );
  const warrantyMonths = underWarranty ? Number(body.warrantyMonths) : 0;
  if (underWarranty && !R.WARRANTY_OPTIONS.includes(warrantyMonths))
    throw bad('Pick the warranty period: 3, 6 or 12 months.');

  const photos = await takePhotos(files, type);
  const warrantyEnd = underWarranty
    ? addMonths(invoiceDate, warrantyMonths)
    : undefined;
  const assetId = await nextAssetId();
  const asset = await AssetInventory.create({
    assetId,
    ...R.storeType(type),
    ownership,
    assetName: name,
    brand,
    model: String(body.model || '').trim(),
    serialNumber: serial,
    condition: R.storeCondition(condition),
    specifications: String(body.specifications || '').trim(),
    notes: String(body.notes || '')
      .trim()
      .slice(0, 2000),
    purchaseDate: body.purchaseDate ? new Date(body.purchaseDate) : undefined,
    status: R.DB_STATUS.SPARE,
    invoice: {
      path: body.invoicePath,
      name: String(body.invoiceName || 'Invoice').slice(0, 200),
      date: invoiceDate,
    },
    warrantyEnd,
    underWarranty,
    warrantyMonths,
    photos,
    createdBy: actor.id,
    purchaseRequest: purchaseTicket?._id,
    history: [
      history(actor, 'added', `Added to inventory by ${actorLabel(actor)}`, {
        photos,
      }),
      ...(purchaseTicket
        ? [
            history(
              actor,
              'purchase',
              `Bought for ${mail.reqId(purchaseTicket)} (${purchaseTicket.purchase?.itemName || purchaseTicket.assetType})`,
              { ref: mail.reqId(purchaseTicket) }
            ),
          ]
        : []),
      history(
        actor,
        'invoice',
        underWarranty
          ? `Invoice dated ${mail.fmtDate(invoiceDate)} · ${warrantyMonths} months warranty, till ${mail.fmtDate(warrantyEnd)}`
          : `Invoice dated ${mail.fmtDate(invoiceDate)} · not under warranty`
      ),
    ],
  });
  // Keep the brand in the list for everyone.
  await AssetBrand.updateOne(
    { key: brand.toLowerCase() },
    {
      $setOnInsert: {
        name: brand,
        key: brand.toLowerCase(),
        createdBy: actor.id,
      },
    },
    { upsert: true }
  ).catch(() => {});
  await logAction(actor, 'Asset added', `${assetId} · ${name} (${serial})`, {
    asset: asset._id,
    ticket: purchaseTicket?._id,
  });
  if (purchaseTicket) {
    purchaseTicket.activity.push({
      text: `Added to inventory as ${assetId} (${name}) by ${actorLabel(actor)} · next: assign it`,
      by: actor.id,
      byName: actorLabel(actor),
    });
    await purchaseTicket.save();
  }
  const cycle = await R.getCycle();
  return decorate(asset, cycle);
};

// ---------------------------------------------------------------- assign

const sameFamily = (a, b) => a === b || (R.isLaptop(a) && R.isLaptop(b));

const assignAsset = async (rawActor, id, body, files) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor))
    throw forbidden('Only IT Admin and Super Admin can assign assets.');
  const asset = await loadAsset(id);
  const status = R.normalizeStatus(asset.status);
  if (status !== R.STATUS.SPARE || asset.assignedTo)
    throw bad('Only spare assets can be assigned.');
  if (asset.pending?.kind)
    throw bad('This asset is waiting for Shivam’s approval.');
  if (!isValidId(body.employeeId)) throw bad('Pick the employee.');
  const employee = await User.findById(body.employeeId).select(
    'firstName lastName email employeeId team status isLoginDisabled'
  );
  if (
    !employee ||
    employee.isLoginDisabled ||
    [EMPLOYEE_STATUS.TERMINATED, EMPLOYEE_STATUS.ABSCONDED].includes(
      employee.status
    )
  ) {
    throw bad('This employee can’t be assigned assets.');
  }
  const type = R.normalizeType(asset.assetType, asset.laptopType);

  let ticket = null;
  if (body.ticketId) {
    if (!isValidId(body.ticketId)) throw bad('Request not found.');
    ticket = await AssetTicket.findById(body.ticketId);
    const isPurchase = ticket?.kind === 'Purchase';
    if (
      !ticket ||
      (isPurchase
        ? ticket.status !== R.REQUEST_STATUS.ORDERED
        : ticket.status !== R.REQUEST_STATUS.PENDING_ADMIN ||
          !['New asset', 'Replacement'].includes(ticket.kind))
    ) {
      throw bad('This request is not waiting to be fulfilled.');
    }
    if (idOf(ticket.employee) !== String(employee._id))
      throw bad('This request is for someone else.');
    // A bought item can be any type; in-list requests need the same type.
    if (!isPurchase && !sameFamily(ticket.assetType, type))
      throw bad(`This request needs a ${ticket.assetType}.`);
  }
  const requestComment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  if (ticket && !requestComment)
    throw bad('Add a comment for the request. The employee will see it.');

  const assignmentType =
    body.assignmentType === 'Temporary' ? 'Temporary' : 'Permanent';
  const notes = String(body.notes || '')
    .trim()
    .slice(0, 1000);
  const photos = await takePhotos(files, type);
  const now = new Date();

  const record = await Assets.create({
    inventoryAsset: asset._id,
    assignee: employee._id,
    assignedDate: now,
    assignmentType: assignmentType.toLowerCase(),
    temporaryUntil:
      assignmentType === 'Temporary' ? addMonths(now, 1) : undefined,
    // Against a request the employee acknowledges it themselves (closes the request).
    status: ticket ? 'assigned' : 'acknowledged',
    acknowledgedDate: ticket ? undefined : now,
    description: notes || undefined,
    assignedBy: actor.id,
  });

  asset.status = R.DB_STATUS.ALLOCATED;
  asset.assignedTo = employee._id;
  asset.allocatedAt = now;
  asset.assignmentType = assignmentType;
  asset.assignmentNotes = notes;
  asset.issuePhotos = photos;
  asset.assignmentRef = record._id;
  asset.verification = undefined;
  asset.assignments.push({
    employee: employee._id,
    employeeName: fullName(employee),
    from: now,
    type: assignmentType,
    notes,
    issuePhotos: photos,
    assignedByName: actorLabel(actor),
  });
  asset.history.push(
    history(
      actor,
      'assigned',
      `Assigned to ${fullName(employee)} (${employee.employeeId || ''}) · ${assignmentType}${notes ? ` · ${notes}` : ''}`,
      {
        employee: employee._id,
        employeeName: fullName(employee),
        photos,
        ref: ticket ? mail.reqId(ticket) : undefined,
      }
    )
  );
  await asset.save();
  await logAction(
    actor,
    'Asset assigned',
    `${asset.assetId} · ${asset.assetName} → ${fullName(employee)}`,
    {
      asset: asset._id,
      ticket: ticket?._id,
    }
  );
  mail.assetAssigned(employee, asset, actor);

  let collectOld = null;
  if (ticket) {
    // The request closes only when the employee acknowledges the asset.
    ticket.status = R.REQUEST_STATUS.PENDING_ACK;
    ticket.fulfilledAsset = asset._id;
    ticket.adminComment = requestComment;
    ticket.activity.push({
      text: `Assigned ${asset.assetId} (${asset.assetName}) by ${actorLabel(actor)}: “${requestComment}” · waiting for the employee to acknowledge`,
      by: actor.id,
      byName: actorLabel(actor),
    });
    await ticket.save();
    await logAction(
      actor,
      'Request assigned',
      `${mail.reqId(ticket)} · ${asset.assetId} · waiting for acknowledgement`,
      { ticket: ticket._id, asset: asset._id }
    );
    mail.requestStep({
      ticket,
      employee,
      step: 'assigned',
      actor,
      note: `${asset.assetName} (${asset.assetId}) is assigned to you.`,
      comment: requestComment,
    });
    if (ticket.kind === 'Replacement' && ticket.asset) {
      const old = await AssetInventory.findById(ticket.asset)
        .select('assetId assetName assignedTo')
        .lean();
      if (old && idOf(old.assignedTo) === String(employee._id))
        collectOld = {
          id: String(old._id),
          assetId: old.assetId,
          name: old.assetName,
        };
    }
  }
  const cycle = await R.getCycle();
  const fresh = await loadAsset(asset._id);
  return { asset: decorate(fresh, cycle), collectOld };
};

// ---------------------------------------------------------------- return

/** Clears the holder and records the return on the asset. Shared with exit clearance. */
const recordReturn = async (
  asset,
  actor,
  { photos, condition, comment, ref, via }
) => {
  const now = new Date();
  const holder = asset.assignedTo;
  const holderId = idOf(holder);
  const holderName =
    typeof holder === 'object' && holder?.firstName ? fullName(holder) : '';
  if (asset.assignmentRef) {
    await Assets.updateOne(
      { _id: asset.assignmentRef },
      {
        $set: {
          status: 'returned',
          returnDate: now,
          returnReason: (comment || via || 'Returned').slice(0, 1000),
          updatedBy: actor?.id,
        },
      }
    );
  } else if (holderId) {
    await Assets.updateMany(
      {
        inventoryAsset: asset._id,
        assignee: holderId,
        status: { $nin: ['returned', 'cancelled'] },
      },
      {
        $set: {
          status: 'returned',
          returnDate: now,
          returnReason: (comment || via || 'Returned').slice(0, 1000),
          updatedBy: actor?.id,
        },
      }
    );
  }
  const open = [...(asset.assignments || [])]
    .reverse()
    .find((x) => idOf(x.employee) === holderId && !x.to);
  if (open) {
    open.to = now;
    open.returnPhotos = photos;
    open.returnCondition = condition;
    open.returnComment = comment;
    open.collectedByName = actorLabel(actor);
  } else if (holderId) {
    asset.assignments.push({
      employee: holderId,
      employeeName: holderName,
      from: asset.allocatedAt,
      to: now,
      returnPhotos: photos,
      returnCondition: condition,
      returnComment: comment,
      collectedByName: actorLabel(actor),
    });
  }
  asset.history.push(
    history(
      actor,
      'returned',
      `Returned by ${holderName || 'the employee'} · collected by ${actorLabel(actor)}${via ? ` (${via})` : ''} · condition ${condition}${comment ? ` · ${comment}` : ''}`,
      { employee: holderId || undefined, employeeName: holderName, photos, ref }
    )
  );
  asset.status = R.DB_STATUS.SPARE;
  asset.assignedTo = null;
  asset.allocatedAt = undefined;
  asset.assignmentType = undefined;
  asset.assignmentNotes = undefined;
  asset.assignmentRef = undefined;
  asset.issuePhotos = undefined;
  asset.verification = undefined;
  if (condition === 'Damaged') asset.condition = R.storeCondition('damaged');
  await asset.save();
  return { holderId, holderName };
};

const returnAsset = async (rawActor, id, body, files) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor))
    throw forbidden('Only IT Admin and Super Admin can take an asset back.');
  const asset = await loadAsset(id);
  if (!asset.assignedTo)
    throw bad('Not assigned to anyone, so there’s nothing to return.');
  const condition = body.condition === 'Damaged' ? 'Damaged' : 'Good';
  const comment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  if (condition === 'Damaged' && !comment)
    throw bad('Describe the damage in the comments.');
  const type = R.normalizeType(asset.assetType, asset.laptopType);

  let ticket = null;
  if (body.ticketId) {
    if (!isValidId(body.ticketId)) throw bad('Request not found.');
    ticket = await AssetTicket.findById(body.ticketId);
    if (!ticket) throw bad('Request not found.');
    if (
      ticket.kind === 'Return' &&
      ticket.status !== R.REQUEST_STATUS.PENDING_ADMIN
    ) {
      throw bad('This return request is not waiting to be fulfilled.');
    }
    if (idOf(ticket.asset) !== String(asset._id))
      throw bad('This request is about another asset.');
    if (!comment)
      throw bad('Add a comment for the request. The employee will see it.');
  }

  const photos = await takePhotos(files, type);
  const employee = await User.findById(
    asset.assignedTo._id || asset.assignedTo
  ).select('firstName lastName email team employeeId');
  const { holderName } = await recordReturn(asset, actor, {
    photos,
    condition,
    comment,
    ref: ticket ? mail.reqId(ticket) : undefined,
    via: ticket
      ? `${ticket.kind.toLowerCase()} request ${mail.reqId(ticket)}`
      : '',
  });
  await logAction(
    actor,
    'Asset returned',
    `${asset.assetId} · ${asset.assetName} from ${holderName}`,
    {
      asset: asset._id,
      ticket: ticket?._id,
    }
  );
  if (employee) mail.assetReturned(employee, asset, actor);

  if (ticket && ticket.kind === 'Return') {
    ticket.status = R.REQUEST_STATUS.FULFILLED;
    ticket.fulfilledAt = new Date();
    ticket.adminComment = comment;
    ticket.activity.push({
      text: `Asset collected by ${actorLabel(actor)} with return photos: “${comment}”`,
      by: actor.id,
      byName: actorLabel(actor),
    });
    await ticket.save();
    mail.requestStep({
      ticket,
      employee,
      step: 'fulfilled',
      actor,
      note: `${asset.assetName} (${asset.assetId}) has been collected.`,
      comment,
    });
  } else if (ticket && ticket.kind === 'Replacement') {
    ticket.activity.push({
      text: `Old asset ${asset.assetId} collected by ${actorLabel(actor)}: “${comment}”`,
      by: actor.id,
      byName: actorLabel(actor),
    });
    await ticket.save();
  }
  const cycle = await R.getCycle();
  return decorate(await loadAsset(asset._id), cycle);
};

/**
 * Exit clearance (resignation module) collected the asset: record it here too
 * so the asset is spare again and its history shows the return photos.
 */
const recordClearanceReturn = async (
  actor,
  inventoryId,
  { photos, condition, note }
) => {
  try {
    const asset =
      await AssetInventory.findById(inventoryId).populate(HOLDER_POPULATE);
    if (!asset || !asset.assignedTo) return;
    asset.assignmentRef = undefined; // the clearance already closed the assignment record
    await recordReturn(asset, actor, {
      photos,
      condition,
      comment: note || '',
      via: 'exit clearance',
    });
    await logAction(
      actor,
      'Asset returned',
      `${asset.assetId} · collected during exit clearance`,
      { asset: asset._id }
    );
  } catch (err) {
    logger.error(
      `Clearance return not recorded on asset ${inventoryId}: ${err.message}`
    );
  }
};

// ---------------------------------------------------------------- update / delete → Shivam

const EDIT_FIELDS = [
  ['assetName', 'Asset name', 'name'],
  ['brand', 'Brand', 'brand'],
  ['model', 'Model', 'model'],
  ['serialNumber', 'Serial number', 'serial'],
  ['condition', 'Condition', 'condition'],
  ['specifications', 'Specifications', 'specifications'],
];

const requestEdit = async (rawActor, id, body) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const asset = await loadAsset(id);
  if (R.normalizeStatus(asset.status) === R.STATUS.REMOVED)
    throw bad('This asset has been deleted.');
  if (asset.pending?.kind)
    throw bad('This asset already has a request waiting for Shivam.');
  const reason = String(body.reason || '')
    .trim()
    .slice(0, 1000);

  const changes = [];
  EDIT_FIELDS.forEach(([field, label, key]) => {
    if (body[key] === undefined) return;
    let to = String(body[key] || '').trim();
    let from = String(asset[field] || '').trim();
    if (field === 'serialNumber') to = cleanSerial(to);
    if (field === 'condition') {
      to = to.toLowerCase();
      from = R.conditionKey(from) || 'good';
      if (!R.CONDITIONS.includes(to)) return;
    }
    if (to !== from)
      changes.push({
        field,
        label,
        from: field === 'condition' ? cap(from) : from,
        to: field === 'condition' ? cap(to) : to,
      });
  });
  if (!changes.length) throw bad('Change at least one detail.');
  if (!reason) throw bad('Add a reason for the change.');
  if (
    changes.some(
      (c) => ['assetName', 'brand', 'serialNumber'].includes(c.field) && !c.to
    )
  ) {
    throw bad('Name, brand and serial number can’t be empty.');
  }
  const serialChange = changes.find((c) => c.field === 'serialNumber');
  if (serialChange && (await serialTaken(serialChange.to, asset._id)))
    throw bad('This serial number already exists in inventory.');

  const approval = await AssetApproval.create({
    kind: 'edit',
    asset: asset._id,
    changes,
    reason,
    requestedBy: actor.id,
    requestedByName: actorLabel(actor),
    dueAt: new Date(Date.now() + R.APPROVAL_HOURS * 3600 * 1000),
  });
  asset.pending = { kind: 'edit', approval: approval._id };
  asset.history.push(
    history(
      actor,
      'edit-requested',
      `Update requested by ${actorLabel(actor)} · ${changes.map((c) => c.label).join(', ')} · ${reason}`
    )
  );
  await asset.save();
  await logAction(
    actor,
    'Update sent to Shivam',
    `${asset.assetId} · ${changes.map((c) => `${c.label}: ${c.from || '—'} → ${c.to || '—'}`).join('; ')}`,
    {
      asset: asset._id,
      approval: approval._id,
    }
  );
  mail.approvalRaised(approval, asset, actor);
  return {
    approval: { id: String(approval._id), dueAt: approval.dueAt, changes },
  };
};

const requestRemoval = async (rawActor, id, body) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const asset = await loadAsset(id);
  if (asset.pending?.kind)
    throw bad('This asset already has a request waiting for Shivam.');
  if (R.normalizeStatus(asset.status) !== R.STATUS.SPARE || asset.assignedTo) {
    throw bad('Assigned to an employee. Unassign it first to delete it.');
  }
  const reason = String(body.reason || '').trim();
  const remarks = String(body.remarks || '')
    .trim()
    .slice(0, 2000);
  const removalReasons = await activeList('removalReasons', R.REMOVAL_REASONS);
  if (!removalReasons.includes(reason)) throw bad('Pick a reason.');
  if (!remarks) throw bad('Remarks are required.');
  const approval = await AssetApproval.create({
    kind: 'removal',
    asset: asset._id,
    reason,
    remarks,
    requestedBy: actor.id,
    requestedByName: actorLabel(actor),
    dueAt: new Date(Date.now() + R.APPROVAL_HOURS * 3600 * 1000),
  });
  asset.prevStatus = asset.status || R.DB_STATUS.SPARE;
  asset.status = R.DB_STATUS.REMOVAL_PENDING;
  asset.pending = { kind: 'removal', approval: approval._id };
  asset.history.push(
    history(
      actor,
      'removal-requested',
      `Deletion requested by ${actorLabel(actor)} · ${reason} · ${remarks}`
    )
  );
  await asset.save();
  await logAction(
    actor,
    'Deletion sent to Shivam',
    `${asset.assetId} · ${reason}`,
    { asset: asset._id, approval: approval._id }
  );
  mail.approvalRaised(approval, asset, actor);
  return { approval: { id: String(approval._id), dueAt: approval.dueAt } };
};

const shapeApproval = (x) => {
  const a = x.asset || {};
  return {
    id: String(x._id),
    kind: x.kind,
    status: x.status,
    changes: x.changes || [],
    reason: x.reason,
    remarks: x.remarks,
    requestedByName: x.requestedByName,
    createdAt: x.createdAt,
    dueAt: x.dueAt,
    overdue: x.status === 'Pending' && new Date(x.dueAt) < new Date(),
    decidedByName: x.decidedByName,
    decidedAt: x.decidedAt,
    decisionRemarks: x.decisionRemarks,
    asset: a._id
      ? {
          id: String(a._id),
          assetId: a.assetId,
          name: a.assetName,
          type: R.normalizeType(a.assetType, a.laptopType),
          serial: a.serialNumber,
          status: a.status || R.DB_STATUS.SPARE,
          history: (a.history || [])
            .slice(-8)
            .map((h) => ({ text: h.text, at: h.at })),
        }
      : null,
  };
};

const listApprovals = async (rawActor) => {
  const actor = await loadActor(rawActor);
  if (!R.canDecideApprovals(actor) && !R.canManage(actor)) throw forbidden();
  const rows = await AssetApproval.find()
    .populate(
      'asset',
      'assetId assetName assetType laptopType serialNumber status history'
    )
    .sort({ createdAt: -1 })
    .limit(1000)
    .lean();
  return {
    canDecide: R.canDecideApprovals(actor),
    pending: rows
      .filter((r) => r.status === 'Pending')
      .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt))
      .map(shapeApproval),
    decided: rows.filter((r) => r.status !== 'Pending').map(shapeApproval),
  };
};

const decideApproval = async (rawActor, id, body) => {
  const actor = await loadActor(rawActor);
  if (!R.canDecideApprovals(actor))
    throw forbidden('Only Shivam Chawla or Super Admin can decide this.');
  if (!isValidId(id)) throw notFound('Request not found.');
  const approval = await AssetApproval.findById(id);
  if (!approval) throw notFound('Request not found.');
  if (approval.status !== 'Pending')
    throw bad('This request is already decided.');
  const approve = body.decision === 'approve';
  const remarks = String(body.remarks || '')
    .trim()
    .slice(0, 2000);
  if (!approve && !remarks) throw bad('Add remarks to reject.');
  const asset = await AssetInventory.findById(approval.asset);
  if (!asset) throw notFound();

  approval.status = approve ? 'Approved' : 'Rejected';
  approval.decidedBy = actor.id;
  approval.decidedByName = actorLabel(actor);
  approval.decidedAt = new Date();
  approval.decisionRemarks = remarks;
  const who = R.isShivam(actor) ? 'Shivam' : actorLabel(actor);

  if (approval.kind === 'edit') {
    if (approve) {
      const serialChange = approval.changes.find(
        (c) => c.field === 'serialNumber'
      );
      if (serialChange && (await serialTaken(serialChange.to, asset._id))) {
        throw bad(
          'The new serial number now belongs to another asset. Reject this request.'
        );
      }
      approval.changes.forEach((c) => {
        asset[c.field] =
          c.field === 'condition' ? R.storeCondition(c.to) : c.to;
      });
      asset.history.push(
        history(
          actor,
          'edited',
          `Details updated (${approval.changes.map((c) => `${c.label}: ${c.from || '—'} → ${c.to || '—'}`).join('; ')}) · approved by ${who}${remarks ? ` · ${remarks}` : ''}`
        )
      );
    } else {
      asset.history.push(
        history(actor, 'edit-rejected', `Update rejected by ${who}: ${remarks}`)
      );
    }
  } else if (approve) {
    // Soft delete: the asset stays in the database with status "deleted".
    asset.status = R.DB_STATUS.REMOVED;
    asset.removedReason = approval.reason;
    asset.removedAt = new Date();
    asset.history.push(
      history(
        actor,
        'removed',
        `Deleted (${approval.reason}) · approved by ${who}${remarks ? ` · ${remarks}` : ''}`
      )
    );
  } else {
    asset.status = asset.prevStatus || R.DB_STATUS.SPARE;
    asset.history.push(
      history(
        actor,
        'removal-rejected',
        `Deletion rejected by ${who}: ${remarks}`
      )
    );
  }
  asset.pending = { kind: null, approval: undefined };
  await asset.save();
  await approval.save();
  await logAction(
    actor,
    `${approval.kind === 'edit' ? 'Update' : 'Deletion'} ${approval.status.toLowerCase()}`,
    `${asset.assetId}${remarks ? ` · ${remarks}` : ''}`,
    {
      asset: asset._id,
      approval: approval._id,
    }
  );
  const requester = await User.findById(approval.requestedBy)
    .select('email team')
    .lean();
  mail.approvalDecided(approval, asset, actor, requester);
  return shapeApproval({ ...approval.toObject(), asset: asset.toObject() });
};

// ---------------------------------------------------------------- verification

const verifyAsset = async (rawActor, id, body, files) => {
  const actor = await loadActor(rawActor);
  const asset = await loadAsset(id);
  if (
    idOf(asset.assignedTo) !== actor.id ||
    R.normalizeStatus(asset.status) !== R.STATUS.ALLOCATED
  ) {
    throw forbidden('Only the person holding this asset can verify it.');
  }
  const cycle = await R.getCycle();
  if (asset.verification?.cycle === cycle.key)
    throw bad(`Already verified for ${cycle.month}.`);
  const entered = cleanSerial(body.serial);
  if (!entered) throw bad('Type the serial number from the asset.');
  const type = R.normalizeType(asset.assetType, asset.laptopType);
  const photos = await takePhotos(files, type);
  const ok = entered === cleanSerial(asset.serialNumber);
  const comment = String(body.comment || '')
    .trim()
    .slice(0, 1000);
  const v = {
    cycle: cycle.key,
    status: ok ? 'Verified' : 'Mismatch',
    serialEntered: entered,
    photos,
    comment,
    at: new Date(),
    by: actor.id,
    byName: fullName(actor),
  };
  asset.verification = v;
  asset.verifications.push(v);
  asset.history.push(
    history(
      actor,
      'verified',
      `${cycle.label} check by ${fullName(actor)}: ${v.status}${ok ? '' : ` (entered ${entered})`}${comment ? ` · ${comment}` : ''}`,
      {
        photos,
        employee: actor.id,
        employeeName: fullName(actor),
      }
    )
  );
  await asset.save();
  await logAction(
    actor,
    ok ? 'Asset verified' : 'Verification mismatch',
    `${asset.assetId} · ${cycle.key}`,
    { asset: asset._id }
  );
  if (!ok) {
    mail.send({
      template: 'V-MISMATCH',
      to: await mail.itAdminEmails(actor.team),
      asset: asset._id,
      actor,
      subject: `Serial mismatch: ${asset.assetName} (${asset.assetId}) · ${fullName(actor)}`,
      body: `<p>${fullName(actor)} entered serial <b>${entered}</b> for ${asset.assetName} (${asset.assetId}); the record says <b>${asset.serialNumber}</b>. They have been asked to visit the Admin desk.</p>`,
    });
  }
  return {
    status: v.status,
    serial: ok ? asset.serialNumber : null,
    entered,
    asset: decorate(await loadAsset(asset._id), cycle, { hideSerial: true }),
  };
};

const flagAsset = async (rawActor, id, body) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const asset = await loadAsset(id);
  const cycle = await R.getCycle();
  if (!asset.verification || asset.verification.cycle !== cycle.key)
    throw bad('Nothing to flag: not verified this month.');
  const note = String(body.note || '')
    .trim()
    .slice(0, 1000);
  asset.verification.status = 'Flagged';
  asset.verification.flagNote = note;
  asset.verification.flaggedBy = actorLabel(actor);
  asset.verification.flaggedAt = new Date();
  const last = asset.verifications[asset.verifications.length - 1];
  if (last && last.cycle === cycle.key) {
    last.status = 'Flagged';
    last.flagNote = note;
  }
  asset.markModified('verification');
  asset.markModified('verifications');
  asset.history.push(
    history(
      actor,
      'flagged',
      `Condition issue flagged by ${actorLabel(actor)}${note ? ` · ${note}` : ''}`
    )
  );
  await asset.save();
  await logAction(
    actor,
    'Condition flagged',
    `${asset.assetId}${note ? ` · ${note}` : ''}`,
    { asset: asset._id }
  );
  return decorate(await loadAsset(asset._id), cycle);
};

/** Department-wise summary rows, plus a Total row. */
const summarize = (rows) => {
  const by = new Map();
  rows.forEach((r) => {
    const d = r.holder?.department || 'No department';
    if (!by.has(d)) by.set(d, []);
    by.get(d).push(r);
  });
  const mk = (department, list) => {
    const n = (s) => list.filter((r) => r.verification.status === s).length;
    const verified = n('Verified');
    return {
      department,
      allocated: list.length,
      verified,
      notVerified: n('Not verified'),
      mismatch: n('Mismatch'),
      flagged: n('Flagged'),
      pct: list.length ? Math.round((verified / list.length) * 100) : 0,
    };
  };
  return [
    ...[...by.keys()].sort().map((d) => mk(d, by.get(d))),
    mk('Total', rows),
  ];
};

const verificationRows = async (cycle) => {
  const rows = await AssetInventory.find({
    isDeleted: { $ne: true },
    assignedTo: { $ne: null },
  }).populate(HOLDER_POPULATE);
  return rows
    .filter(
      (a) => a.assignedTo && R.normalizeStatus(a.status) === R.STATUS.ALLOCATED
    )
    .map((a) => decorate(a, cycle))
    .filter((r) => r.verification.status !== 'Not due');
};

const getVerification = async (rawActor) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const cycle = await R.getCycle();
  const rows = await verificationRows(cycle);
  return { cycle, rows, departments: summarize(rows) };
};

/** Photos at issue vs this month's photos, for Compare photos. */
const comparePhotos = async (rawActor, id) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const asset = await loadAsset(id);
  const cycle = await R.getCycle();
  const plain = asset.toObject();
  const v =
    plain.verification && plain.verification.cycle === cycle.key
      ? plain.verification
      : null;
  return {
    asset: decorate(asset, cycle),
    issuePhotos: withUrls(plain.issuePhotos),
    verification: v
      ? {
          status: v.status,
          serialEntered: v.serialEntered,
          at: v.at,
          comment: v.comment,
          flagNote: v.flagNote,
          photos: withUrls(v.photos),
        }
      : null,
  };
};

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvLines = (rows) =>
  rows.map((r) => r.map(csvCell).join(',')).join('\r\n');

/** The department-wise report: header, department summary, asset details. */
const verificationCsv = (cycle, rows, departments) => {
  const head = csvLines([
    ['Asset verification report', cycle.label],
    ['Window', `First 5 working days · due ${mail.fmtDateTime(cycle.dueAt)}`],
    ['Downloaded', mail.fmtDateTime(new Date())],
  ]);
  const sum = csvLines([
    [
      'Department',
      'Allocated',
      'Verified',
      'Not verified',
      'Mismatch',
      'Flagged',
      '% verified',
    ],
    ...departments.map((d) => [
      d.department,
      d.allocated,
      d.verified,
      d.notVerified,
      d.mismatch,
      d.flagged,
      `${d.pct}%`,
    ]),
  ]);
  const sorted = [...rows].sort((a, b) =>
    `${a.holder?.department}${a.holder?.name}`.localeCompare(
      `${b.holder?.department}${b.holder?.name}`
    )
  );
  const det = csvLines([
    [
      'Department',
      'Team Lead',
      'Employee',
      'Employee ID',
      'Asset ID',
      'Asset',
      'Type',
      'Serial number',
      'Status',
      'Serial entered',
      'Verified on',
      'Comment',
    ],
    ...sorted.map((r) => [
      r.holder?.department || '',
      r.holder?.teamLead || '',
      r.holder?.name || '',
      r.holder?.employeeId || '',
      r.assetId,
      r.name,
      r.type,
      r.serial,
      r.verification.status === 'Not verified'
        ? 'Didn’t verify'
        : r.verification.status,
      r.verification.serialEntered,
      r.verification.at ? mail.fmtDateTime(r.verification.at) : '',
      r.verification.comment,
    ]),
  ]);
  return `${head}\r\n\r\nDEPARTMENT SUMMARY\r\n${sum}\r\n\r\nASSET DETAILS\r\n${det}`;
};

const verificationReport = async (rawActor) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const cycle = await R.getCycle();
  const rows = await verificationRows(cycle);
  await logAction(actor, 'Verification report downloaded', cycle.key);
  return {
    filename: `asset-verification-${cycle.key}.csv`,
    csv: verificationCsv(cycle, rows, summarize(rows)),
  };
};

/** People holding assets they still have to verify this cycle. */
const pendingVerifiers = async (cycle) => {
  const rows = await AssetInventory.find({
    isDeleted: { $ne: true },
    assignedTo: { $ne: null },
  })
    .populate(
      'assignedTo',
      'firstName lastName email team isLoginDisabled status'
    )
    .lean();
  const by = new Map();
  rows.forEach((a) => {
    if (!a.assignedTo || a.assignedTo.isLoginDisabled) return;
    if (R.verificationStatus(a, cycle) !== 'Not verified') return;
    const k = String(a.assignedTo._id);
    if (!by.has(k)) by.set(k, { employee: a.assignedTo, assets: [] });
    by.get(k).assets.push({
      assetId: a.assetId,
      assetName: a.assetName,
      assetType: R.normalizeType(a.assetType, a.laptopType),
    });
  });
  return [...by.values()];
};

const remindVerification = async (rawActor) => {
  const actor = await loadActor(rawActor);
  if (!R.canManage(actor)) throw forbidden();
  const cycle = await R.getCycle();
  const people = await pendingVerifiers(cycle);
  people.forEach((p) =>
    mail.verificationReminder(p.employee, p.assets, cycle, actor)
  );
  await logAction(
    actor,
    'Verification reminder sent',
    `${people.length} people · ${cycle.key}`
  );
  return { sent: people.length };
};

// ---------------------------------------------------------------- access block

const BLOCK_FEATURES = ['Meetings', 'Tickets', 'Expenses'];

/**
 * Asset reasons to block Meetings, Tickets and Expenses (PRD sections 7, 8):
 * the monthly check is past its window and the person hasn't verified every
 * asset; or Shivam has an approval past its 2 days.
 */
const getBlockItems = async (user) => {
  if (!user) return [];
  const items = [];
  try {
    const cycle = await R.getCycle();
    if (cycle.overdue) {
      const mine = await AssetInventory.find({
        assignedTo: user.id || user._id,
        isDeleted: { $ne: true },
      })
        .select('assetId assetName status assignedTo allocatedAt verification')
        .lean();
      const due = mine.filter(
        (a) => R.verificationStatus(a, cycle) === 'Not verified'
      );
      if (due.length) {
        items.push({
          id: `asset-verify-${cycle.key}`,
          module: 'asset',
          what: `Asset check · ${due.length} asset${due.length === 1 ? '' : 's'} to verify`,
          href: '/assets?tab=mine',
          employee: {
            name: due.map((a) => a.assetName).join(', '),
            employeeId: '',
          },
          dueAt: cycle.dueAt,
        });
      }
    }
    if (R.isShivam(user)) {
      const late = await AssetApproval.find({
        status: 'Pending',
        dueAt: { $lt: new Date() },
      })
        .populate('asset', 'assetId assetName')
        .lean();
      late.forEach((x) =>
        items.push({
          id: String(x._id),
          module: 'asset',
          what: `Asset ${x.kind === 'edit' ? 'update' : 'deletion'} approval`,
          href: '/assets?tab=appr',
          employee: {
            name: x.asset?.assetName || 'Asset',
            employeeId: x.asset?.assetId || '',
          },
          dueAt: x.dueAt,
        })
      );
    }
  } catch (err) {
    logger.error(`Asset block check failed: ${err.message}`);
  }
  return items;
};

// ---------------------------------------------------------------- Home: needs your attention

const getAttention = async (rawActor) => {
  const actor = await loadActor(rawActor);
  const cycle = await R.getCycle();
  const items = [];
  const mine = await AssetInventory.find({
    assignedTo: actor.id,
    isDeleted: { $ne: true },
  })
    .select('status assignedTo allocatedAt verification')
    .lean();
  const toVerify = mine.filter(
    (a) => R.verificationStatus(a, cycle) === 'Not verified'
  ).length;
  if (toVerify) {
    items.push({
      key: 'verify',
      title: `Verify ${toVerify} asset${toVerify === 1 ? '' : 's'} for ${cycle.month}`,
      sub: cycle.overdue
        ? 'Overdue: Meetings, Tickets and Expenses are blocked'
        : `Due ${mail.fmtDate(cycle.dueAt)}`,
      tone: cycle.overdue ? 'red' : 'amber',
      href: '/assets?tab=mine',
    });
  }
  const toAck = await AssetTicket.countDocuments({
    employee: actor.id,
    status: R.REQUEST_STATUS.PENDING_ACK,
  });
  if (toAck) {
    items.push({
      key: 'ack',
      title: `Acknowledge ${toAck} assigned asset${toAck === 1 ? '' : 's'}`,
      sub: 'Your request closes once you acknowledge it',
      tone: 'blue',
      href: '/assets?tab=myreq',
    });
  }
  if (R.isTeamLead(actor)) {
    const n = await AssetTicket.countDocuments({
      tl: actor.id,
      status: R.REQUEST_STATUS.PENDING_TL,
    });
    if (n)
      items.push({
        key: 'tl',
        title: `${n} asset request${n === 1 ? '' : 's'} waiting for you`,
        sub: '2 working days each',
        tone: 'amber',
        href: '/assets?tab=teamreq',
      });
  }
  if (R.canManage(actor)) {
    const n = await AssetTicket.countDocuments({
      status: R.REQUEST_STATUS.PENDING_ADMIN,
    });
    if (n)
      items.push({
        key: 'admin',
        title: `${n} asset request${n === 1 ? '' : 's'} to fulfil`,
        sub: 'Approved and waiting for IT Admin',
        tone: 'blue',
        href: '/assets?tab=allreq',
      });
    const m = await AssetInventory.countDocuments({
      'verification.cycle': cycle.key,
      'verification.status': 'Mismatch',
    });
    if (m)
      items.push({
        key: 'mismatch',
        title: `${m} serial mismatch${m === 1 ? '' : 'es'} this month`,
        sub: 'Check with the employee',
        tone: 'red',
        href: '/assets?tab=ver',
      });
  }
  if (R.canDecideApprovals(actor)) {
    const n = await AssetApproval.countDocuments({ status: 'Pending' });
    if (n)
      items.push({
        key: 'appr',
        title: `${n} asset approval${n === 1 ? '' : 's'} waiting for you`,
        sub: '2 days to decide',
        tone: 'amber',
        href: '/assets?tab=appr',
      });
  }
  return { items };
};

// ---------------------------------------------------------------- daily job

/**
 * Daily (e.g. 10:00): V1 on working day 1, V2 on day 5, V3 summary once the
 * window has closed; Shivam's reminders on day 1 and day 2 and the block log
 * from day 3. Each send is logged, so running twice sends nothing twice.
 */
const runDaily = async (now = new Date()) => {
  const cycle = await R.getCycle(now);
  const done = (action) => AssetLog.exists({ action, detail: cycle.key });
  const mark = (action) =>
    AssetLog.create({ action, detail: cycle.key, byName: 'System' });
  const summary = {
    cycle: cycle.key,
    day: cycle.day,
    v1: 0,
    v2: 0,
    v3: false,
    reminders: 0,
    blocked: 0,
  };

  if (cycle.day >= 1 && cycle.day <= 5 && !(await done('Cycle V1'))) {
    const people = await pendingVerifiers(cycle);
    for (const p of people)
      await mail.verificationOpen(p.employee, p.assets, cycle);
    await mark('Cycle V1');
    summary.v1 = people.length;
  }
  if (cycle.day === 5 && !(await done('Cycle V2'))) {
    const people = await pendingVerifiers(cycle);
    for (const p of people)
      await mail.verificationReminder(p.employee, p.assets, cycle);
    await mark('Cycle V2');
    summary.v2 = people.length;
  }
  if (cycle.overdue && !(await done('Cycle V3'))) {
    const rows = await verificationRows(cycle);
    const departments = summarize(rows);
    await mail.verificationSummary(
      cycle,
      departments,
      verificationCsv(cycle, rows, departments)
    );
    await mark('Cycle V3');
    summary.v3 = true;
  }

  const pending = await AssetApproval.find({ status: 'Pending' }).populate(
    'asset',
    'assetId assetName'
  );
  const dayMs = 24 * 3600 * 1000;
  for (const x of pending) {
    if (!x.asset) continue;
    const age = now - new Date(x.createdAt);
    if (now > x.dueAt) {
      if (!x.reminders?.blockedAt) {
        x.reminders = { ...(x.reminders || {}), blockedAt: now };
        await x.save();
        await AssetLog.create({
          action: 'Approver access block',
          detail: `${x.asset.assetId} · Shivam’s Meetings, Tickets and Expenses blocked`,
          approval: x._id,
          asset: x.asset._id,
          byName: 'System',
        });
        summary.blocked += 1;
      }
    } else if (age >= 1.5 * dayMs && !x.reminders?.day2) {
      await mail.approvalReminder(x, x.asset, 2);
      x.reminders = {
        ...(x.reminders || {}),
        day2: now,
        day1: x.reminders?.day1 || now,
      };
      await x.save();
      summary.reminders += 1;
    } else if (age >= 0.5 * dayMs && !x.reminders?.day1) {
      await mail.approvalReminder(x, x.asset, 1);
      x.reminders = { ...(x.reminders || {}), day1: now };
      await x.save();
      summary.reminders += 1;
    }
  }
  // TL (2 working days) and Founder (48 hours) reminders on requests.
  try {
    // eslint-disable-next-line global-require
    summary.requestReminders = await require('./assetTicketService').remindOverdue(now);
  } catch (err) {
    summary.requestReminders = `failed: ${err?.message || err}`;
  }
  return summary;
};

module.exports = {
  BLOCK_FEATURES,
  fullName,
  actorLabel,
  logAction,
  loadActor,
  takePhotos,
  fileUrl,
  decorate,
  getMeta,
  getBrands,
  addBrand,
  listAssets,
  getAsset,
  uploadInvoice,
  createAsset,
  assignAsset,
  returnAsset,
  recordClearanceReturn,
  requestEdit,
  requestRemoval,
  listApprovals,
  decideApproval,
  verifyAsset,
  flagAsset,
  getVerification,
  comparePhotos,
  verificationReport,
  remindVerification,
  getBlockItems,
  getAttention,
  runDaily,
  HOLDER_POPULATE,
  canViewInventory,
  teamMemberIds,
  reporteeIds,
};
