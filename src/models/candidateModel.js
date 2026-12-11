const mongoose = require('mongoose');
const { VALID_CANDIDATE_STATUS, CANDIDATE_STATUS } = require('../utility/constants');
const { Schema } = mongoose;

const CandidateSchema = new Schema({
  pointOfContact: { type: Schema.Types.ObjectId, ref: 'User' },
  firstName: { type: String, required: true },
  lastName: { type: String, required: true },
  personalEmail: { type: String, required: true },
  phoneNumber: { type: String },
  employeeStatus: { type: String },
  designation: { type: String },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  reportingLocation: { type: String },
  status: {
    type: String,
    enum: {
      values: VALID_CANDIDATE_STATUS,
      message: 'Invalid candidate status: {VALUE}',
    },
    default: CANDIDATE_STATUS.PENDING,
  },
  requestsSent: {
    byod: { type: Boolean, default: false },
    byov: { type: Boolean, default: false },
    // When each request was last sent (it can be sent again)
    byodAt: { type: Date },
    byovAt: { type: Date }
  },
  esicRequired: { type: Boolean, default: false },
  isDeleted: { type: Boolean, default: false },
  userDetails: { type: Schema.Types.ObjectId, ref: 'UserDetails' },

  approvedAt: { type: Date },
  // HRMS user made from this CIF (status "completed", shown as "User created")
  createdUser: { type: Schema.Types.ObjectId, ref: 'User' },

  // Why the candidate backed out, and where the record was at that time.
  // fromStatus decides where Reactivate sends it back to.
  backout: {
    reason: { type: String },
    note: { type: String },
    fromStatus: { type: String },
    at: { type: Date },
    by: { type: Schema.Types.ObjectId, ref: 'User' }
  },

  // HR's review of the submitted form.
  review: {
    // true from "Send back for changes" until the candidate submits again
    changesRequested: { type: Boolean, default: false },
    note: { type: String, default: '' },
    total: { type: Number, default: 0 },
    validCount: { type: Number, default: 0 },
    flagCount: { type: Number, default: 0 },
    // One entry per field / document HR has checked
    items: [{
      _id: false,
      path: { type: String },
      state: { type: String, enum: ['valid', 'change'] },
      comment: { type: String, default: '' }
    }],
    // Items sent back to the candidate, with the value they had then
    flagged: [{
      _id: false,
      path: { type: String },
      label: { type: String },
      comment: { type: String },
      before: { type: Schema.Types.Mixed }
    }],
    // What the candidate changed in the last resubmission
    changed: [{
      _id: false,
      path: { type: String },
      before: { type: Schema.Types.Mixed }
    }],
    hrEdited: { type: [String], default: [] },
    // Flat copy (JSON) of the form at send-back, to see what changed after
    snapshot: { type: String },
    sentBackAt: { type: Date }
  },

  // Everything that happened to this candidate, oldest first
  history: [{
    _id: false,
    action: { type: String },
    text: { type: String },
    byName: { type: String },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    at: { type: Date, default: Date.now }
  }]
}, { timestamps: true });

module.exports = mongoose.model('Candidates', CandidateSchema);
