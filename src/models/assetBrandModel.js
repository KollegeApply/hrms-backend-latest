/** Assets module: brands for the Add asset dropdown (+ Add brand saves here for everyone). */
const mongoose = require('mongoose');

const assetBrandSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    key: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      unique: true,
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    /** Dropdown Center: inactive brands are hidden from the Add asset form. */
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('AssetBrand', assetBrandSchema);
