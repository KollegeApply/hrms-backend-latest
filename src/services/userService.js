const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const User = require('../models/userModel');
const Helper = require('../utility/helper');
const {
  paginate,
  validateHeaders,
  validateUsersCsvFile,
  autoGenerateEmpId,
  transformDocumentPaths,
} = require('../utility/common'); // Ensure common.js is created
const ApiError = require('../utility/ApiError'); // You might need to create this utility
const { default: httpStatus } = require('http-status'); // Install http-status: npm install http-status
const logger = require('../config/logger');
const {
  OTP_EXPIRY_MINUTES,
  USER_CSV_FILE_HEADERS,
} = require('../utility/constants');
const csv = require('csvtojson');
const Department = require('../models/departmentModel');
const employeeHistory = require('../models/employeeHistory');
const leavePolicyModel = require('../models/leavePolicyModel');
const leavePolicyMappingModel = require('../models/leavePolicyMappingModel');
const employeeLeaveBalanceModel = require('../models/employeeLeaveBalanceModel');
const leaveTypeModel = require('../models/leaveTypeModel');
const { default: mongoose } = require('mongoose');
const candidateModel = require('../models/candidateModel');
const Feedback = require('../models/feedbackModel');
const CompanyPolicy = require('../models/companypolicyModel');
const UserDetails = require('../models/userDetailsModel');
const _ = require('lodash');

// Forced password-change OTP settings
const PASSWORD_OTP_EXPIRY_MINUTES = 5;
const PASSWORD_OTP_RESEND_SECONDS = 30;
const PASSWORD_OTP_MAX_ATTEMPTS = 5;
const hashOtp = (otp) =>
  crypto.createHash('sha256').update(String(otp)).digest('hex');
const attendanceService = require('./attendanceService');
const {
  getProbationEndDate,
  getNoticePeriod,
} = require('../utility/employmentUtils');
const { PROBATION_STATUS, EMPLOYEE_STATUS, EMPLOYMENT_TYPES } = require('../utility/constants');

/** Employment types whose personal and official email may be the same. */
const SHARED_EMAIL_TYPES = [EMPLOYMENT_TYPES.CONTRACT, EMPLOYMENT_TYPES.FREELANCER];

const teamViewService = require('./teamViewService');
const Resignation = require('../models/resignationModel');
const EmployeeExit = require('../models/employeeExitModel');

/** Statuses of people who have left. Their records are kept. */
const EXITED_STATUSES = ['resigned', 'terminated', 'absconded'];

/** `status` query value → Mongo condition ('exited' = any exited status). */
const toStatusCondition = (status) =>
  status === 'exited' ? { $in: EXITED_STATUSES } : status;

class UserService {
  /**
   * Calculate average rating for a user from all feedback received
   * @param {string} userId - The user's MongoDB ObjectId
   * @returns {Promise<number>} - Average rating (0-5 scale) or 0 if no ratings
   */
  async calculateAverageRating(userId) {
    try {
      const mongoose = require('mongoose');
      
      let feedbacks = await Feedback.find({
        givenTo: userId,
        isDeleted: false
      }).select('rating legacyRating');

      if (!feedbacks || feedbacks.length === 0) {
        return 0;
      }

      let totalRating = 0;
      let ratingCount = 0;

      feedbacks.forEach(feedback => {
        if (feedback.rating && typeof feedback.rating === 'object') {
          if (feedback.rating.overall !== undefined && typeof feedback.rating.overall === 'number') {
            totalRating += feedback.rating.overall;
            ratingCount++;
          } else {
            Object.entries(feedback.rating).forEach(([key, value]) => {
              if (typeof value === 'number' && value > 0 && key !== 'overall') {
                totalRating += value;
                ratingCount++;
              }
            });
          }
        }
        else if (feedback.legacyRating) {
          if (feedback.legacyRating.overall !== undefined && typeof feedback.legacyRating.overall === 'number') {
            totalRating += feedback.legacyRating.overall;
            ratingCount++;
          } else {
            Object.entries(feedback.legacyRating).forEach(([key, value]) => {
              if (typeof value === 'number' && value > 0 && key !== 'overall') {
                totalRating += value;
                ratingCount++;
              }
            });
          }
        }
      });

      const averageRating = ratingCount > 0 ? Math.round((totalRating / ratingCount) * 10) / 10 : 0;
      return averageRating;
    } catch (error) {
      logger.error('Error calculating average rating:', error);
      return 0;
    }
  }

  /**
   * Get users with pagination and filtering.
   *
   * @param {object} queryOptions - Options from the validated query parameters.
   * @param {object} currentUser - The currently logged-in user's data.
   * @param {string} currentUser.id - The ID of the current user.
   * @param {string} currentUser.role - The role of the current user (e.g., 'admin', 'teamlead').
   * @returns {Promise<object>} - Paginated user data or list of all users.
   */

  async getAllUsers(queryOptions, currentUser) {
    const {
      page,
      limit,
      search,
      department,
      role,
      workType,
      status = null,
      sortBy,
      sortOrder,
      isPaginated,
      isAttendanceLog,
      teamLeadId,
      subTeamLeadId,
      context,
      teamView = false,
      tile,
      statusView,
    } = queryOptions;

    // Fetch user with department to check if Finance teamlead (needed before query setup)
    const userWithDept = await User.findById(currentUser.id).populate('department', 'name').lean();
    
    // Check if user is Finance department teamlead
    const isFinanceTeamlead = 
      currentUser?.role === 'teamlead' && 
      userWithDept?.department?.name?.toLowerCase()?.trim() === 'finance';

    // Check if user should see all users (HR/Admin/Subadmin or Finance teamlead)
    const shouldSeeAllUsers = ['hr', 'subadmin', 'admin'].includes(currentUser?.role) || 
                              (isFinanceTeamlead && isAttendanceLog);

    const skipTeamScope =
      shouldSeeAllUsers ||
      context === 'meeting' ||
      role === 'teamlead' ||
      role === 'subteamlead';

    // Attendance log: HR and Finance teamlead only see users of their own team
    const scopeAttendanceToTeam =
      isAttendanceLog && (currentUser?.role === 'hr' || isFinanceTeamlead);

    const query = {
      // Skip team filter when HR/Admin/Subadmin, Finance teamlead (attendance), meeting picker,
      // or when fetching teamlead/subteamlead options (so TL/SubTL can be assigned across teams)
      ...(skipTeamScope && !scopeAttendanceToTeam ? {} : { team: currentUser?.team }),
      status: status === null ? { $in: ['probation', 'onroll'] } : toStatusCondition(status),
      isDeleted: false,
    };
    const andConditions = [];

    // View User page (teamView): scope is active employees plus people on
    // notice. Picking an exited status (resigned/terminated/absconded) in the
    // Status filter sends `status` instead and skips this scope.
    const useTeamViewScope = teamView && !isAttendanceLog && status === null;
    let onNoticeMap = null;
    let onNoticeIds = [];
    if (teamView && !isAttendanceLog) {
      onNoticeMap = await teamViewService.getOnNoticeMap();
      onNoticeIds = [...onNoticeMap.keys()].map((id) => new mongoose.Types.ObjectId(id));
    }
    if (useTeamViewScope) {
      delete query.status;
      andConditions.push(teamViewService.scopeCondition(onNoticeIds));
      const tileCond = teamViewService.tileCondition(tile, onNoticeIds);
      if (tileCond) andConditions.push(tileCond);
      const statusCond = teamViewService.statusViewCondition(statusView);
      if (statusCond) andConditions.push(statusCond);
    } else if (teamView && (status === 'resigned' || status === 'exited')) {
      // Exited lists: people still serving notice are under "On notice".
      andConditions.push({ _id: { $nin: onNoticeIds } });
    }

    // Department filter
    if (typeof department === 'string' && department.trim().length > 0) {
      andConditions.push({ department: department.trim() });
    }

    // Role filter
    if (role) {
      andConditions.push({ role });
    }

    // Work type filter
    if (workType) {
      andConditions.push({ workType });
    }

    // Team-based filter (skip for Finance teamlead - same as HR)
    const teamFilter = [];
    if (currentUser?.role === 'teamlead' && !isFinanceTeamlead) {
      if (context !== 'meeting') {
        teamFilter.push({ teamLeadId: currentUser.id });
      }
    } else if (currentUser?.role === 'subteamlead') {
      if (context !== 'meeting') {
        teamFilter.push({ subTeamLeadId: currentUser.id });
      }
    }

    // Search filter
    const searchFilters = [];
    if (typeof search === 'string' && search.trim().length > 0) {
      const searchTerm = search.trim();
      const regex = new RegExp(searchTerm, 'i');
      
      searchFilters.push(
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { employeeId: regex }
      );
      
      // Handle full name search (firstName + lastName combinations)
      const searchWords = searchTerm.split(/\s+/).filter(word => word.length > 0);
      if (searchWords.length >= 2) {
        // Search for "firstName lastName" combination
        searchFilters.push({
          $and: [
            { firstName: new RegExp(searchWords[0], 'i') },
            { lastName: new RegExp(searchWords[1], 'i') }
          ]
        });
        
        // Search for "lastName firstName" combination (reverse order)
        searchFilters.push({
          $and: [
            { firstName: new RegExp(searchWords[1], 'i') },
            { lastName: new RegExp(searchWords[0], 'i') }
          ]
        });
      }
    }

    if (isAttendanceLog) {
      // Attendance log special handling:
      // - For normal employees/interns/IT → ONLY their own record
      // - For TL / SubTL / HR / Admin → team members (onroll/probation) + themselves
      const employeeLikeRoles = ['employee', 'intern', 'IT'];

      if (employeeLikeRoles.includes(currentUser?.role)) {
        // Self-only view for employees
        andConditions.push({ _id: currentUser.id });

        if (searchFilters.length > 0) {
          andConditions.push({
            $or: searchFilters,
          });
        }
      } else {
        // Manager / HR style view
        const statusFilter = {
          status: { $in: ['onroll', 'probation'] },
        };

        const attendanceConditions = [];

        if (teamFilter.length > 0) {
          attendanceConditions.push({ ...statusFilter, ...teamFilter[0] });
        } else {
          attendanceConditions.push(statusFilter);
        }

        // Always include current user as well
        attendanceConditions.push({ _id: currentUser.id });

        if (searchFilters.length > 0) {
          andConditions.push({
            $or: searchFilters,
          });
        }

        andConditions.push({
          $or: attendanceConditions,
        });
      }
    } else {
      // Normal flow (non-attendance)
      if (teamFilter.length > 0) {
        andConditions.push(teamFilter[0]);
      }

      if (status) {
        andConditions.push({ status: toStatusCondition(status) });
      }

      if (teamView) {
        // Name, employee ID or department
        const searchCond = await teamViewService.searchCondition(search);
        if (searchCond) andConditions.push(searchCond);
      } else if (searchFilters.length > 0) {
        andConditions.push({
          $or: searchFilters,
        });
      }
    }

    if (!isAttendanceLog) {
      if (
        teamLeadId &&
        typeof teamLeadId === 'string' &&
        teamLeadId.trim() !== ''
      ) {
        andConditions.push({ teamLeadId: teamLeadId.trim() });
      }

      if (
        subTeamLeadId &&
        typeof subTeamLeadId === 'string' &&
        subTeamLeadId.trim() !== ''
      ) {
        andConditions.push({ subTeamLeadId: subTeamLeadId.trim() });
      }
    }

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    const sort = {};
    sort[sortBy || 'createdAt'] = sortOrder === 'desc' ? -1 : 1;

    const populateOptions = [
      { path: 'teamLeadId', select: 'id firstName lastName email' },
      { path: 'subTeamLeadId', select: '_id firstName lastName email' },
      { path: 'department', select: '_id name' },
      { path: 'zonalHeadId', select: 'id firstName lastName email' },
    ];

    if (isPaginated) {
      const paginatedResult = await paginate(
        User,
        query,
        page,
        limit,
        sort,
        null,
        populateOptions
      );
      
      // Add average rating to each user
      if (paginatedResult.data && Array.isArray(paginatedResult.data)) {
        for (let user of paginatedResult.data) {
          user.averageRating = await this.calculateAverageRating(user._id);
        }
      }
      if (context !== 'meeting') await this.attachBiometricLopCounts(paginatedResult.data);

      if (teamView && onNoticeMap) {
        teamViewService.attachTeamViewInfo(paginatedResult.data, onNoticeMap);
        // Tile counts: the viewer's full scope, ignoring the filter bar.
        const tileBase = { ...query, ...(teamFilter[0] || {}) };
        delete tileBase.$and;
        delete tileBase.status;
        paginatedResult.summary = await teamViewService.getTileCounts(
          User,
          tileBase,
          onNoticeIds
        );
        // Exited users tab: everyone who has left, in the same scope.
        const [exitedCount, resignedCount] = await Promise.all([
          User.countDocuments({ ...tileBase, status: { $in: EXITED_STATUSES }, _id: { $nin: onNoticeIds } }),
          // People still serving notice are counted under "On notice", not here.
          User.countDocuments({ ...tileBase, status: 'resigned', _id: { $nin: onNoticeIds } }),
        ]);
        paginatedResult.summary.exited = exitedCount;
        paginatedResult.summary.resigned = resignedCount;
      }

      if (teamView) await this.attachExitInfo(paginatedResult.data);

      return paginatedResult;
    } else {
      const users = await User.find(query).sort(sort).populate(populateOptions);
      
      // Add average rating to each user
      if (users && Array.isArray(users)) {
        for (let user of users) {
          user.averageRating = await this.calculateAverageRating(user._id);
        }
      }
      if (context !== 'meeting') await this.attachBiometricLopCounts(users);
      
      return { data: users };
    }
  }

  /**
   * Server-to-server lookup for the Kapp Sales CRM backend: search HRMS
   * KollegeApply employees (any department) by name/email/employeeId. This is what powers "search by name, autofill the rest" when
   * creating a Sales CRM user -- the CRM never needs its own copy of HRMS
   * employee data, it just looks it up here on demand.
   *
   * "Sales team" here means the functional Department named "Sales" (the
   * Department collection), not the top-level `team` field on User, which
   * only holds company-level codes (e.g. "KollegeApply"/"Sportsdunia").
   *
   * This HRMS instance is shared across companies (KollegeApply and
   * Sportsdunia both have a "Sales" department here), but the Sales CRM is
   * a KollegeApply-only tool -- so on top of the department filter we also
   * require employeeId to carry KollegeApply's own company prefix
   * ("KAP_...", e.g. "KAP_00123"), so a Sportsdunia "Sales" employee can
   * never leak through this endpoint. Hardcoded (not read from
   * TEAM_CODE/env) because this endpoint is specifically and only for
   * Kapp Sales CRM's own users -- it must never start showing a different
   * company's employees just because this deployment's TEAM_CODE env var
   * changes for an unrelated reason (e.g. employeeId generation elsewhere).
   *
   * @param {object} queryOptions
   * @param {string} [queryOptions.search] - matched against firstName,
   *   lastName, email, employeeId (and "First Last" / "Last First" combos).
   * @param {number} [queryOptions.page]
   * @param {number} [queryOptions.limit]
   */
  async searchUsersForSalesCrm(queryOptions) {
    const { search, page = 1, limit = 20 } = queryOptions;

    const teamCode = 'KAP';

    // Any department: the CRM also needs people outside Sales (central team, leadership).
    const query = {
      isDeleted: false,
      // Only currently active-ish employees -- same default as the normal
      // employee listing (getAllUsers) uses when no status is requested.
      status: { $in: ['probation', 'onroll'] },
      // Only this deployment's own company (e.g. "KAP_00123", not
      // "SD_00045") -- employeeId is generated as `${team}_${number}` at
      // creation time, so this prefix reliably tells companies apart even
      // though they share the same "Sales" department name.
      employeeId: { $regex: new RegExp(`^${teamCode}_`, 'i') },
    };

    if (typeof search === 'string' && search.trim().length > 0) {
      const searchTerm = search.trim();
      const regex = new RegExp(searchTerm, 'i');
      const searchFilters = [
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { employeeId: regex },
      ];

      const searchWords = searchTerm.split(/\s+/).filter((w) => w.length > 0);
      if (searchWords.length >= 2) {
        searchFilters.push(
          {
            $and: [
              { firstName: new RegExp(searchWords[0], 'i') },
              { lastName: new RegExp(searchWords[1], 'i') },
            ],
          },
          {
            $and: [
              { firstName: new RegExp(searchWords[1], 'i') },
              { lastName: new RegExp(searchWords[0], 'i') },
            ],
          }
        );
      }

      query.$or = searchFilters;
    }

    const { data, pagination } = await paginate(
      User,
      query,
      page,
      limit,
      { firstName: 1, lastName: 1 },
      'firstName lastName email employeeId phoneNumber jobTitle status department team crmTeam crmZone',
      { path: 'department', select: 'name' }
    );

    const results = data.map((user) => ({
      // Maps 1:1 onto CreateUserDto in kapp-sales-crm-backend: name, email,
      // kapp_id (required) + phone_number/team/crm_team/crm_zone (optional).
      // The rest are extra display-only context for whoever is picking a
      // person off the list. `team` is this same company-code (e.g. "KAP")
      // the employeeId prefix is built from -- Sales CRM stores it on its
      // own user row. `crm_team`/`crm_zone` are a separate, CRM-specific
      // tag (only set on the subset of employees who are CRM account
      // owners) -- not to be confused with the always-set `team` above.
      kapp_id: user.employeeId || null,
      name: [user.firstName, user.lastName].filter(Boolean).join(' ').trim(),
      email: user.email || null,
      phone_number: user.phoneNumber || null,
      job_title: user.jobTitle || null,
      department: user.department?.name || null,
      team: user.team || null,
      crm_team: user.crmTeam || null,
      crm_zone: user.crmZone || null,
      status: user.status,
    }));

    return { data: results, pagination };
  }

  /**
   * Get a single user by their ID.
   * @param {string} id - The user's MongoDB ObjectId.
   * @returns {Promise<User|null>} - The user document or null if not found.
   */
  formatUserApiResponse(userData) {
    if (!userData) return null;

    const userObject = userData?.toObject
      ? userData.toObject({ virtuals: true })
      : { ...userData };

    if (userObject._id) {
      userObject.id = String(userObject._id);
      delete userObject._id;
    }
    delete userObject.__v;
    delete userObject.password;
    delete userObject.isDeleted;

    if (userObject.profilePhoto && !String(userObject.profilePhoto).startsWith('http')) {
      const transformed = transformDocumentPaths({
        profilePhoto: userObject.profilePhoto,
      });
      userObject.profilePhoto = transformed.profilePhoto;
    }

    if (userObject.userDetails) {
      if (userObject.userDetails._id) {
        userObject.userDetails.id = String(userObject.userDetails._id);
        delete userObject.userDetails._id;
      }
      delete userObject.userDetails.__v;

      if (userObject.userDetails.documents) {
        userObject.userDetails.documents = transformDocumentPaths(
          userObject.userDetails.documents
        );
      }
    }

    return userObject;
  }

  /**
   * Exited users: sets `exitInfo` (type, last working day, reason) on each
   * user who has left, from their latest termination/absconding record or
   * resignation. Users still working are left as they are.
   */
  async attachExitInfo(users) {
    const exited = (users || []).filter((u) => EXITED_STATUSES.includes(u?.status));
    if (exited.length === 0) return;
    const ids = exited.map((u) => u._id);

    const [exits, resignations] = await Promise.all([
      EmployeeExit.find({ userId: { $in: ids } })
        .sort({ createdAt: -1 })
        .populate('markedBy', 'firstName lastName')
        .lean(),
      Resignation.find({ userId: { $in: ids } }).sort({ createdAt: -1 }).lean(),
    ]);
    const latest = (rows) => {
      const map = new Map();
      rows.forEach((r) => {
        const key = String(r.userId);
        if (!map.has(key)) map.set(key, r);
      });
      return map;
    };
    const exitByUser = latest(exits);
    const resignationByUser = latest(resignations);
    const name = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : '');

    exited.forEach((u) => {
      const key = String(u._id);
      const exit = exitByUser.get(key);
      const resignation = resignationByUser.get(key);
      if (u.status !== 'resigned' && exit) {
        u.exitInfo = {
          type: exit.type === 'terminated' ? 'Terminated' : 'Absconding',
          lastWorkingDay: exit.lastWorkingDay || exit.lastDayAttended || null,
          reason: exit.reason || '',
          recordedAt: exit.markedAt || exit.createdAt,
          recordedBy: name(exit.markedBy),
        };
      } else if (resignation) {
        u.exitInfo = {
          type: 'Resigned',
          lastWorkingDay:
            resignation.lastWorkingDay || resignation.tentativeLastWorkingDay || null,
          reason: resignation.emailSubject || '',
          recordedAt: resignation.createdAt,
          recordedBy: '',
        };
      } else {
        u.exitInfo = {
          type:
            u.status === 'terminated'
              ? 'Terminated'
              : u.status === 'absconded'
                ? 'Absconding'
                : 'Resigned',
          lastWorkingDay: null,
          reason: '',
          recordedAt: null,
          recordedBy: '',
        };
      }
    });
  }

  /**
   * Exited user's full record for View User → Exited users: profile, the
   * exit (termination/absconding or resignation) and every log for them —
   * profile changes, exit activity, comments and emails.
   */
  async getExitRecord(userId) {
    const user = await this.getUserByIdForApi(userId);
    if (!user) return null;

    const [exits, resignations, history] = await Promise.all([
      EmployeeExit.find({ userId })
        .sort({ createdAt: -1 })
        .populate('markedBy', 'firstName lastName')
        .lean(),
      Resignation.find({ userId })
        .sort({ createdAt: -1 })
        .select('-emailBody -mailMessageId')
        .lean(),
      employeeHistory
        .find({ employeeId: userId })
        .populate('changedBy', 'firstName lastName')
        .sort({ actionAt: -1 })
        .lean(),
    ]);
    const name = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : '');

    // One timeline, newest first.
    const logs = [];
    history.forEach((h) =>
      logs.push({
        at: h.actionAt || h.createdAt,
        source: 'Profile',
        action: `${h.entity} changed`,
        detail: { previous: h.previous, changed: h.changed },
        by: name(h.changedBy),
      })
    );
    exits.forEach((e) => {
      logs.push({
        at: e.markedAt || e.createdAt,
        source: 'Exit',
        action: e.type === 'terminated' ? 'Marked terminated' : 'Marked absconding',
        detail: e.reason,
        by: name(e.markedBy),
      });
      (e.emails || []).forEach((m) =>
        logs.push({
          at: m.at,
          source: 'Email',
          action: `Email ${m.template} ${m.sent ? 'sent' : 'failed'}`,
          detail: [...(m.to || []), ...(m.cc || [])].join(', ') || m.error || '',
          by: '',
        })
      );
    });
    resignations.forEach((r) => {
      logs.push({
        at: r.createdAt,
        source: 'Resignation',
        action: 'Resignation submitted',
        detail: r.emailSubject,
        by: name(user),
      });
      (r.activity || []).forEach((a) =>
        logs.push({ at: a.at, source: 'Resignation', action: a.action, detail: a.detail || '', by: a.byName || '' })
      );
      (r.comments || []).forEach((c) =>
        logs.push({ at: c.at, source: 'Comment', action: `Comment (${c.tag || 'General'})`, detail: c.text, by: c.byName || '' })
      );
      (r.emails || []).forEach((m) =>
        logs.push({
          at: m.at,
          source: 'Email',
          action: `Email ${m.template} ${m.sent ? 'sent' : 'failed'}`,
          detail: [...(m.to || []), ...(m.cc || [])].join(', ') || m.error || '',
          by: '',
        })
      );
    });
    logs.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));

    return {
      user,
      exits: exits.map((e) => ({
        id: String(e._id),
        type: e.type === 'terminated' ? 'Terminated' : 'Absconding',
        reason: e.reason,
        notes: e.notes || '',
        lastWorkingDay: e.lastWorkingDay || e.lastDayAttended || null,
        previousStatus: e.previousStatus || '',
        noticePeriod: e.noticePeriod || '',
        markedBy: name(e.markedBy),
        markedAt: e.markedAt || e.createdAt,
      })),
      resignations: resignations.map((r) => ({
        id: String(r._id),
        status: Resignation.normalizeStatus(r.status),
        subject: r.emailSubject,
        submittedAt: r.createdAt,
        tentativeLastWorkingDay: r.tentativeLastWorkingDay || null,
        lastWorkingDay: r.lastWorkingDay || null,
        closedAt: r.closedAt || null,
        noticePeriod: r.noticePeriod || '',
      })),
      logs,
    };
  }

  async getUserByIdForApi(id) {
    const userDoc = await this.getUserById(id);
    if (!userDoc) return null;
    const formatted = this.formatUserApiResponse(userDoc);
    if (formatted) {
      // Drives the Expense module's "Zonal Head" approval tab — true only
      // for the handful of employees currently mapped as someone's zonalHeadId.
      formatted.isZonalHead = Boolean(
        await User.exists({ zonalHeadId: userDoc._id, isDeleted: { $ne: true } })
      );
    }
    return formatted;
  }

  async getUserById(id) {
    logger.info(`Fetching user by ID: ${id}`);

    const userDoc = await User.findOne({ _id: id, isDeleted: false })
      .populate('department', 'name')
      .populate('teamLeadId', 'firstName lastName')
      .populate('subTeamLeadId', 'firstName lastName')
      .populate('hrPocId', 'firstName lastName email')
      .populate('zonalHeadId', 'firstName lastName')
      .populate('userDetails');

    if (!userDoc) {
      logger.warn(`User not found with ID: ${id}`);
      return null;
    }

    return userDoc;
  }

  /**
   * Get a single user by their email.
   * @param {string} email - The user's email address.
   * @returns {Promise<User|null>} - The user document or null if not found.
   */
  async getUserByEmail(email) {
    logger.info(`Fetching user by email: ${email}`);
    // Find user who is not deleted
    const user = await User.findOne({
      email: email.toLowerCase(),
      isDeleted: false,
    }).select('+password'); // Include password for authentication checks
    if (!user) {
      logger.debug(`User not found with email: ${email}`);
    }
    return user;
  }

  /**
   * Get a single user by their employee ID.
   * @param {string} employeeId - The user's employee ID.
   * @returns {Promise<User|null>} - The user document or null if not found.
   */
  async getUserByEmployeeId(employeeId) {
    logger.info(`Fetching user by employeeId: ${employeeId}`);
    // Find user who is not deleted
    const user = await User.findOne({
      employeeId: employeeId,
      isDeleted: false,
    }).populate('department', 'name');
    if (!user) {
      logger.debug(`User not found with employeeId: ${employeeId}`);
    }
    return user;
  }

  /**
   * Create a new user.
   * @param {object} userData - Validated user data from the request.
   * @returns {Promise<User>} - The newly created user document.
   * @throws {ApiError} - Throws error if email or employeeId is already in use.
   */
  async createUser(userData, createdById = null) {
    logger.info(`Attempting to create user with email: ${userData?.email}`);

    // Notice period: HR picks it in Create User. Left empty, it follows the
    // employment type (15 days during probation).
    if (!userData?.noticePeriod) delete userData.noticePeriod;
    // Employment type: every new user starts on probation. Probation ends
    // 6 months after the hire date.
    if (userData?.employmentType) {
      userData.status = EMPLOYEE_STATUS.PROBATION;
      userData.probationStatus = PROBATION_STATUS.ON_PROBATION;
      userData.probationEndDate = getProbationEndDate(userData?.hireDate);
      userData.noticePeriod =
        userData.noticePeriod ||
        getNoticePeriod(userData.employmentType, userData.probationStatus);
    }

    // Only Contract and Freelancer users may use the same email for personal and official.
    if (
      userData?.personalEmail &&
      userData?.email &&
      userData.personalEmail.trim().toLowerCase() ===
        userData.email.trim().toLowerCase() &&
      !SHARED_EMAIL_TYPES.includes(userData?.employmentType)
    ) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Personal and official email IDs must be different.'
      );
    }

    // Check for existing email
    if (await this.getUserByEmail(userData?.email)) {
      throw new ApiError(
        httpStatus.CONFLICT,
        'Email address is already registered.'
      );
    }

    // Check for existing employee ID
    if (
      userData?.employeeId &&
      (await this.getUserByEmployeeId(userData?.employeeId))
    ) {
      throw new ApiError(httpStatus.CONFLICT, 'Employee ID is already in use.');
    }

    // Empty strings cannot be cast to ObjectId — treat as unset
    ['teamLeadId', 'subTeamLeadId', 'hrPocId', 'zonalHeadId'].forEach((field) => {
      if (userData[field] === '') {
        userData[field] = null;
      }
    });

    // Validate IDs (Team Lead, Sub Team Lead, HR POC, Zonal Head)
    const idsToValidate = [
      { id: userData?.teamLeadId, label: 'Team Lead' },
      { id: userData?.subTeamLeadId, label: 'Sub Team Lead' },
      { id: userData?.hrPocId, label: 'HR' },
      { id: userData?.zonalHeadId, label: 'Zonal Head' },
    ];

    for (const { id, label } of idsToValidate) {
      if (id) {
        const userExists = await this.getUserById(id);
        if (!userExists)
          throw new ApiError(httpStatus.NOT_FOUND, `${label} not found`);
      }
    }

    // Auto-generate Employee ID
    const lastUser = await User.findOne({
      employeeId: { $regex: new RegExp(`^${userData?.team || 'SD'}_\\d+$`) },
    })
      .sort({ employeeId: -1 })
      .select('employeeId')
      .lean();
    const nextNumber = autoGenerateEmpId(lastUser);
    const paddedNumber = String(nextNumber).padStart(3, '0');

    // Hash the password
    const hashedPassword = await bcrypt.hash(userData?.password, 10);

    // Validate Work Type
    if (!['WFH', 'WFO'].includes(userData?.workType)) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Invalid workType. Allowed values are "WFH" or "WFO".'
      );
    }

    let assignedPolicy = null;

    if (userData.status === 'onroll') {
      assignedPolicy = await leavePolicyModel.findOne({
        name: 'Onroll Policy',
      });
    } else if (userData.status === 'probation') {
      assignedPolicy = await leavePolicyModel.findOne({
        name: 'Probation Policy',
      });
    }

    if (!assignedPolicy) {
      throw new ApiError(400, 'Leave policy not found for the given status');
    }

    // Create and Save User
    const user = new User({
      ...userData,
      employeeId: `${userData?.team}_${paddedNumber}`,
      password: hashedPassword,
      email: userData?.email?.toLowerCase(),
      leavePolicyId: assignedPolicy._id,
      mustChangePassword: true, // force password change on first login
    });

    const savedUser = await user.save();

    // Find mappings for assigned policy
    const mappings = await leavePolicyMappingModel
      .find({
        leavePolicyId: assignedPolicy._id,
        isDeleted: false,
      })
      .lean();

    const balances = mappings.map((mapping) => {
      let accrued = 0;

      if (mapping.accrualType === 'monthly') {
        accrued = mapping.accrualPerMonth;
      } else if (mapping.accrualType === 'yearly') {
        accrued = mapping.quota;
      }

      return {
        userId: savedUser._id,
        leaveTypeId: mapping.leaveTypeId,
        accrued,
        used: 0,
        carryForwarded: 0,
        total: accrued || mapping.quota,
      };
    });
    await employeeLeaveBalanceModel.insertMany(balances);

    // Create default company policy records (BYOD + NDA) for the new user
    try {
      await CompanyPolicy.insertMany([
        {
          userId: savedUser._id,
          policyType: 'BYOD',
          status: 'PENDING',
        },
        {
          userId: savedUser._id,
          policyType: 'NDA',
          status: 'PENDING',
        },
      ]);
    } catch (err) {
      logger.error(
        `Failed to create default company policies for user ${savedUser?._id}:`,
        err
      );
    }

    if (userData?.candidateId) {
      const candidate = await candidateModel.findById(userData?.candidateId);
      if (!candidate) {
        throw new ApiError(httpStatus.NOT_FOUND, 'Candidate not found');
      }
      candidate.status = 'completed';
      candidate.createdUser = savedUser._id;
      candidate.history.push({
        action: 'userCreated',
        text: `HRMS user created · ${savedUser.employeeId || 'no employee ID'} · ${savedUser.email}`,
        byName: 'HR',
        by: createdById || undefined,
        at: new Date(),
      });
      user.userDetails = candidate.userDetails;
      user.phoneNumber = candidate.phoneNumber;
      await candidate.save();
      await user.save();
    }

    // Log the employment type set at creation: who did it and when.
    if (savedUser?.employmentType && createdById) {
      try {
        await employeeHistory.create({
          employeeId: savedUser._id,
          entity: 'employmentType',
          previous: null,
          changed: {
            employmentType: savedUser.employmentType,
            probationStatus: savedUser.probationStatus,
            probationEndDate: savedUser.probationEndDate,
            noticePeriod: savedUser.noticePeriod,
          },
          changedBy: createdById,
          actionAt: new Date(),
        });
      } catch (err) {
        logger.error(
          `Failed to log employment type for user ${savedUser?._id}:`,
          err
        );
      }
    }

    logger.info(`User created successfully with ID: ${savedUser?.id}`);
    return savedUser.toJSON();
  }

  /**
   * Update an existing user by ID.
   * @param {string} id - The user's MongoDB ObjectId.
   * @param {object} updateData - Validated data to update.
   * @returns {Promise<User|null>} - The updated user document or null if not found.
   * @throws {ApiError} - Throws error if email or employeeId conflict occurs.
   */
  async updateUser(id, updateData, changedByUser) {
    logger.info(`Attempting to update user with ID: ${id}`);
    const user = await this.getUserById(id);

    if (!user) {
      logger.warn(`Update failed: User not found with ID: ${id}`);
      return null;
    }

    const oldUser = user.toObject();

    // HR-only: allow setting expenseBand via main update-user API
    if (Object.prototype.hasOwnProperty.call(updateData, 'expenseBand')) {
      const actorRole = changedByUser?.role;
      if (actorRole !== 'hr') {
        throw new ApiError(
          httpStatus.FORBIDDEN,
          'Only HR can set expense band.'
        );
      }

      // Normalize unset values
      if (updateData.expenseBand === '' || updateData.expenseBand === null) {
        updateData.expenseBand = undefined;
      }
    }

    // Only Contract users may use the same email for personal and official
    // (compared against stored values for fields not sent).
    {
      const official = (updateData?.email ?? user?.email ?? '').trim().toLowerCase();
      const personal = (
        updateData?.personalEmail !== undefined
          ? updateData.personalEmail
          : user?.personalEmail
      ) || '';
      const employmentType = updateData?.employmentType ?? user?.employmentType;
      if (
        official &&
        personal.trim().toLowerCase() === official &&
        !SHARED_EMAIL_TYPES.includes(employmentType)
      ) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          'Personal and official email IDs must be different.'
        );
      }
    }

    // Check for email conflict if email is being updated
    updateData.email = updateData?.email?.toLowerCase();
    const existingUser = await this.getUserByEmail(updateData?.email);
    if (updateData?.email) {
      if (existingUser && existingUser?.id !== id) {
        logger.warn(
          `Update conflict: Email ${updateData?.email} already in use by user ${existingUser.id}`
        );
        throw new ApiError(
          httpStatus.CONFLICT,
          'Email address is already registered by another user.'
        );
      }
    }

    // Check for employee ID conflict if employeeId is being updated
    if (updateData?.employeeId) {
      const existingUser = await this.getUserByEmployeeId(
        updateData?.employeeId
      );
      if (existingUser && existingUser?.id !== id) {
        logger.warn(
          `Update conflict: Employee ID ${updateData?.employeeId} already in use by user ${existingUser?.id}`
        );
        throw new ApiError(
          httpStatus.CONFLICT,
          'Employee ID is already in use by another user.'
        );
      }
    }

    // Prevent password update through this method (should have a dedicated password reset/change flow)
    delete updateData?.password;
    delete updateData?.mustChangePassword;

    const validWorkTypes = ['WFO', 'WFH'];
    if (updateData?.workType && !validWorkTypes.includes(updateData.workType)) {
      logger.warn(`Update failed: Invalid work type ${updateData.workType}`);
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Invalid work type. Valid options are WFO and WFH.'
      );
    }

    // Detect status change
    const oldStatus = oldUser.status;
    const newStatus = updateData.status || oldStatus;

    if (oldStatus !== newStatus) {
      // If status changed from probation → onroll
      if (oldStatus === 'probation' && newStatus === 'onroll') {
        const probationBalance = await employeeLeaveBalanceModel
          .findOne({
            userId: user._id,
          })
          .populate('leaveTypeId');

        let unusedProbation = 0;

        // If probation balance exists and is of type PROBATION
        if (probationBalance?.leaveTypeId?.code === 'PROBATION') {
          unusedProbation =
            (probationBalance.total || 0) - (probationBalance.used || 0);
        }

        // ✅ Fetch Onroll Policy
        const onrollPolicy = await leavePolicyModel.findOne({
          name: 'Onroll Policy',
        });
        if (!onrollPolicy) {
          throw new ApiError(400, 'Onroll leave policy not found');
        }

        // ✅ Fetch all mappings for Onroll policy
        const onrollMappings = await leavePolicyMappingModel
          .find({
            leavePolicyId: onrollPolicy._id,
          })
          .populate('leaveTypeId');

        // Remove stale balances so RESTRICTED/fixed-quota rows are not duplicated
        await employeeLeaveBalanceModel.deleteMany({ userId: user._id });

        // Create new balances
        for (const mapping of onrollMappings) {
          const {
            leaveTypeId,
            quota,
            accrualType,
            accrualPerMonth,
            maxCarryForward,
          } = mapping;

          let carryForwarded = 0;
          if (mapping.leaveTypeId.code === 'ANNUAL') {
            // Carry forward unused probation leave without penalty
            carryForwarded = unusedProbation > 0 ? unusedProbation : 0;
          }

          const accrued = accrualType === 'monthly' ? accrualPerMonth : quota;

          try {
            await employeeLeaveBalanceModel.create({
              userId: user._id,
              leaveTypeId,
              accrued,
              used: 0,
              carryForwarded,
              total: accrued + carryForwarded,
            });
          } catch (err) {
            console.error('LeaveBalance create error:', err);
          }
        }
        updateData.leavePolicyId = onrollPolicy._id;
      }

      // Optional: handle onroll → probation (rare case)
      if (oldStatus === 'onroll' && newStatus === 'probation') {
        const probationPolicy = await leavePolicyModel.findOne({
          name: 'Probation Policy',
        });
        if (!probationPolicy) {
          throw new ApiError(400, 'Probation leave policy not found');
        }

        // Delete existing onroll balances
        await employeeLeaveBalanceModel.deleteMany({ userId: user._id });

        // Create balance records for all probation policy mappings (including LOP)
        const probationMappings = await leavePolicyMappingModel.find({
          leavePolicyId: probationPolicy._id,
          isDeleted: false,
        });

        for (const mapping of probationMappings) {
          let accrued = 0;
          if (mapping.accrualType === 'monthly') {
            accrued = mapping.accrualPerMonth;
          } else if (mapping.accrualType === 'yearly') {
            accrued = mapping.quota;
          }

          await employeeLeaveBalanceModel.create({
            userId: user._id,
            leaveTypeId: mapping.leaveTypeId,
            accrued,
            used: 0,
            carryForwarded: 0,
            total: accrued || mapping.quota,
          });
        }

        updateData.leavePolicyId = probationPolicy._id;
      }
    }

    // Empty strings cannot be cast to ObjectId — treat as unset
    ['teamLeadId', 'subTeamLeadId', 'hrPocId', 'zonalHeadId'].forEach((field) => {
      if (updateData?.[field] === '') {
        updateData[field] = null;
      }
    });

    if (updateData?.hrPocId) {
      try {
        const hrExist = await this.getUserById(updateData?.hrPocId);
        if (!hrExist) {
          logger.warn(
            `Update failed: HR not found with ID: ${updateData?.hrPocId}`
          );
          throw new ApiError(httpStatus.NOT_FOUND, 'HR not found');
        }
      } catch (err) {
        if (err instanceof ApiError) {
          throw err;
        }
        logger.error(
          `Error validating HR with ID ${updateData?.hrPocId}: ${err}`
        );
        throw new ApiError(
          httpStatus.INTERNAL_SERVER_ERROR,
          'Failed to validate HR'
        );
      }
    }

    // Employment type can be set or changed, not cleared.
    if (updateData.employmentType === '' || updateData.employmentType === null) {
      delete updateData.employmentType;
    }
    // Notice period chosen in Edit User wins; left empty, it is worked out below.
    if (!updateData.noticePeriod) delete updateData.noticePeriod;
    const manualNotice = updateData.noticePeriod;
    // Probation and notice period follow employment type, status and hire
    // date, the same way as in Create User.
    const nextType = updateData.employmentType || oldUser.employmentType;
    const nextHireDate = updateData.hireDate !== undefined ? updateData.hireDate : oldUser.hireDate;
    const typeChanged = updateData.employmentType && updateData.employmentType !== oldUser.employmentType;
    const hireDateChanged =
      updateData.hireDate !== undefined &&
      String(new Date(updateData.hireDate)) !== String(new Date(oldUser.hireDate));
    if (
      nextType &&
      (typeChanged || hireDateChanged || oldStatus !== newStatus || !oldUser.noticePeriod)
    ) {
      if (newStatus === 'probation') {
        updateData.probationStatus = PROBATION_STATUS.ON_PROBATION;
        updateData.probationEndDate = getProbationEndDate(nextHireDate);
        updateData.noticePeriod = manualNotice || getNoticePeriod(nextType, PROBATION_STATUS.ON_PROBATION);
      } else if (newStatus === 'onroll') {
        updateData.probationStatus = PROBATION_STATUS.CONFIRMED;
        if (!oldUser.probationEndDate && nextHireDate) {
          updateData.probationEndDate = getProbationEndDate(nextHireDate);
        }
        updateData.noticePeriod = manualNotice || getNoticePeriod(nextType, PROBATION_STATUS.CONFIRMED);
      }
    }

    // Extract effectiveAt from updateData if provided (for status changes)
    // This should be extracted before Object.assign to avoid saving in user model
    const effectiveAtDate = updateData.onrollDate || new Date();
    
    // Remove effectiveAt and onrollDate from updateData before saving to avoid storing in user model
    delete updateData.onrollDate;

    // Apply updates
    Object.assign(user, updateData);
    const updatedUser = await user.save();

    logger.info(`User updated successfully: ${updatedUser?.id}`);

    // Find changed fields except some exclusions
    const includedFields = ['jobTitle', 'role', 'status', 'employmentType', 'noticePeriod'];

    const changedFields = Object.keys(updateData).filter(
      (f) => includedFields.includes(f) && oldUser[f] !== updatedUser[f]
    );

    await Promise.all(
      changedFields.map((field) => {
        const historyData = {
          employeeId: updatedUser._id,
          entity: field,
          previous: oldUser[field] || null,
          changed: updatedUser[field] || null,
          changedBy: changedByUser._id,
          actionAt: new Date(),
        };
        
        // Add effectiveAt only if provided and field is 'status'
        if (effectiveAtDate && field === 'status') {
          historyData.effectiveAt = new Date(effectiveAtDate);
        }
        
        return employeeHistory.create(historyData);
      })
    );

    return updatedUser.toJSON();
  }

  /**
   * Permanently (hard) delete a user by ID, so their email can be reused
   * by a future user. Related records (leave balances, employee history,
   * etc.) are NOT cascaded -- only the user document itself is removed.
   * @param {string} id - The user's MongoDB ObjectId.
   * @param {string} team - Requester's team.
   * @param {string} deletedById - ID of the user performing the delete.
   * @returns {Promise<boolean>} - True if deletion was successful, false otherwise.
   */
  async deleteUser(id, team, deletedById) {
    logger.info(
      `Attempting to hard delete user with ID: ${id}, deleted by user ID: ${deletedById}`
    );
    const result1 = await User.findById(id);
    if (!result1) {
      return false;
    }

    if (result1.team !== team) {
      logger.warn(
        `Unauthorized delete attempt by user ID: ${deletedById}. Team mismatch. Target user team: ${result1.team}, Requester team: ${team}`
      );
      return false;
    }

    const result = await User.findByIdAndDelete(id);

    if (result) {
      logger.info(
        `User hard deleted successfully. Target user ID: ${id}, deleted by user ID: ${deletedById}`
      );
      return true;
    } else {
      logger.warn(
        `Hard delete failed: User not found with ID: ${id}, attempted by user ID: ${deletedById}`
      );
      return false;
    }
  }

  /**
   * Authenticate a user by email and password.
   * @param {string} email - User's email.
   * @param {string} password - User's password.
   * @returns {Promise<User|null>} - The authenticated user document (without password) or null.
   */
  async authenticateUser(email, password) {
    logger.debug(`Attempting authentication for email: ${email}`);
    const user = await this.getUserByEmail(email); // Fetches user with password included

    if (!user) {
      logger.warn(`Authentication failed: User not found for email: ${email}`);
      return null; // User not found
    }

    // Exited employees get a clear message, but only once the password is
    // right, so a wrong guess can't reveal that someone has left.
    if (['terminated', 'absconded', 'resigned'].includes(user?.status)) {
      const passwordOk = user?.password
        ? await bcrypt.compare(password, user.password)
        : false;
      if (!passwordOk) return null;
      logger.warn(`Login blocked: user ${user.id} is ${user.status}`);
      throw new ApiError(httpStatus.FORBIDDEN, 'Your HRMS access has ended.');
    }

    if (user?.isLoginDisabled) {
      logger.warn(`Authentication failed: login disabled for email: ${email}`);
      throw new ApiError(
        httpStatus.FORBIDDEN,
        'Your account has been deactivated. Please contact HR.'
      );
    }

    const isPasswordMatch = await bcrypt.compare(password, user?.password);

    if (!isPasswordMatch) {
      logger.warn(
        `Authentication failed: Invalid password for email: ${email}`
      );
      return null; // Incorrect password
    }

    // Populate department with _id and name before returning
    await user.populate('department', '_id name');
    // Populate userDetails with all nested fields
    await user.populate('userDetails');
    logger.info(`Authentication successful for user: ${user.id}`);
    // Return user object without the password field
    return user.toJSON();
  }

  /**
   * Log in a user whose email Google has already verified (see utility/googleAuth).
   * Same account checks as password login; only existing HRMS users can sign in.
   * @param {string} email - Verified Google email.
   * @returns {Promise<object>} - The user (without password).
   */
  async authenticateGoogleUser(email) {
    const user = await this.getUserByEmail(email);
    if (!user) {
      logger.warn(`Google login: no HRMS user for email: ${email}`);
      throw new ApiError(
        httpStatus.FORBIDDEN,
        'This Google account is not registered in HRMS. Please contact HR.'
      );
    }
    if (['terminated', 'absconded', 'resigned'].includes(user?.status)) {
      logger.warn(`Google login: user ${user.id} is ${user.status}`);
      throw new ApiError(httpStatus.FORBIDDEN, 'Your HRMS access has ended.');
    }
    if (user?.isLoginDisabled) {
      throw new ApiError(
        httpStatus.FORBIDDEN,
        'Your account has been deactivated. Please contact HR.'
      );
    }
    await user.populate('department', '_id name');
    await user.populate('userDetails');
    logger.info(`Google authentication successful for user: ${user.id}`);
    return user.toJSON();
  }

  /**
   * Allows an authenticated user to change their own password.
   * @param {string} userId - The ID of the user changing the password.
   * @param {string} oldPassword - The user's current password.
   * @param {string} newPassword - The desired new password.
   * @returns {Promise<boolean>} - True if the password was changed successfully.
   * @throws {ApiError} - If user not found, old password mismatch, or update fails.
   */
  async changePassword(userId, oldPassword, newPassword, otp) {
    logger.info(`Attempting password change for user ID: ${userId}`);

    // Fetch user *with* password and OTP fields selected
    const user = await User.findById(userId).select(
      '+password +passwordChangeOtp +passwordChangeOtpExpires +passwordChangeOtpAttempts'
    );

    await this._checkPasswordChange(user, userId, oldPassword, newPassword);

    // Forced password change must be confirmed with the emailed OTP
    if (user.mustChangePassword) {
      if (!otp) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'OTP is required.');
      }
      if (
        !user.passwordChangeOtp ||
        !user.passwordChangeOtpExpires ||
        user.passwordChangeOtpExpires < new Date()
      ) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          'OTP expired. Please request a new one.'
        );
      }
      if ((user.passwordChangeOtpAttempts || 0) >= PASSWORD_OTP_MAX_ATTEMPTS) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          'Too many wrong attempts. Please request a new OTP.'
        );
      }
      if (user.passwordChangeOtp !== hashOtp(otp)) {
        user.passwordChangeOtpAttempts = (user.passwordChangeOtpAttempts || 0) + 1;
        await user.save();
        throw new ApiError(httpStatus.BAD_REQUEST, 'Incorrect OTP.');
      }
    }

    // Hash the new password
    user.password = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = false; // forced password change completed
    user.passwordChangeOtp = undefined;
    user.passwordChangeOtpExpires = undefined;
    user.passwordChangeOtpAttempts = 0;
    await user.save();

    logger.info(`Password changed successfully for user ID: ${userId}`);
    // Optionally: Send an email notification about the password change
    return true;
  }

  /**
   * Shared checks for a password change: user exists, current password is
   * correct, and the new password differs from it.
   */
  async _checkPasswordChange(user, userId, oldPassword, newPassword) {
    if (!user || user?.isDeleted) {
      logger.warn(
        `Password change failed: User not found or deleted for ID: ${userId}`
      );
      throw new ApiError(httpStatus.NOT_FOUND, 'User not found.');
    }

    const isPasswordMatch = await bcrypt.compare(oldPassword, user?.password);
    if (!isPasswordMatch) {
      logger.warn(
        `Password change failed: Incorrect old password for user ID: ${userId}`
      );
      // 400 (not 401) so the frontend doesn't treat it as an expired session and log the user out
      throw new ApiError(httpStatus.BAD_REQUEST, 'Incorrect current password.');
    }

    if (oldPassword === newPassword) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'New password must be different from current password.'
      );
    }
  }

  /**
   * Step 1 of the forced password change: checks the passwords, then emails a
   * 4-digit OTP (valid PASSWORD_OTP_EXPIRY_MINUTES) that step 2 (changePassword) needs.
   */
  async sendPasswordChangeOtp(userId, oldPassword, newPassword) {
    const user = await User.findById(userId).select(
      '+password +passwordChangeOtp +passwordChangeOtpExpires +passwordChangeOtpAttempts'
    );

    await this._checkPasswordChange(user, userId, oldPassword, newPassword);

    // Throttle resends
    if (user.passwordChangeOtpExpires) {
      const sentAt =
        user.passwordChangeOtpExpires.getTime() -
        PASSWORD_OTP_EXPIRY_MINUTES * 60 * 1000;
      const wait = Math.ceil(
        (sentAt + PASSWORD_OTP_RESEND_SECONDS * 1000 - Date.now()) / 1000
      );
      if (wait > 0) {
        throw new ApiError(
          httpStatus.TOO_MANY_REQUESTS,
          `Please wait ${wait}s before requesting another OTP.`
        );
      }
    }

    const otp = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    const expires = new Date(Date.now() + PASSWORD_OTP_EXPIRY_MINUTES * 60 * 1000);
    user.passwordChangeOtp = hashOtp(otp);
    user.passwordChangeOtpExpires = expires;
    user.passwordChangeOtpAttempts = 0;
    await user.save();

    try {
      await Helper.sendEmail({
        receiverEmails: [user.email],
        subject: Helper.withEmployeeTag('HRMS Password Change OTP', user),
        message: Helper.getPasswordChangeOtpEmail(
          user.firstName,
          otp,
          PASSWORD_OTP_EXPIRY_MINUTES
        ),
        team: user.team,
      });
    } catch (err) {
      logger.error(
        `Password change OTP email failed for ${user.id}: ${err?.message}`
      );
      throw new ApiError(
        httpStatus.INTERNAL_SERVER_ERROR,
        'Could not send the OTP email. Please try again.'
      );
    }

    logger.info(`Password change OTP sent to user ${user.id}`);
    return {
      email: user.email,
      expiresAt: expires,
      expiresInSeconds: PASSWORD_OTP_EXPIRY_MINUTES * 60,
      resendInSeconds: PASSWORD_OTP_RESEND_SECONDS,
    };
  }

  /**
   * Generates a password reset OTP and sends it via email.
   * @param {string} email - The email address of the user requesting the reset.
   * @returns {Promise<void>}
   * @throws {Error} - Propagates email sending errors if needed.
   */
  async requestPasswordReset(email) {
    logger.info(`Password reset requested for email: ${email}`);
    // Fetch user *including* OTP fields for potential overwriting
    const user = await User.findOne({
      email: email?.toLowerCase(),
      isDeleted: false,
    }).select('+passwordResetOtp +passwordResetOtpExpires');

    // IMPORTANT: Always return successfully, even if user doesn't exist, to prevent email enumeration attacks.
    if (!user) {
      logger.warn(
        `Password reset requested for non-existent or deleted email: ${email}. No action taken.`
      );
      return; // Silently exit
    }

    // Generate a 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpires = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000); // Set expiry time

    // Save OTP and expiry to the user document
    user.passwordResetOtp = otp;
    user.passwordResetOtpExpires = otpExpires;
    await user.save();

    logger.info(
      `Generated OTP ${otp} for user ${user?.id}, expires at ${otpExpires}`
    );

    try {
      await Helper.sendEmail({
        receiverEmails: [user?.email],
        subject: Helper.withEmployeeTag('HRMS Password Reset OTP', user),
        message: Helper.getOTPEmail(otp), // Use the OTP email template
        team: user?.team,
      });
      logger.info(
        `Password reset OTP email sent successfully to: ${user?.email}`
      );
    } catch (error) {
      logger.error(
        `Failed to send password reset OTP email to ${user?.email}:`,
        error
      );
      // Consider cleaning up OTP fields if email fails critically?
      // user.passwordResetOtp = undefined;
      // user.passwordResetOtpExpires = undefined;
      // await user.save();
      // Decide if you want to throw the error or just log it
      // throw new Error('Failed to send password reset OTP email.');
    }
  }

  /**
   * Verifies the OTP and resets the user's password.
   * @param {string} email - The user's email address.
   * @param {string} otp - The OTP provided by the user.
   * @param {string} newPassword - The desired new password.
   * @returns {Promise<boolean>} - True if password reset was successful.
   * @throws {ApiError} - If OTP is invalid/expired, user not found, or update fails.
   */
  async verifyOtpAndResetPassword(email, newPassword, otp) {
    logger.info(`Attempting password reset via OTP for email: ${email}`);

    // Find the user, selecting the necessary fields
    const user = await User.findOne({
      email: email?.toLowerCase(),
      isDeleted: false,
      // Ensure OTP hasn't already been used/cleared and hasn't expired
      passwordResetOtp: otp, // Directly match the OTP
      passwordResetOtpExpires: { $gt: new Date() }, // Check expiry
    }).select('+password +passwordResetOtp +passwordResetOtpExpires'); // Select fields for update and verification

    // Check if a user was found matching the email, OTP, and expiry criteria
    if (!user) {
      logger.warn(
        `Password reset failed: Invalid OTP, expired OTP, or user not found for email: ${email}`
      );
      // It's crucial to give a generic error here to prevent leaking info about whether the email exists or if the OTP was just wrong/expired.
      throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid or expired OTP.');
    }

    // --- OTP is valid and user found ---

    // Hash and set the new password
    user.password = await bcrypt.hash(newPassword, 10);

    // Clear the OTP fields after successful use
    user.passwordResetOtp = undefined;
    user.passwordResetOtpExpires = undefined;
    // User chose their own password via OTP, so no forced change needed
    user.mustChangePassword = false;

    await user?.save();

    logger.info(`Password reset via OTP successful for user ID: ${user?.id}`);
    // Optionally: Send confirmation email that password was changed
    return true;
  }

  async bulkUpload(usersFile, activity) {
    try {
      // Parse CSV
      const fileInString = usersFile?.buffer?.toString('utf-8');
      const usersCsvJson = await csv()?.fromString(fileInString);

      if (!usersCsvJson?.length) {
        return {
          status: false,
          code: 400,
          message: 'CSV file is empty or invalid.',
          isErrorForUser: true,
        };
      }

      // Validate Headers
      const { status: headerStatus, message: headerMessage } = validateHeaders(
        USER_CSV_FILE_HEADERS,
        usersCsvJson[0]
      );
      if (!headerStatus) {
        return {
          status: false,
          code: 400,
          message: headerMessage || 'Invalid CSV headers.',
          isErrorForUser: true,
        };
      }

      // logic to convert department name,teamlead and subteamlead email to there objectId
      let departmentName = [];
      let tlName = [];
      let stlName = [];
      for (let user of usersCsvJson) {
        departmentName.push(user?.department?.trim());
        tlName.push(user?.teamLeadId?.trim());
        stlName.push(user?.subTeamLeadId?.trim());
      }

      const uniqueDepartments = [...new Set(departmentName)];
      const uniqueTeamLeads = [...new Set(tlName)];
      const uniqueSubTeamLeads = [...new Set(stlName)];

      // Fetch matching departments
      const departments = await Department.find({
        name: { $in: uniqueDepartments },
      })
        .select('_id name')
        .lean();

      const users = await User.find({
        email: {
          $in: [...new Set([...uniqueTeamLeads, ...uniqueSubTeamLeads])],
        },
      })
        .select('id email')
        .lean();

      const departmentMap = {};
      departments.forEach((dep) => (departmentMap[dep?.name] = dep?._id));

      const userMap = {};
      users.forEach((u) => (userMap[u?.email] = u?._id));

      for (let user of usersCsvJson) {
        user.department = departmentMap[user?.department]?.toString() || null;
        user.teamLeadId = userMap[user?.teamLeadId]?.toString() || null;
        user.subTeamLeadId = userMap[user?.subTeamLeadId]?.toString() || null;
      }

      // Validate Rows & Internal Duplicates
      let { validData, invalidData } = await validateUsersCsvFile(usersCsvJson);

      const augmentedValidationErrors = invalidData.map((item) => {
        const userEmail =
          item?.Email ||
          item?.email ||
          (item?.originalRow ? item?.originalRow?.Email : null);

        const processedItem = { ...item };

        if (userEmail && typeof userEmail === 'string') {
          const trimmedEmail = userEmail.trim();
          processedItem.Email = trimmedEmail;
          if (
            typeof processedItem?.Reason === 'string' &&
            !processedItem.Reason.includes(trimmedEmail)
          ) {
            processedItem.Reason = `Email '${trimmedEmail}': ${processedItem.Reason}`;
          }
        }
        if (!processedItem['#']) {
          processedItem['#'] = 'Validation/Internal Duplicate';
        }

        return processedItem;
      });

      invalidData = augmentedValidationErrors;

      if (validData.length === 0) {
        return {
          status: true,
          code: 200,
          message: 'No valid user data found.',
          data: invalidData,
        };
      }

      // Check DB Duplicates
      const emailsToCheck = validData.map((u) => u?.email);
      // const employeeIdsToCheck = validData.map((u) => u?.employeeId); // Filter falsy IDs

      const existingUsers = await User.find({
        // isDeleted: false,
        email: { $in: emailsToCheck },
      })
        .select('email')
        .lean();

      const existingEmails = new Set(existingUsers?.map((u) => u?.email));
      // const existingEmployeeIds = new Set(
      //   existingUsers.filter((u) => u.employeeId)?.map((u) => u?.employeeId)
      // );

      // Filter out existing users and add them to invalidData
      const usersToInsert = [];
      validData.forEach((user) => {
        let reason = '';
        if (existingEmails.has(user?.email)) {
          reason = `Email '${user?.email}' already exists in DB.`;
        }
        // else if (
        //   user?.employeeId &&
        //   existingEmployeeIds.has(user?.employeeId)
        // ) {
        //   reason = `EmployeeID '${user?.employeeId}' already exists in DB.`;
        // }

        if (reason) {
          // Find original CSV row for context (simplified lookup)
          const originalCsvRow = usersCsvJson?.find(
            (row) => row.Email?.trim()?.toLowerCase() === user?.email
          );
          invalidData.push({
            '#': 'DB Check',
            Reason: reason,
            ...(originalCsvRow || {
              Email: user?.email,
              // EmployeeID: user?.employeeId,
            }),
          });
        } else {
          usersToInsert.push(user);
        }
      });

      if (usersToInsert.length === 0) {
        return {
          status: true,
          code: 200,
          message:
            'No new users to create (all valid rows already exist or had issues).',
          data: invalidData,
        };
      }

      // Hash Passwords
      const saltRounds = 10;
      const usersReadyForInsert = [];
      const lastUser = await User.findOne({
        employeeId: { $regex: new RegExp(`^${process.env.TEAM_CODE}_\\d+$`) },
      })
        .sort({ employeeId: -1 })
        .select('employeeId')
        .lean();
      let nextNumber = autoGenerateEmpId(lastUser);
      let passMap = {};
      // const paddedNumber = String(nextNumber).padStart(3, '0');
      for (const user of usersToInsert) {
        try {
          if (!user.password)
            throw new Error('Missing password prior to hashing.');
          const paddedNumber = String(nextNumber++).padStart(3, '0');
          user.employeeId = `${process.env.TEAM_CODE}_${paddedNumber}`;
          passMap[user?.firstName] = user?.password;
          // passMap.set(user?.firstName, user?.password);
          user.password = await bcrypt.hash(user?.password, saltRounds);
          user.mustChangePassword = true; // force password change on first login
          usersReadyForInsert?.push(user);
        } catch (hashError) {
          console.error(
            `${activity} Failed to hash password for ${user?.email}:`,
            hashError
          );
          invalidData.push({
            '#': 'Hashing',
            Reason: `Failed to process password for user ${user?.email}.`,
            Email: user?.email,
          });
        }
      }

      // Bulk Insert
      let createdCount = 0;
      if (usersReadyForInsert?.length > 0) {
        try {
          const result = await User.insertMany(usersReadyForInsert, {
            ordered: false,
          });
          createdCount = result?.length;

          // Create default company policies (BYOD + NDA) for all newly created users
          if (createdCount > 0) {
            const policyDocs = [];
            for (const user of result) {
              policyDocs.push(
                {
                  userId: user._id,
                  policyType: 'BYOD',
                  status: 'PENDING',
                },
                {
                  userId: user._id,
                  policyType: 'NDA',
                  status: 'PENDING',
                }
              );
            }

            try {
              await CompanyPolicy.insertMany(policyDocs);
            } catch (policyErr) {
              logger.error(
                `${activity} Failed to create default company policies for bulk users:`,
                policyErr
              );
            }
          }

          for (const user of result) {
            // await sendUserWelcomeEmail(user); // customize this function as needed

            if (
              process?.env?.NODE_ENV === 'production' &&
              process?.env?.HRMS_FRONTEND_URL
            ) {
              logger.info(`Sending welcome email to ${user.email}`);
              Helper.sendEmail({
                receiverEmails: [user?.email],
                subject: Helper.withEmployeeTag(`Welcome to ${process?.env?.TEAM} – Let's Get You Started!`, user),
                message: Helper.getWelcomeEmail(
                  user?.firstName,
                  user?.email,
                  passMap[user?.firstName],
                  // validatedData?.password,
                  process?.env?.HRMS_FRONTEND_URL
                ),
                fromHr: true,
              }).catch((err) =>
                logger.error(
                  `Failed to send welcome email to ${user?.email}:`,
                  err
                )
              );
            }
          }
        } catch (dbError) {
          console.error(`${activity} Error during User.insertMany:`, dbError);
          invalidData.push({
            '#': 'DB Insert',
            Reason: `Database error during insertion: ${dbError?.message}`,
          });
          // Return failure, but acknowledge partial success is possible with ordered:false
          return {
            status: false, // Indicate potential partial failure
            code: 500,
            message: `Database error during bulk insertion. ${createdCount} users might have been created before the error. Check error report.`,
            data: invalidData,
            isErrorForUser: false,
          };
        }
      }

      // Format Response
      const successMessage =
        createdCount > 0
          ? `Successfully created ${createdCount} users.`
          : 'No new users were created.';
      const finalMessage =
        invalidData?.length > 0
          ? `${successMessage} ${invalidData?.length} rows had issues.`
          : successMessage;

      return {
        status: true,
        code: createdCount > 0 ? 201 : 200,
        message: finalMessage,
        data: invalidData,
      };
    } catch (error) {
      console.error(
        `${activity} Unexpected error in bulkUpload service:`,
        error
      );
      // Throw a generic error for the controller to catch
      throw new Error('Failed to process bulk user upload.');
    }
  }

  async getUserHistory(employeeId) {
    try {
      const historyRecords = await employeeHistory
        .find({ employeeId })
        .populate({
          path: 'changedBy',
          select: 'firstName lastName',
        })
        .sort({ actionAt: -1 })
        .lean();

      return {
        status: true,
        statusCode: 200,
        data: historyRecords,
      };
    } catch (error) {
      console.error('Error in getUserHistory service:', error);
      return {
        status: false,
        statusCode: 500,
        message: 'An unexpected server error occurred.',
      };
    }
  }

  async getUserByTlId(userId, userRole, userTeam) {
    try {
      let user;
      const query = {
        status: { $in: ['probation', 'onroll'] },
        team: userTeam,
      };
      const commonSelectFields = '_id firstName lastName email role employeeId department';

      // NEW FEEDBACK HIERARCHY RULES:
      if (userRole === 'admin' || userRole === 'subadmin') {
        // Admin/Subadmin → Anyone (HR, TL, STL, IT, Employee, Intern) - Direct, no approval
        user = await buildQuery(query);
      } else if (userRole === 'hr') {
        // HR → STL, TL, Employee, Intern, IT - Direct, no approval
        user = await buildQuery({
          ...query,
          role: { $in: ['subteamlead', 'teamlead', 'employee', 'intern', 'IT'] },
        }).select(commonSelectFields).populate('department', 'name');
      } else if (userRole === 'teamlead') {
        // TL → Self team + HR + Their own TL (only their team members + HR + their TL)
        const currentUser = await User.findById(userId).select('teamLeadId');
        const userTeamLeadId = currentUser?.teamLeadId;
        
        const orConditions = [
          { teamLeadId: userId }, // Direct team members under this TL
          { subTeamLeadId: userId }, // Sub team members under this TL  
          { role: 'hr' }, // HR members
        ];
        
        // Include current user's TL if exists
        if (userTeamLeadId) {
          orConditions.push({ _id: userTeamLeadId }); // Their own TL
        }
        
        user = await User.find({
          $and: [
            query,
            {
              $or: orConditions,
            },
          ],
        }).select(commonSelectFields).populate('department', 'name');
      } else if (userRole === 'subteamlead') {
        // STL → Self team + TL (only their team members + their TL, exclude Admin/Subadmin)
        const currentUser = await User.findById(userId).select('teamLeadId');
        user = await User.find({
          $and: [
            query,
            {
              role: { $nin: ['admin', 'subadmin'] }, // Exclude Admin/Subadmin
            },
            {
              $or: [
                { subTeamLeadId: userId }, // Direct team members under this STL
                { _id: currentUser.teamLeadId }, // Their TL
              ],
            },
          ],
        }).select(commonSelectFields).populate('department', 'name');
        
        // Debug STL filtering
        if (userRole === 'subteamlead') {
          logger.info('🔍 STL FILTERING DEBUG', {
            stlUserId: userId,
            stlTeamLeadId: currentUser.teamLeadId,
            foundUsersCount: user.length,
            foundUserRoles: user.map(u => ({ id: u._id, role: u.role, name: u.firstName + ' ' + u.lastName }))
          });
        }
        
      } else if (userRole === 'employee' || userRole === 'intern') {
        // Employee/Intern → TL + STL (their managers)
        const currentUser = await User.findById(userId).select('teamLeadId subTeamLeadId');
        const allowedUserIds = [
          currentUser.teamLeadId,
          currentUser.subTeamLeadId,
        ].filter(Boolean);

        user = await User.find({
          $and: [
            query,
            {
              _id: { $in: allowedUserIds }, // Their TL and STL
            },
          ],
        }).select(commonSelectFields).populate('department', 'name');
      } else if (userRole === 'IT') {
        // IT → TL + STL (same as employee/intern)
        const currentUser = await User.findById(userId).select('teamLeadId subTeamLeadId');
        const allowedUserIds = [
          currentUser.teamLeadId,
          currentUser.subTeamLeadId,
        ].filter(Boolean);

        user = await User.find({
          $and: [
            query,
            {
              _id: { $in: allowedUserIds }, // Their TL and STL
            },
          ],
        }).select(commonSelectFields).populate('department', 'name');
      } else {
        user = [];
      }

      return {
        status: true,
        statusCode: 200,
        data: user.filter((u) => u.id.toString() !== userId.toString()),
      };
    } catch (error) {
      console.error('Error in getUserByTlId service:', error);
      return {
        status: false,
        statusCode: 500,
        message: 'An unexpected server error occurred.',
      };
    }
  }

  /**
   * Get team details with all fields for TL and SubTL only
   * This API only returns their own team members (no HR, no flag needed)
   * @param {string} userId - The logged-in user's ID
   * @param {string} userRole - The logged-in user's role (must be teamlead or subteamlead)
   * @param {string} userTeam - The logged-in user's team
   * @returns {Promise<Object>} - Response with team members data
   */
  /**
   * Sets `lopCount` (biometric late-in/early-out days beyond the monthly grace)
   * on each user document for the current month.
   */
  async attachBiometricLopCounts(users) {
    if (!Array.isArray(users) || users.length === 0) return;
    const lopCounts = await attendanceService.getBiometricLopCounts(users.map((u) => u._id));
    for (const user of users) {
      user.lopCount = lopCounts.get(user._id.toString())?.lopCount ?? 0;
    }
  }

  async getTeamDetails(userId, userRole, userTeam, filters = {}) {
    try {
      // Only allow TL and SubTL
      if (userRole !== 'teamlead' && userRole !== 'subteamlead') {
        return {
          status: false,
          statusCode: 403,
          message: 'Access denied. Only Team Leads and Sub Team Leads can access this endpoint.',
        };
      }

      const query = { team: userTeam };

      // View Team page: everyone active plus people still on notice (HR
      // approval already marks them "resigned").
      let onNoticeMap = null;
      if (filters?.teamView) {
        onNoticeMap = await teamViewService.getOnNoticeMap();
      }

      // Default behavior: show active employees (probation/onroll)
      // If status filter is passed, narrow down to that status.
      if (filters?.status) {
        query.status = filters.status;
        // Resigned list: only people who have left, not those still on notice.
        if (filters.status === 'resigned' && onNoticeMap) {
          query._id = {
            $nin: [...onNoticeMap.keys()].map((id) => new mongoose.Types.ObjectId(id)),
          };
        }
      } else if (onNoticeMap) {
        query.$and = [
          ...(query.$and || []),
          teamViewService.scopeCondition(
            [...onNoticeMap.keys()].map((id) => new mongoose.Types.ObjectId(id))
          ),
        ];
      } else {
        query.status = { $in: ['probation', 'onroll'] };
      }

      if (filters?.workType) {
        query.workType = filters.workType;
      }

      // Search by employee name (firstName/lastName). Supports "first last" too.
      const rawSearch = (filters?.search || '').trim();
      if (rawSearch) {
        const escaped = rawSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const parts = rawSearch.split(/\s+/).filter(Boolean).slice(0, 2);
        if (parts.length >= 2) {
          const p1 = parts[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const p2 = parts[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          query.$and = [
            ...(query.$and || []),
            {
              $or: [
                { firstName: { $regex: p1, $options: 'i' } },
                { lastName: { $regex: p2, $options: 'i' } },
              ],
            },
            {
              $or: [
                { firstName: { $regex: p2, $options: 'i' } },
                { lastName: { $regex: p1, $options: 'i' } },
              ],
            },
          ];
        } else {
          query.$or = [
            { firstName: { $regex: escaped, $options: 'i' } },
            { lastName: { $regex: escaped, $options: 'i' } },
          ];
        }
      }

      // Select all required fields
      const selectFields =
        '_id firstName lastName email personalEmail role employeeId department phoneNumber alternatePhoneNumber hireDate workType status jobTitle formStatus teamLeadId subTeamLeadId shiftTime shiftEndTime isEmergencyRegularizationAllowed expenseBand employmentType probationStatus probationEndDate noticePeriod';

      let users;

      if (userRole === 'teamlead') {
        // TL → Only their direct team members (no HR, no STL's teams)
        users = await User.find({
          $and: [
            query,
            {
              teamLeadId: userId, // Only direct reports under this TL
            },
          ],
        })
          .select(selectFields)
          .populate('department', 'name')
          .populate('teamLeadId', 'firstName lastName email id')
          .populate('subTeamLeadId', 'firstName lastName email id');
      } else if (userRole === 'subteamlead') {
        // SubTL → Only their direct team members (no HR, no TL)
        users = await User.find({
          $and: [
            query,
            {
              subTeamLeadId: userId, // Only direct reports under this SubTL
            },
          ],
        })
          .select(selectFields)
          .populate('department', 'name')
          .populate('teamLeadId', 'firstName lastName email id')
          .populate('subTeamLeadId', 'firstName lastName email id');
      } else {
        users = [];
      }

      // Filter out the current user
      let filteredUsers = users.filter((u) => u.id.toString() !== userId.toString());

      // Calculate averageRating for each user
      filteredUsers = await Promise.all(
        filteredUsers.map(async (u) => {
          const avgRating = await this.calculateAverageRating(u._id);
          u.averageRating = avgRating;
          return u;
        })
      );
      await this.attachBiometricLopCounts(filteredUsers);
      if (onNoticeMap) teamViewService.attachTeamViewInfo(filteredUsers, onNoticeMap);

      // View Team "Resigned" card: direct reports who have left (people still
      // serving notice are under "On notice" instead).
      let summary;
      if (onNoticeMap) {
        const leadField = userRole === 'teamlead' ? 'teamLeadId' : 'subTeamLeadId';
        const onNoticeIds = [...onNoticeMap.keys()].map((id) => new mongoose.Types.ObjectId(id));
        const resigned = await User.countDocuments({
          team: userTeam,
          [leadField]: userId,
          status: 'resigned',
          _id: { $nin: onNoticeIds },
        });
        summary = { resigned };
      }

      return {
        status: true,
        statusCode: 200,
        data: filteredUsers,
        ...(summary ? { summary } : {}),
      };
    } catch (error) {
      console.error('Error in getTeamDetails service:', error);
      return {
        status: false,
        statusCode: 500,
        message: 'An unexpected server error occurred.',
      };
    }
  }

  /**
   * TL/SubTL: set or update reportee expense band (K1–K4 only). Same logic for first save and edits.
   */
  async upsertReporteeExpenseBand(currentUser, reporteeId, expenseBand) {
    const targetUser = await User.findById(reporteeId);
    if (!targetUser || targetUser.isDeleted) {
      throw new ApiError(httpStatus.NOT_FOUND, 'User not found.');
    }

    const leadId = currentUser.id?.toString?.() ?? String(currentUser.id);
    const isDirectReport =
      targetUser.teamLeadId?.toString() === leadId ||
      targetUser.subTeamLeadId?.toString() === leadId;

    if (!isDirectReport) {
      throw new ApiError(
        httpStatus.FORBIDDEN,
        'You can only set expense band for your direct reportees.'
      );
    }

    if (targetUser.team !== currentUser.team) {
      throw new ApiError(
        httpStatus.FORBIDDEN,
        'You can only set expense band for users in your team.'
      );
    }

    targetUser.expenseBand = expenseBand;
    await targetUser.save();

    return {
      id: targetUser.id,
      expenseBand: targetUser.expenseBand,
    };
  }

  async syncUserFieldsFromProfileSection(user, fieldKey, userDetailsDoc) {
    let userChanged = false;

    if (fieldKey === 'personalInfo') {
      const personalInfo =
        userDetailsDoc.personalInfo?.toObject?.() || userDetailsDoc.personalInfo || {};

      if (personalInfo.firstName) {
        user.firstName = personalInfo.firstName;
        userChanged = true;
      }
      if (personalInfo.lastName) {
        user.lastName = personalInfo.lastName;
        userChanged = true;
      }
      if (personalInfo.email) {
        const email = String(personalInfo.email).toLowerCase().trim();
        const existingUser = await this.getUserByEmail(email);
        if (existingUser && String(existingUser.id) !== String(user._id)) {
          throw new ApiError(
            httpStatus.CONFLICT,
            'Email address is already registered by another user.'
          );
        }
        user.email = email;
        userChanged = true;
      }
      if (personalInfo.phoneNumber !== undefined && personalInfo.phoneNumber !== null) {
        user.phoneNumber = personalInfo.phoneNumber;
        userChanged = true;
      }
      if (personalInfo.dateOfBirth) {
        user.dateOfBirth = new Date(personalInfo.dateOfBirth);
        userChanged = true;
      }
    }

    if (fieldKey === 'addressDetails') {
      const addressDetails =
        userDetailsDoc.addressDetails?.toObject?.() ||
        userDetailsDoc.addressDetails ||
        {};
      const currentAddress = addressDetails.currentAddress || {};

      user.address = {
        street: currentAddress.address || user.address?.street || '',
        city: currentAddress.city || user.address?.city || '',
        state: currentAddress.state || user.address?.state || '',
        zipCode: currentAddress.pincode || user.address?.zipCode || '',
        country: currentAddress.country || user.address?.country || '',
      };
      userChanged = true;
    }

    if (userChanged) {
      await user.save();
    }
  }

  async updateUserProfileSection(userId, fieldKey, sectionData, options = {}) {
    const user = await User.findOne({ _id: userId, isDeleted: { $ne: true } });
    if (!user) {
      throw new ApiError(httpStatus.NOT_FOUND, 'User not found.');
    }

    let userDetailsDoc = null;
    if (user.userDetails) {
      userDetailsDoc = await UserDetails.findById(user.userDetails);
    }

    if (!userDetailsDoc) {
      userDetailsDoc = await UserDetails.create({ [fieldKey]: sectionData });
      user.userDetails = userDetailsDoc._id;
      await user.save();
    } else {
      let mergedData = sectionData;

      if (fieldKey === 'employment') {
        mergedData = sectionData;
      } else if (fieldKey === 'documents') {
        const existing =
          userDetailsDoc.documents?.toObject?.() || userDetailsDoc.documents || {};
        mergedData = { ...existing, ...sectionData };
      } else {
        const existing =
          userDetailsDoc[fieldKey]?.toObject?.() || userDetailsDoc[fieldKey] || {};
        mergedData = _.merge({}, existing, sectionData);
      }

      userDetailsDoc = await UserDetails.findByIdAndUpdate(
        userDetailsDoc._id,
        { $set: { [fieldKey]: mergedData } },
        { new: true }
      );
    }

    if (!userDetailsDoc) {
      throw new ApiError(httpStatus.NOT_FOUND, 'User details not found.');
    }

    await this.syncUserFieldsFromProfileSection(user, fieldKey, userDetailsDoc);

    if (options.markUnderReview && user.formStatus !== 'approved') {
      user.formStatus = 'underReview';
      await user.save();
    }

    return this.getUserByIdForApi(userId);
  }
}

module.exports = new UserService(); // Export an instance

