const mongoose = require('mongoose');

/**
 * Designations HR can pick in Create/Edit User. The chosen name is stored on
 * the user as `jobTitle`. `createdBy` and `createdAt` record who added each
 * designation and when.
 */
const designationSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    // Lower-cased name, so the same designation isn't added twice in any case.
    nameKey: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    /** Dropdown Center: inactive designations are hidden from forms. */
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Designation', designationSchema);
