/** Dropdown Center: a new value requested by HR or Admin IT, decided by Super Admin or the Founder. */
const mongoose = require('mongoose');

const { Schema } = mongoose;

const dropdownRequestSchema = new Schema(
  {
    list: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 120 },
    reason: { type: String, trim: true, maxlength: 500 },
    status: {
      type: String,
      enum: ['Pending', 'Approved', 'Rejected'],
      default: 'Pending',
    },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    requestedByName: { type: String, trim: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedByName: { type: String, trim: true },
    decidedAt: Date,
    note: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true }
);

dropdownRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('DropdownRequest', dropdownRequestSchema);
