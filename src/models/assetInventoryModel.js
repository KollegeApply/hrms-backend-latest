const mongoose = require('mongoose');
const {
  VALID_LAPTOP_TYPES,
  VALID_ASSET_CATEGORIES,
  VALID_ASSET_CONDITIONS,
  VALID_ASSET_INVENTORY_STATUS,
  ASSET_INVENTORY_STATUS,
} = require('../utility/constants');

const { Schema } = mongoose;

/** Assets module (PRD · Assets) */
const photoSchema = new Schema(
  { label: { type: String, trim: true }, path: { type: String, trim: true } },
  { _id: false }
);

/** One entry per event; never overwritten (PRD section 10). */
const historySchema = new Schema(
  {
    kind: { type: String, trim: true },
    text: { type: String, trim: true },
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String, trim: true },
    employee: { type: Schema.Types.ObjectId, ref: 'User' },
    employeeName: { type: String, trim: true },
    photos: { type: [photoSchema], default: undefined },
    ref: { type: String, trim: true },
  },
  { _id: true }
);

const verificationSchema = new Schema(
  {
    cycle: { type: String, trim: true },
    status: { type: String, enum: ['Verified', 'Mismatch', 'Flagged'] },
    serialEntered: { type: String, trim: true },
    photos: { type: [photoSchema], default: undefined },
    comment: { type: String, trim: true, maxlength: 1000 },
    at: Date,
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String, trim: true },
    flagNote: { type: String, trim: true, maxlength: 1000 },
    flaggedBy: { type: String, trim: true },
    flaggedAt: Date,
  },
  { _id: false }
);

const assignmentSchema = new Schema(
  {
    employee: { type: Schema.Types.ObjectId, ref: 'User' },
    employeeName: { type: String, trim: true },
    from: Date,
    to: Date,
    type: { type: String, trim: true },
    notes: { type: String, trim: true },
    issuePhotos: { type: [photoSchema], default: undefined },
    returnPhotos: { type: [photoSchema], default: undefined },
    returnCondition: { type: String, trim: true },
    returnComment: { type: String, trim: true },
    assignedByName: { type: String, trim: true },
    collectedByName: { type: String, trim: true },
  },
  { _id: false }
);

const assetInventorySchema = new Schema(
  {
    assetId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
    },
    assetType: {
      type: String,
      required: true,
      trim: true,
    },
    laptopType: {
      type: String,
      required: function () {
        return this.assetType?.toLowerCase() === 'laptop';
      },
      validate: {
        validator: function (value) {
          if (this.assetType?.toLowerCase() === 'laptop') {
            return VALID_LAPTOP_TYPES.includes(value);
          }
          return value === '' || value === null || value === undefined;
        },
        message: 'Invalid laptop type: {VALUE}',
      },
      trim: true,
    },
    assetCategory: {
      type: String,
      enum: {
        values: VALID_ASSET_CATEGORIES,
        message: 'Invalid asset category: {VALUE}',
      },
      required: false,
      trim: true,
    },
    assetName: {
      type: String,
      required: true,
      trim: true,
    },
    brand: {
      type: String,
      required: true,
      trim: true,
    },
    model: {
      type: String,
      required: false,
      trim: true,
    },
    serialNumber: {
      type: String,
      required: true,
      trim: true,
    },
    condition: {
      type: String,
      enum: {
        values: VALID_ASSET_CONDITIONS,
        message: 'Invalid asset condition: {VALUE}',
      },
      required: true,
    },
    specifications: {
      type: String,
      required: false,
      trim: true,
    },
    purchaseDate: {
      type: Date,
      required: false,
    },
    status: {
      type: String,
      enum: {
        // Existing statuses stay as they are; the Assets module adds only these.
        // A deleted asset is kept with status `deleted` (never removed from the DB).
        values: [
          ...VALID_ASSET_INVENTORY_STATUS,
          'removal_pending',
          'removed',
          'deleted',
        ],
        message: 'Invalid asset status: {VALUE}',
      },
      default: 'available',
      required: true,
    },
    assignedTo: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
    notes: {
      type: String,
      required: false,
      trim: true,
      maxlength: 2000,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    // ---- Assets module (PRD · Assets)
    /** Primary Asset Type: Purchased, Rental or Others. */
    ownership: { type: String, trim: true },
    invoice: {
      path: { type: String, trim: true },
      name: { type: String, trim: true },
      date: Date,
    },
    warrantyEnd: Date,
    /** Under warranty when bought, and for how many months (3, 6 or 12). */
    underWarranty: { type: Boolean },
    warrantyMonths: { type: Number, enum: [0, 3, 6, 12] },
    /** Photos taken when the asset was added. */
    photos: { type: [photoSchema], default: undefined },
    /** Current holder (assignedTo) details. */
    allocatedAt: Date,
    assignmentType: { type: String, trim: true },
    assignmentNotes: { type: String, trim: true },
    issuePhotos: { type: [photoSchema], default: undefined },
    /** The matching record in the assignments collection (exit clearance uses it). */
    assignmentRef: { type: Schema.Types.ObjectId, ref: 'Assets' },
    assignments: { type: [assignmentSchema], default: [] },
    /** An update or deletion waiting for Shivam. */
    pending: {
      kind: { type: String, enum: ['edit', 'removal', null], default: null },
      approval: { type: Schema.Types.ObjectId, ref: 'AssetApproval' },
    },
    prevStatus: { type: String, trim: true },
    removedReason: { type: String, trim: true },
    removedAt: Date,
    verification: { type: verificationSchema, default: undefined },
    verifications: { type: [verificationSchema], default: [] },
    history: { type: [historySchema], default: [] },
    /** Set when the asset was bought for a purchase request. */
    purchaseRequest: { type: Schema.Types.ObjectId, ref: 'AssetTicket' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

assetInventorySchema.index({
  assetId: 'text',
  assetType: 'text',
  assetName: 'text',
  brand: 'text',
  model: 'text',
  serialNumber: 'text',
});
/**
 * Serial number must be unique only among active holdings. Once a unit is
 * returned to the vendor it frees up the serial, so a replacement/repaired
 * unit received back under the same serial can be re-added as a new entry.
 */
assetInventorySchema.index(
  { serialNumber: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isDeleted: { $ne: true },
      status: { $ne: ASSET_INVENTORY_STATUS.RETURNED_TO_VENDOR },
    },
  }
);
assetInventorySchema.index({ status: 1 });
assetInventorySchema.index({ assetType: 1 });
assetInventorySchema.index({ assignedTo: 1 });

const AssetInventory = mongoose.model('AssetInventory', assetInventorySchema);

module.exports = AssetInventory;

