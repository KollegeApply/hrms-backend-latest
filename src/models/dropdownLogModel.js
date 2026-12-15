/** Dropdown Center: change history (who changed which value, when). */
const mongoose = require('mongoose');

const { Schema } = mongoose;

const dropdownLogSchema = new Schema(
  {
    list: { type: String, required: true, trim: true },
    key: { type: String, trim: true },
    action: { type: String, required: true, trim: true },
    text: { type: String, trim: true },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String, trim: true },
  },
  { timestamps: true }
);

dropdownLogSchema.index({ list: 1, createdAt: -1 });

module.exports = mongoose.model('DropdownLog', dropdownLogSchema);
