const { default: httpStatus } = require('http-status');
const Designation = require('../models/designationModel');
const User = require('../models/userModel');
const ApiError = require('../utility/ApiError');
const logger = require('../config/logger');

class DesignationService {
  /**
   * All designations, A to Z: the ones HR added, plus every designation
   * already on users (`jobTitle`). The same name in any case shows once.
   * Nothing is written to the database here.
   */
  async getAllDesignations() {
    const [saved, userTitles] = await Promise.all([
      Designation.find({}).lean(),
      User.aggregate([
        { $match: { jobTitle: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$jobTitle', count: { $sum: 1 } } },
      ]),
    ]);

    const byKey = new Map();
    // Designations HR added win, so their spelling is used.
    saved.forEach((d) => byKey.set(d.nameKey, { ...d, count: Infinity }));

    // For names only on users, use the most common spelling.
    userTitles.forEach(({ _id: title, count }) => {
      const name = String(title).trim().replace(/\s+/g, ' ');
      if (!name) return;
      const key = name.toLowerCase();
      const current = byKey.get(key);
      if (!current || current.count < count) {
        byKey.set(key, { name, nameKey: key, count, fromUsers: true });
      }
    });

    // Designations turned off in the Dropdown Center are not offered.
    return [...byKey.values()]
      .filter((d) => d.isActive !== false)
      .map(({ count, ...d }) => d)
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  }

  /**
   * Add a designation. The same name in any case isn't added twice.
   * @param {{ name: string, userId: string }} data
   */
  async createDesignation({ name, userId }) {
    const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
    if (!cleanName) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Designation name is required.');
    }
    const nameKey = cleanName.toLowerCase();

    const existing = await Designation.findOne({ nameKey }).lean();
    if (existing) {
      throw new ApiError(httpStatus.CONFLICT, 'This designation already exists.');
    }

    try {
      const designation = await Designation.create({
        name: cleanName,
        nameKey,
        createdBy: userId,
      });
      logger.info(
        `Designation "${designation.name}" added by user ${userId} at ${designation.createdAt.toISOString()}`
      );
      return designation.toObject();
    } catch (err) {
      // Two HR users adding the same name at the same moment.
      if (err?.code === 11000) {
        throw new ApiError(httpStatus.CONFLICT, 'This designation already exists.');
      }
      throw err;
    }
  }
}

module.exports = new DesignationService();
