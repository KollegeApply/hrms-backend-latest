/**
 * Assets module: an employee request (PRD section 7): New asset, Replacement,
 * Repair or Return. Route: Pending TL → Pending Admin → Fulfilled, with
 * At service centre for repairs. 2 working days at the TL and IT Admin steps.
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;

const activitySchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    text: { type: String, trim: true },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String, trim: true },
  },
  { _id: false }
);

const purchaseSchema = new Schema(
  {
    itemName: { type: String, trim: true, maxlength: 120 },
    category: { type: String, trim: true },
    qty: { type: Number, min: 1, max: 50, default: 1 },
    costPerUnit: { type: Number, min: 0 },
    links: {
      type: [{ type: String, trim: true }],
      validate: [(v) => !v || v.length <= 3, 'Up to 3 links.'],
    },
    why: { type: String, trim: true, maxlength: 500 },
    forWho: { type: String, trim: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedByName: { type: String, trim: true },
    decidedAt: Date,
    founderComment: { type: String, trim: true, maxlength: 1000 },
    orderedAt: Date,
    expectedBy: Date,
  },
  { _id: false }
);

const assetTicketSchema = new Schema(
  {
    reqNo: { type: Number, required: true, unique: true },
    kind: {
      type: String,
      enum: ['New asset', 'Replacement', 'Repair', 'Return', 'Purchase'],
      required: true,
    },
    employee: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** The asset it is about (not for New asset). */
    asset: { type: Schema.Types.ObjectId, ref: 'AssetInventory' },
    assetType: { type: String, trim: true, required: true },
    reason: { type: String, trim: true },
    details: { type: String, trim: true, maxlength: 400 },
    priority: {
      type: String,
      enum: ['Low', 'Normal', 'Urgent'],
      default: 'Normal',
    },
    neededBy: Date,
    photo: {
      path: { type: String, trim: true },
      name: { type: String, trim: true },
    },
    status: {
      type: String,
      enum: [
        'Pending TL',
        'Pending Admin',
        'At service centre',
        'Pending acknowledgement',
        'Fulfilled',
        'Rejected',
        'Cancelled',
        'Pending Founder',
        'Pending purchase',
        'Ordered',
      ],
      required: true,
    },
    viaTl: { type: Boolean, default: true },
    /** The TL who approves (snapshot when raised). */
    tl: { type: Schema.Types.ObjectId, ref: 'User' },
    tlName: { type: String, trim: true },
    dueAt: Date,
    rejectionReason: { type: String, trim: true, maxlength: 1000 },
    rejectedAt: { type: String, enum: ['TL', 'IT Admin', 'Founder', null], default: null },
    vendor: { type: String, trim: true },
    repairIssue: { type: String, trim: true },
    backBy: Date,
    repairNote: { type: String, trim: true },
    fulfilledAsset: { type: Schema.Types.ObjectId, ref: 'AssetInventory' },
    fulfilledAt: Date,
    /** The TL's comment when approving. */
    tlComment: { type: String, trim: true, maxlength: 1000 },
    /** IT Admin's comment when fulfilling (assign, collect or send to repair). */
    adminComment: { type: String, trim: true, maxlength: 1000 },
    /** Set when the employee acknowledges the assigned asset. */
    acknowledgedAt: Date,
    acknowledgeComment: { type: String, trim: true, maxlength: 1000 },
    activity: { type: [activitySchema], default: [] },
    /** Purchase requests only: the item the company doesn't have. */
    purchase: {
      type: purchaseSchema,
      default: undefined,
    },
    team: { type: String, trim: true },
  },
  { timestamps: true }
);

assetTicketSchema.index({ employee: 1, status: 1 });
assetTicketSchema.index({ tl: 1, status: 1 });
assetTicketSchema.index({ status: 1, dueAt: 1 });

module.exports = mongoose.model('AssetTicket', assetTicketSchema);
