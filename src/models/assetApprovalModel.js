/**
 * Assets module: an update or deletion that IT Admin sends to Shivam Chawla
 * (PRD section 7). 2 days to decide; reminders on day 1 and day 2; from day 3
 * his Meetings, Tickets and Expenses are blocked until he acts.
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;

const changeSchema = new Schema(
  {
    field: { type: String, trim: true },
    label: { type: String, trim: true },
    from: { type: String, trim: true },
    to: { type: String, trim: true },
  },
  { _id: false }
);

const assetApprovalSchema = new Schema(
  {
    kind: { type: String, enum: ['edit', 'removal'], required: true },
    asset: {
      type: Schema.Types.ObjectId,
      ref: 'AssetInventory',
      required: true,
    },
    changes: { type: [changeSchema], default: [] },
    reason: { type: String, trim: true, maxlength: 1000 },
    remarks: { type: String, trim: true, maxlength: 2000 },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    requestedByName: { type: String, trim: true },
    dueAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ['Pending', 'Approved', 'Rejected'],
      default: 'Pending',
    },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedByName: { type: String, trim: true },
    decidedAt: Date,
    decisionRemarks: { type: String, trim: true, maxlength: 2000 },
    reminders: {
      day1: Date,
      day2: Date,
      blockedAt: Date,
    },
  },
  { timestamps: true }
);

assetApprovalSchema.index({ status: 1, dueAt: 1 });
assetApprovalSchema.index({ asset: 1 });

module.exports = mongoose.model('AssetApproval', assetApprovalSchema);
