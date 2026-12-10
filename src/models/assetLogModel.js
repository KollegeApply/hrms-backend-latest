/**
 * Assets module: the log of every action and email (PRD section 10), with
 * who did it and when. Each entry is its own document and never changes.
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;

const assetLogSchema = new Schema(
  {
    action: { type: String, trim: true, required: true },
    detail: { type: String, trim: true },
    asset: { type: Schema.Types.ObjectId, ref: 'AssetInventory' },
    ticket: { type: Schema.Types.ObjectId, ref: 'AssetTicket' },
    approval: { type: Schema.Types.ObjectId, ref: 'AssetApproval' },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String, trim: true },
    byRole: { type: String, trim: true },
    /** For emails: template, recipients and whether it went out. */
    email: {
      template: { type: String, trim: true },
      to: { type: [String], default: undefined },
      cc: { type: [String], default: undefined },
      subject: { type: String, trim: true },
      sent: Boolean,
      error: { type: String, trim: true },
    },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

assetLogSchema.index({ asset: 1, at: -1 });
assetLogSchema.index({ at: -1 });

module.exports = mongoose.model('AssetLog', assetLogSchema);
