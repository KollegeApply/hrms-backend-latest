/**
 * Dropdown Center: one value of an HRMS dropdown list that has no collection
 * of its own (asset types, reasons, priorities, …). `key` is the value stored
 * on records and never changes; `label` is what people see. Values that come
 * from today's constants need no row until someone changes them.
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;

const dropdownOptionSchema = new Schema(
  {
    list: { type: String, required: true, trim: true },
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 120 },
    order: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    isSystem: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

dropdownOptionSchema.index({ list: 1, key: 1 }, { unique: true });

module.exports = mongoose.model('DropdownOption', dropdownOptionSchema);
