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
  },
  { timestamps: true }
);

module.exports = mongoose.model('Designation', designationSchema);
