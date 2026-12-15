/**
 * Dropdown Center (PRD · Assets, Dropdown Center): every HRMS dropdown in one
 * place. Super Admin and the Founder add, rename, reorder and turn values on
 * or off; HR and Admin IT see the lists and request new values.
 *
 * Rules:
 *   - Nothing is deleted. Inactive = hidden from forms; records keep the value.
 *   - Keys never change. Rename changes the label only, so no record is rewritten.
 *   - System values (code depends on them) can't be renamed or turned off.
 *   - At least one value in a list stays active; labels are unique per list.
 *
 * Lists without a collection of their own read today's constants and keep a
 * DropdownOption row only for values someone added or changed, so nothing has
 * to be seeded. Departments, designations, leave types and brands stay in
 * their own collections.
 */
const { default: httpStatus } = require('http-status');
const mongoose = require('mongoose');
const ApiError = require('../utility/ApiError');
const R = require('../utility/assetRules');
const C = require('../utility/constants');
const DropdownOption = require('../models/dropdownOptionModel');
const DropdownRequest = require('../models/dropdownRequestModel');
const DropdownLog = require('../models/dropdownLogModel');
const Department = require('../models/departmentModel');
const Designation = require('../models/designationModel');
const LeaveType = require('../models/leaveTypeModel');
const AssetBrand = require('../models/assetBrandModel');
const AssetInventory = require('../models/assetInventoryModel');
const AssetTicket = require('../models/assetTicketModel');
const User = require('../models/userModel');
const Expense = require('../models/expenseModel');
const Tickets = require('../models/ticketModel');
const LeaveApplication = require('../models/leaveApplicationModel');

const bad = (msg) => new ApiError(httpStatus.BAD_REQUEST, msg);
const forbidden = (msg = 'You do not have access to the Dropdown Center.') =>
  new ApiError(httpStatus.FORBIDDEN, msg);
const notFound = (msg = 'Value not found.') =>
  new ApiError(httpStatus.NOT_FOUND, msg);

const fullName = (u) => `${u?.firstName || ''} ${u?.lastName || ''}`.trim();
const cap = (s) => String(s || '').replace(/\b\w/g, (c) => c.toUpperCase());
const enumOf = (model, path) => model.schema.path(path)?.enumValues || [];
const norm = (s) =>
  String(s || '')
    .trim()
    .replace(/\s+/g, ' ');
const ci = (s) => norm(s).toLowerCase();
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------- who

const canManage = (u) => R.isSuperAdmin(u) || R.isFounder(u);
const canView = (u) =>
  canManage(u) || ['hr', 'subadmin', 'IT'].includes(u?.role);

const actorOf = async (raw) => {
  const id = String(raw?._id || raw?.id || '');
  const u = await User.findById(id)
    .select('firstName lastName email role team')
    .lean();
  if (!u) throw forbidden();
  return { ...u, id: String(u._id) };
};

// ---------------------------------------------------------------- lists

const EMPLOYMENT_LABEL = {
  contract: 'Contract',
  freelancer: 'Freelancer',
  intern: 'Intern',
  full_time: 'Full time',
  full_time_head: 'Full time (Head)',
};

/** Usage of an option list stored as plain text on one field of one model. */
const fieldUsage = (model, field, extra = {}, title, toStored = (k) => k) => ({
  filter: (key) => ({ ...extra, [field]: toStored(key) }),
  set: (key) => ({ [field]: toStored(key) }),
  model,
  title,
});

const assetTitle = (a) =>
  `${a.assetId || ''} · ${a.assetName || ''}`.replace(/^ · | · $/g, '');
const ticketTitle = (t) => `REQ-${String(t.reqNo).padStart(3, '0')} · ${t.kind}`;
const userTitle = (u) =>
  `${fullName(u)}${u.employeeId ? ` · ${u.employeeId}` : ''}`;

const reasonList = (kind) => ({
  id: `requestReasons.${kind}`,
  name: `Request reasons · ${kind}`,
  group: 'Assets',
  source: 'option',
  defaults: () => R.REQUEST_REASONS[kind] || [],
  canAdd: true,
  usage: fieldUsage(AssetTicket, 'reason', { kind }, ticketTitle),
});

/**
 * Every list. source: option (constants + DropdownOption), department,
 * designation, leaveType or brand. canAdd is false where the stored field is
 * checked against a fixed list in code, so a new value would not save.
 */
const LISTS = [
  {
    id: 'assetTypes',
    name: 'Asset types',
    group: 'Assets',
    source: 'option',
    defaults: () => R.ASSET_TYPES,
    system: ['Windows Laptop', 'Apple Laptop'],
    canAdd: true,
    usage: {
      model: AssetInventory,
      filter: (key) => {
        const s = R.storeType(key);
        const q = { assetType: new RegExp(`^${escRe(s.assetType)}$`, 'i') };
        if (s.laptopType) q.laptopType = s.laptopType;
        return { ...q, isDeleted: { $ne: true } };
      },
      set: (key) => {
        const s = R.storeType(key);
        return { assetType: s.assetType, laptopType: s.laptopType || null };
      },
      title: assetTitle,
    },
  },
  {
    id: 'brands',
    name: 'Brands',
    group: 'Assets',
    source: 'brand',
    canAdd: true,
    usage: {
      model: AssetInventory,
      filter: (key) => ({
        brand: new RegExp(`^${escRe(key)}$`, 'i'),
        isDeleted: { $ne: true },
      }),
      set: null,
      title: assetTitle,
    },
  },
  {
    id: 'ownership',
    name: 'Primary asset type',
    group: 'Assets',
    source: 'option',
    defaults: () => R.OWNERSHIP_TYPES,
    canAdd: true,
    usage: fieldUsage(AssetInventory, 'ownership', { isDeleted: { $ne: true } }, assetTitle),
  },
  {
    id: 'assetCategories',
    name: 'Asset category (older assets)',
    group: 'Assets',
    source: 'option',
    defaults: () => Object.values(C.ASSET_CATEGORIES || {}),
    label: (k) => cap(String(k).replace(/_/g, ' ')),
    canAdd: false,
    usage: fieldUsage(AssetInventory, 'assetCategory', { isDeleted: { $ne: true } }, assetTitle),
  },
  {
    id: 'conditions',
    name: 'Conditions',
    group: 'Assets',
    source: 'option',
    defaults: () => R.CONDITIONS,
    label: cap,
    canAdd: false,
    usage: fieldUsage(
      AssetInventory,
      'condition',
      { isDeleted: { $ne: true } },
      assetTitle,
      (k) => R.storeCondition(k)
    ),
  },
  ...['New asset', 'Replacement', 'Repair', 'Return', 'Purchase'].map(reasonList),
  {
    id: 'priorities',
    name: 'Request priorities',
    group: 'Assets',
    source: 'option',
    defaults: () => R.PRIORITIES,
    canAdd: false,
    usage: fieldUsage(AssetTicket, 'priority', {}, ticketTitle),
  },
  {
    id: 'removalReasons',
    name: 'Asset removal reasons',
    group: 'Assets',
    source: 'option',
    defaults: () => R.REMOVAL_REASONS,
    canAdd: true,
    usage: fieldUsage(AssetInventory, 'removedReason', {}, assetTitle),
  },
  {
    id: 'purchaseCategories',
    name: 'Purchase categories',
    group: 'Assets',
    source: 'option',
    defaults: () => R.PURCHASE_CATEGORIES,
    system: ['Other'],
    canAdd: true,
    usage: fieldUsage(AssetTicket, 'purchase.category', {}, ticketTitle),
  },
  {
    id: 'departments',
    name: 'Departments',
    group: 'People',
    source: 'department',
    canAdd: true,
    usage: {
      model: User,
      filter: (key) =>
        mongoose.Types.ObjectId.isValid(key) ? { department: key } : { _id: null },
      set: (key) => ({ department: key }),
      title: userTitle,
    },
  },
  {
    id: 'designations',
    name: 'Designations',
    group: 'People',
    source: 'designation',
    canAdd: true,
    usage: {
      model: User,
      filter: (key) => ({ jobTitle: new RegExp(`^${escRe(key)}$`, 'i') }),
      set: null,
      title: userTitle,
    },
  },
  {
    id: 'employmentTypes',
    name: 'Employment types',
    group: 'People',
    source: 'option',
    defaults: () => C.VALID_EMPLOYMENT_TYPES || [],
    label: (k) => EMPLOYMENT_LABEL[k] || cap(k),
    allSystem: true,
    canAdd: false,
    usage: fieldUsage(User, 'employmentType', {}, userTitle),
  },
  {
    id: 'noticePeriods',
    name: 'Notice periods',
    group: 'People',
    source: 'option',
    defaults: () => C.VALID_NOTICE_PERIODS || [],
    label: cap,
    canAdd: false,
    usage: fieldUsage(User, 'noticePeriod', {}, userTitle),
  },
  {
    id: 'workTypes',
    name: 'Work types',
    group: 'People',
    source: 'option',
    defaults: () => enumOf(User, 'workType'),
    canAdd: false,
    usage: fieldUsage(User, 'workType', {}, userTitle),
  },
  {
    id: 'expenseBands',
    name: 'Expense bands',
    group: 'Expenses',
    source: 'option',
    defaults: () => C.VALID_EXPENSE_BANDS || [],
    allSystem: true,
    canAdd: false,
    usage: fieldUsage(User, 'expenseBand', {}, userTitle),
  },
  {
    id: 'expenseTypes',
    name: 'Expense types',
    group: 'Expenses',
    source: 'option',
    defaults: () => enumOf(Expense, 'type'),
    canAdd: false,
    usage: fieldUsage(Expense, 'type', {}, (e) => `${e.name || 'Expense'} · ${e.type}`),
  },
  {
    id: 'expenseCategories',
    name: 'Expense categories',
    group: 'Expenses',
    source: 'option',
    defaults: () => enumOf(Expense, 'expenseCategory'),
    label: cap,
    allSystem: true,
    canAdd: false,
    usage: fieldUsage(Expense, 'expenseCategory', {}, (e) => `${e.name || 'Expense'} · ${e.type}`),
  },
  {
    id: 'cityTiers',
    name: 'City tiers',
    group: 'Expenses',
    source: 'option',
    defaults: () => enumOf(Expense, 'cityTier'),
    canAdd: false,
    usage: fieldUsage(Expense, 'cityTier', {}, (e) => `${e.name || 'Expense'} · ${e.type}`),
  },
  {
    id: 'ticketTypes',
    name: 'Ticket types',
    group: 'Tickets',
    source: 'option',
    defaults: () => enumOf(Tickets, 'ticketType'),
    system: ['HR & Grievance query'],
    canAdd: false,
    usage: fieldUsage(Tickets, 'ticketType', {}, (t) => `${t.ticketType} · ${t.subject || ''}`),
  },
  {
    id: 'leaveTypes',
    name: 'Leave types',
    group: 'Leave',
    source: 'leaveType',
    allSystem: true,
    canAdd: false,
    usage: {
      model: LeaveApplication,
      filter: (key) =>
        mongoose.Types.ObjectId.isValid(key) ? { leaveTypeId: key } : { _id: null },
      set: null,
      title: (l) => `Leave application · ${new Date(l.createdAt).toDateString()}`,
    },
  },
];

const listDef = (id) => {
  const def = LISTS.find((l) => l.id === id);
  if (!def) throw notFound('List not found.');
  return def;
};

/** Every value of a list: { key, label, order, isActive, isSystem }. */
const values = async (def) => {
  if (def.source === 'option') {
    const defaults = def.defaults() || [];
    const docs = await DropdownOption.find({ list: def.id }).lean();
    const byKey = new Map(docs.map((d) => [d.key, d]));
    const out = defaults.map((key, i) => {
      const d = byKey.get(key);
      return {
        key,
        label: d?.label || (def.label ? def.label(key) : key),
        order: d && Number.isFinite(d.order) ? d.order : i,
        isActive: d ? d.isActive !== false : true,
        isSystem: !!def.allSystem || (def.system || []).includes(key),
      };
    });
    docs
      .filter((d) => !defaults.includes(d.key))
      .forEach((d) =>
        out.push({
          key: d.key,
          label: d.label,
          order: Number.isFinite(d.order) ? d.order : out.length,
          isActive: d.isActive !== false,
          isSystem: !!d.isSystem,
        })
      );
    return out.sort((a, b) => a.order - b.order);
  }
  if (def.source === 'department') {
    const rows = await Department.find().select('name isDeleted').lean();
    return rows
      .map((d) => ({
        key: String(d._id),
        label: d.name,
        isActive: !d.isDeleted,
        isSystem: false,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }
  if (def.source === 'designation') {
    const [saved, titles] = await Promise.all([
      Designation.find().lean(),
      User.distinct('jobTitle', { jobTitle: { $type: 'string', $ne: '' } }),
    ]);
    const map = new Map();
    saved.forEach((d) =>
      map.set(d.nameKey, {
        key: d.nameKey,
        label: d.name,
        isActive: d.isActive !== false,
        isSystem: false,
      })
    );
    titles.forEach((t) => {
      const k = ci(t);
      if (k && !map.has(k))
        map.set(k, { key: k, label: norm(t), isActive: true, isSystem: false });
    });
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  }
  if (def.source === 'leaveType') {
    const rows = await LeaveType.find().select('name code isDeleted').lean();
    return rows
      .map((l) => ({
        key: String(l._id),
        code: l.code,
        label: l.name,
        isActive: !l.isDeleted,
        isSystem: true,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }
  if (def.source === 'brand') {
    const [saved, used] = await Promise.all([
      AssetBrand.find().lean(),
      AssetInventory.distinct('brand', { isDeleted: { $ne: true } }),
    ]);
    const map = new Map();
    saved.forEach((b) =>
      map.set(b.key, {
        key: b.key,
        label: b.name,
        isActive: b.isActive !== false,
        isSystem: false,
      })
    );
    [...R.DEFAULT_BRANDS, ...used].forEach((b) => {
      const k = ci(b);
      if (k && !map.has(k))
        map.set(k, { key: k, label: norm(b), isActive: true, isSystem: false });
    });
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  }
  return [];
};

/** Active keys of a list, in order (for forms and validation). */
const activeKeys = async (id) =>
  (await values(listDef(id))).filter((v) => v.isActive).map((v) => v.key);

/** Active values of a list with their labels. */
const activeValues = async (id) =>
  (await values(listDef(id))).filter((v) => v.isActive);

const log = (actor, list, key, action, text) =>
  DropdownLog.create({
    list,
    key,
    action,
    text,
    by: actor.id,
    byName: fullName(actor),
  }).catch(() => {});

// ---------------------------------------------------------------- read

const overview = async (rawActor) => {
  const actor = await actorOf(rawActor);
  if (!canView(actor)) throw forbidden();
  const lists = await Promise.all(
    LISTS.map(async (def) => {
      const vals = await values(def);
      return {
        id: def.id,
        name: def.name,
        group: def.group,
        canAdd: !!def.canAdd,
        canReorder: def.source === 'option',
        total: vals.length,
        active: vals.filter((v) => v.isActive).length,
      };
    })
  );
  const pending = canManage(actor)
    ? await DropdownRequest.countDocuments({ status: 'Pending' })
    : await DropdownRequest.countDocuments({
        status: 'Pending',
        requestedBy: actor.id,
      });
  return {
    lists,
    pendingRequests: pending,
    can: { manage: canManage(actor), request: !canManage(actor) },
  };
};

const getList = async (rawActor, id) => {
  const actor = await actorOf(rawActor);
  if (!canView(actor)) throw forbidden();
  const def = listDef(id);
  const vals = await values(def);
  const counts = await Promise.all(
    vals.map((v) =>
      def.usage
        ? def.usage.model.countDocuments(def.usage.filter(v.key)).catch(() => 0)
        : 0
    )
  );
  const history = await DropdownLog.find({ list: id })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  return {
    id: def.id,
    name: def.name,
    group: def.group,
    canAdd: !!def.canAdd,
    canReorder: def.source === 'option',
    canMove: !!def.usage?.set,
    values: vals.map((v, i) => ({ ...v, used: counts[i] })),
    history: history.map((h) => ({
      at: h.createdAt,
      action: h.action,
      text: h.text,
      byName: h.byName,
    })),
    can: { manage: canManage(actor), request: !canManage(actor) },
  };
};

const usage = async (rawActor, id, key) => {
  const actor = await actorOf(rawActor);
  if (!canView(actor)) throw forbidden();
  const def = listDef(id);
  if (!def.usage) return { total: 0, records: [] };
  const [total, rows] = await Promise.all([
    def.usage.model.countDocuments(def.usage.filter(key)),
    def.usage.model.find(def.usage.filter(key)).sort({ createdAt: -1 }).limit(200).lean(),
  ]);
  return {
    total,
    records: rows.map((r) => ({ id: String(r._id), title: def.usage.title(r) })),
  };
};

// ---------------------------------------------------------------- write

const mustManage = async (rawActor) => {
  const actor = await actorOf(rawActor);
  if (!canManage(actor))
    throw forbidden('Only Super Admin and the Founder can change dropdown values.');
  return actor;
};

const checkLabel = async (def, label, exceptKey) => {
  const clean = norm(label);
  if (!clean) throw bad('Type a value.');
  if (clean.length > 120) throw bad('Keep it under 120 characters.');
  const vals = await values(def);
  if (vals.some((v) => v.key !== exceptKey && ci(v.label) === ci(clean)))
    throw bad(`“${clean}” is already in this list.`);
  return clean;
};

const add = async (rawActor, id, body = {}, preActor) => {
  const actor = preActor || (await mustManage(rawActor));
  const def = listDef(id);
  if (!def.canAdd)
    throw bad('New values can’t be added to this list: records are checked against it in code.');
  const label = await checkLabel(def, body.label);
  let key = label;
  if (def.source === 'option') {
    const vals = await values(def);
    if (vals.some((v) => ci(v.key) === ci(label)))
      throw bad(`“${label}” is already in this list.`);
    await DropdownOption.create({
      list: id,
      key: label,
      label,
      order: vals.length ? Math.max(...vals.map((v) => v.order)) + 1 : 0,
      isActive: true,
      createdBy: actor.id,
      updatedBy: actor.id,
    });
  } else if (def.source === 'department') {
    const d = await Department.create({
      name: label,
      description: String(body.description || '').trim(),
      createdBy: actor.id,
      edittedBy: actor.id,
    });
    key = String(d._id);
  } else if (def.source === 'designation') {
    key = ci(label);
    await Designation.updateOne(
      { nameKey: key },
      { $setOnInsert: { name: label, nameKey: key, createdBy: actor.id, isActive: true } },
      { upsert: true }
    );
  } else if (def.source === 'brand') {
    key = ci(label);
    await AssetBrand.updateOne(
      { key },
      { $setOnInsert: { name: label, key, createdBy: actor.id, isActive: true } },
      { upsert: true }
    );
  } else throw bad('New values can’t be added to this list.');
  await log(actor, id, key, 'Added', `Added “${label}”`);
  return getList(rawActor || actor, id);
};

/** Rename (label only), reorder or turn on/off one value. */
const update = async (rawActor, id, key, body = {}) => {
  const actor = await mustManage(rawActor);
  const def = listDef(id);
  const vals = await values(def);
  const v = vals.find((x) => x.key === key);
  if (!v) throw notFound();
  const changes = [];
  let label;
  let isActive;
  let order;
  if (body.label !== undefined && norm(body.label) !== v.label) {
    if (v.isSystem) throw bad('This is a system value: code depends on it, so it can’t be renamed.');
    label = await checkLabel(def, body.label, key);
    changes.push(`Renamed “${v.label}” to “${label}”`);
  }
  if (body.isActive !== undefined && !!body.isActive !== v.isActive) {
    isActive = !!body.isActive;
    if (!isActive) {
      if (v.isSystem) throw bad('This is a system value: code depends on it, so it can’t be turned off.');
      if (vals.filter((x) => x.isActive).length <= 1)
        throw bad('At least one value in a list must stay active.');
    }
    changes.push(`${isActive ? 'Turned on' : 'Turned off'} “${label || v.label}”`);
  }
  if (body.order !== undefined && def.source === 'option') {
    order = Number(body.order);
    if (!Number.isFinite(order)) throw bad('Invalid order.');
  }
  if (!changes.length && order === undefined) return getList(rawActor, id);

  if (def.source === 'option') {
    const set = { updatedBy: actor.id };
    if (label !== undefined) set.label = label;
    if (isActive !== undefined) set.isActive = isActive;
    if (order !== undefined) set.order = order;
    await DropdownOption.updateOne(
      { list: id, key },
      {
        $set: set,
        $setOnInsert: {
          ...(label === undefined ? { label: v.label } : {}),
          ...(isActive === undefined ? { isActive: v.isActive } : {}),
          ...(order === undefined ? { order: v.order } : {}),
          isSystem: v.isSystem,
          createdBy: actor.id,
        },
      },
      { upsert: true }
    );
  } else if (def.source === 'department') {
    const set = { edittedBy: actor.id };
    if (label !== undefined) set.name = label;
    if (isActive !== undefined) set.isDeleted = !isActive;
    await Department.updateOne({ _id: key }, { $set: set });
  } else if (def.source === 'designation') {
    const set = {};
    if (label !== undefined) set.name = label;
    if (isActive !== undefined) set.isActive = isActive;
    await Designation.updateOne(
      { nameKey: key },
      {
        $set: set,
        $setOnInsert: {
          nameKey: key,
          createdBy: actor.id,
          ...(label === undefined ? { name: v.label } : {}),
        },
      },
      { upsert: true }
    );
  } else if (def.source === 'brand') {
    const set = {};
    if (label !== undefined) set.name = label;
    if (isActive !== undefined) set.isActive = isActive;
    await AssetBrand.updateOne(
      { key },
      {
        $set: set,
        $setOnInsert: {
          key,
          createdBy: actor.id,
          ...(label === undefined ? { name: v.label } : {}),
        },
      },
      { upsert: true }
    );
  } else throw bad('This list can’t be changed here.');

  if (order !== undefined && !changes.length) changes.push(`Moved “${v.label}” in the list order`);
  await log(actor, id, key, 'Changed', changes.join(' · '));
  return getList(rawActor, id);
};

/** Saves a new order for an option list: keys in the order to show. */
const reorder = async (rawActor, id, body = {}) => {
  const actor = await mustManage(rawActor);
  const def = listDef(id);
  if (def.source !== 'option') throw bad('This list is shown A to Z.');
  const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
  const vals = await values(def);
  if (keys.length !== vals.length || !vals.every((v) => keys.includes(v.key)))
    throw bad('Send every value of the list once.');
  await Promise.all(
    keys.map((key, i) => {
      const v = vals.find((x) => x.key === key);
      return DropdownOption.updateOne(
        { list: id, key },
        {
          $set: { order: i, updatedBy: actor.id },
          $setOnInsert: {
            label: v.label,
            isActive: v.isActive,
            isSystem: v.isSystem,
            createdBy: actor.id,
          },
        },
        { upsert: true }
      );
    })
  );
  await log(actor, id, null, 'Reordered', 'Changed the order of the list');
  return getList(rawActor, id);
};

/** Moves records from one value to another (updates only that field). */
const move = async (rawActor, id, key, body = {}) => {
  const actor = await mustManage(rawActor);
  const def = listDef(id);
  if (!def.usage?.set) throw bad('Records can’t be moved for this list.');
  const vals = await values(def);
  const from = vals.find((v) => v.key === key);
  const to = vals.find((v) => v.key === String(body.to || ''));
  if (!from || !to) throw bad('Pick the value to move the records to.');
  if (from.key === to.key) throw bad('Pick a different value.');
  if (!to.isActive) throw bad('Move records to an active value.');
  const ids = (Array.isArray(body.ids) ? body.ids : [])
    .map(String)
    .filter((x) => mongoose.Types.ObjectId.isValid(x));
  if (!ids.length) throw bad('Select the records to move.');
  const res = await def.usage.model.updateMany(
    { ...def.usage.filter(from.key), _id: { $in: ids } },
    { $set: def.usage.set(to.key) }
  );
  await log(
    actor,
    id,
    from.key,
    'Moved records',
    `Moved ${res.modifiedCount || 0} record(s) from “${from.label}” to “${to.label}”`
  );
  return { moved: res.modifiedCount || 0, list: await getList(rawActor, id) };
};

// ---------------------------------------------------------------- requests

const listRequests = async (rawActor) => {
  const actor = await actorOf(rawActor);
  if (!canView(actor)) throw forbidden();
  const q = canManage(actor) ? {} : { requestedBy: actor.id };
  const rows = await DropdownRequest.find(q).sort({ createdAt: -1 }).limit(300).lean();
  return {
    rows: rows.map((r) => ({
      id: String(r._id),
      list: r.list,
      listName: LISTS.find((l) => l.id === r.list)?.name || r.list,
      label: r.label,
      reason: r.reason,
      status: r.status,
      requestedByName: r.requestedByName,
      createdAt: r.createdAt,
      decidedByName: r.decidedByName,
      decidedAt: r.decidedAt,
      note: r.note,
    })),
  };
};

const raiseRequest = async (rawActor, body = {}) => {
  const actor = await actorOf(rawActor);
  if (!canView(actor)) throw forbidden();
  const def = listDef(String(body.list || ''));
  if (!def.canAdd) throw bad('New values can’t be added to this list.');
  const label = await checkLabel(def, body.label);
  const reason = String(body.reason || '').trim();
  if (reason.length < 5) throw bad('Add a reason (at least 5 characters).');
  const dup = await DropdownRequest.exists({
    list: def.id,
    status: 'Pending',
    label: new RegExp(`^${escRe(label)}$`, 'i'),
  });
  if (dup) throw bad('This value is already requested and waiting for a decision.');
  await DropdownRequest.create({
    list: def.id,
    label,
    reason: reason.slice(0, 500),
    requestedBy: actor.id,
    requestedByName: fullName(actor),
  });
  await log(actor, def.id, null, 'Requested', `Requested “${label}”: ${reason.slice(0, 200)}`);
  return listRequests(rawActor);
};

const decideRequest = async (rawActor, reqId, body = {}) => {
  const actor = await mustManage(rawActor);
  if (!mongoose.Types.ObjectId.isValid(reqId)) throw notFound('Request not found.');
  const r = await DropdownRequest.findById(reqId);
  if (!r) throw notFound('Request not found.');
  if (r.status !== 'Pending') throw bad('This request is already decided.');
  const approve = String(body.decision || '').toLowerCase() === 'approve';
  if (approve) await add(rawActor, r.list, { label: r.label }, actor);
  r.status = approve ? 'Approved' : 'Rejected';
  r.decidedBy = actor.id;
  r.decidedByName = fullName(actor);
  r.decidedAt = new Date();
  r.note = String(body.note || '').trim().slice(0, 500);
  await r.save();
  if (!approve)
    await log(actor, r.list, null, 'Request rejected', `Rejected the request for “${r.label}”`);
  return listRequests(rawActor);
};

module.exports = {
  LISTS,
  canManage,
  canView,
  values,
  activeKeys,
  activeValues,
  overview,
  getList,
  usage,
  add,
  update,
  reorder,
  move,
  listRequests,
  raiseRequest,
  decideRequest,
};
