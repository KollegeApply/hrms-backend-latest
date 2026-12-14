const Candidate = require('../models/candidateModel');
const UserDetails = require('../models/userDetailsModel');
const { generateCIFToken, cleanEmptyFields } = require('../utility/common');
const _ = require('lodash');
const jwt = require('jsonwebtoken');
const User = require('../models/userModel');
const aiService = require('./aiService');
const logger = require('../config/logger');
const httpStatus = require('http-status-codes');
const ApiError = require('../utility/ApiError');
const cifFlow = require('./cifFlowService');
const cifRules = require('../utility/cifRules');

/**
 * Follow-up answers hidden by an earlier "No" (UAN when there's no PF
 * account, relation / medical / conviction / court details) are removed.
 */
const dropHiddenAnswers = (details, ctx) => {
  cifRules.hiddenAnswerPaths(details, ctx).forEach((path) => _.unset(details, path));
  return details;
};


const cleanDataForUpdate = (data) => {
  const cleanData = JSON.parse(JSON.stringify(data));
  delete cleanData._id;
  
  const nestedFields = ['personalInfo', 'addressDetails', 'educationDetails', 'medicalInfo', 'backgroundInfo', 'bankDetails', 'documents'];
  nestedFields.forEach(field => {
    if (cleanData[field] && cleanData[field]._id) {
      delete cleanData[field]._id;
    }
  });
  
  return cleanData;
};

class CandidateService {
  async createCandidate(data, userId) {
    try {
      const candidate = await Candidate.create({
        ...data,
        // ESIC Required only for the Employment Types that have ESIC (Full time, Intern)
        esicRequired: !!data.esicRequired && cifRules.esicAllowedFor(data.employeeStatus),
        pointOfContact: userId,
      });
      return {
        candidate,
        token: generateCIFToken(data.personalEmail),
      };
    } catch (error) {
      throw error;
    }
  }

  async getCandidates({ page = 1, limit = 10, status, search, includeUserDetails = false }, team) {
    const query = { isDeleted: false };

    if (status) {
      // Handle both 'resent' and 'resended' for backward compatibility with old records
      if (status === 'resent') {
        query.status = { $in: ['resent', 'resended'] };
      } else {
        query.status = status;
      }
    }

    if (search) {
      const searchTerm = search.trim();
      const regex = new RegExp(searchTerm, 'i');
      
      const searchFilters = [
        { firstName: regex },
        { lastName: regex },
        { personalEmail: regex },
        { phoneNumber: regex }
      ];
      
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
      
      query.$or = searchFilters;
    }

    const teamUsers = await User.find({ team }, '_id');
    const teamUserIds = teamUsers.map(user => user._id);

    query.pointOfContact = { $in: teamUserIds };

    const pageInt = parseInt(page);
    const limitInt = parseInt(limit);
    const skip = (pageInt - 1) * limitInt;

    // The list doesn't need the History or the per-item review
    let candidateQuery = Candidate.find(query)
      .select('-history -review.items -review.flagged -review.changed -review.snapshot -review.hrEdited')
      .populate('pointOfContact', 'firstName lastName email team')
      .populate('department', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitInt);
    
    if (includeUserDetails) {
      candidateQuery = candidateQuery.populate('userDetails');
    }

    const [candidates, total] = await Promise.all([
      candidateQuery,
      Candidate.countDocuments(query),
    ]);

    // Transform 'resended' status to 'resent' in response
    const transformedCandidates = candidates.map(candidate => {
      if (candidate.status === 'resended') {
        candidate.status = 'resent';
      }
      return candidate;
    });

    return {
      candidates: transformedCandidates,
      total,
      page: pageInt,
      pageSize: limitInt,
      totalPages: Math.ceil(total / limitInt),
    };
  }



  async saveDraft(email, data) {
    const user = await User.findOne({ email: email, isDeleted: false });
    let candidate;

    if (user) {
      candidate = await User
        .findOne({ email: email, isDeleted: false });
    } else {
      candidate = await Candidate.findOne({ personalEmail: email, isDeleted: false, status: { $ne: 'backout' } });
    }
    if (!candidate) {
      throw new Error('Candidate not found');
    }

    const cleanedData = cleanEmptyFields(data);
    const ruleCtx = cifFlow.ruleContext(candidate);

    if (candidate.userDetails) {
      const existingDetails = await UserDetails.findById(candidate.userDetails);
      if (!existingDetails) {
        const newUserDetails = await UserDetails.create(dropHiddenAnswers(cleanedData, ruleCtx));
        candidate.userDetails = newUserDetails._id;
      } else {
        const mergedData = dropHiddenAnswers(_.merge(existingDetails.toObject(), cleanedData), ruleCtx);
        const cleanMergedData = cleanDataForUpdate(mergedData);
        
        await UserDetails.findByIdAndUpdate(candidate.userDetails, cleanMergedData);
      }
    } else {
      const userDetails = await UserDetails.create(cleanedData);
      candidate.userDetails = userDetails._id;
    }

    // Link UserDetails reference to the Candidate collection document as well
    if (user) {
      await Candidate.findOneAndUpdate(
        { personalEmail: email, isDeleted: false },
        { userDetails: candidate.userDetails }
      );
    }
    const isPendingOrDraft = (value) => value === 'pending' || value === 'draft';

    if (
      isPendingOrDraft(candidate?.status) ||
      isPendingOrDraft(candidate?.formStatus)
    ) {
      if (isPendingOrDraft(candidate?.status)) {
        candidate.status = 'draft';
      }
      if (isPendingOrDraft(candidate?.formStatus)) {
        candidate.formStatus = 'draft';
      }
    }
    // Older "resent" / "redraft" records: same as a draft with changes requested
    if (!user && (candidate.status === 'resent' || candidate.status === 'redraft')) {
      candidate.status = 'draft';
      candidate.review.changesRequested = true;
    }

    await candidate.save();

    return Candidate.findOne({ personalEmail: email, isDeleted: false }).populate('userDetails');
  }


async finalSubmit(email, data) {
  const user = await User.findOne({ email: email, isDeleted: false });
  let candidate;
  let existingUser = false;

  if (user) {
    candidate = user;
    existingUser = true;
  } else {
    candidate = await Candidate.findOne({ personalEmail: email, isDeleted: false, status: { $ne: 'backout' } });
  }

    if (!candidate) throw new Error('Candidate not found');
    if (!candidate.userDetails) throw new Error('UserDetails not found');

    // What's required (Form 11 included) is checked with the Employment Type
    // rules in the controller before this runs.


    if (candidate.status === "backout") {
      throw new Error('Candidate has already backed out.');
    }

    let newStatus;
    if (
      candidate.status === "pending" ||
      candidate.status === "draft" ||
      candidate.formStatus === "pending" ||
      candidate.formStatus === "draft" ||
      candidate.formStatus === "reminder_sent"
    ) {
      newStatus = "submitted";
    } else {
      newStatus = "resubmitted";
    }
    // A candidate's form goes back to Submitted every time, first or after changes
    if (!existingUser) newStatus = "submitted";


    const cleanData = cleanDataForUpdate(data);

    const updatedUserDetails = await UserDetails.findByIdAndUpdate(
      candidate.userDetails,
      cleanData,
      { new: true }
    );

    if (existingUser) {
      await User.findByIdAndUpdate(candidate._id, {
        formStatus: newStatus,
        dateOfBirth: updatedUserDetails?.personalInfo?.dateOfBirth || null
      });
      // Link UserDetails reference to the Candidate collection document as well
      await Candidate.findOneAndUpdate(
        { personalEmail: email, isDeleted: false },
        { userDetails: updatedUserDetails._id }
      );
    } else {
      await Candidate.findByIdAndUpdate(candidate._id, { status: newStatus });
    }

    return await Candidate.findById(candidate._id)
      .populate('pointOfContact', 'firstName lastName email team');
}



  async editCandidate(id, data) {
    const candidate = await Candidate.findById(id);
    if (!candidate) throw new Error('Candidate not found');
    if (!candidate.userDetails) throw new Error('UserDetails not found');
    if (data?.isApproved) {
      status = "approved";
    } else {
      status = "underReview";
    }
    
    const cleanData = cleanDataForUpdate(data);
    
    await UserDetails.findByIdAndUpdate(candidate.userDetails, { ...cleanData, status: status }, { new: true });
    return await Candidate.findOne({ personalEmail: email, isDeleted: false }).populate('userDetails');
  }

  async reviewUpdateCandidate(candidateId, updateData) {
    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      throw new Error('Candidate not found');
    }

    const updatedUserDetails = await UserDetails.findByIdAndUpdate(
    candidate.userDetails, 
    updateData,            
    { new: true, upsert: true } 
  );


    candidate.status = 'underReview';
    candidate.userDetails = updatedUserDetails._id;
    await candidate.save();

    return candidate;
  };

  async approveCandidate(candidateId) {
    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      throw new ApiError(httpStatus.NOT_FOUND, 'Candidate not found');
    }

    candidate.status = 'approved';
    await candidate.save();

    return candidate;
  };

  async requestDevice(candidateId, requestData, user) {
    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      throw new ApiError(httpStatus.NOT_FOUND, 'Candidate not found');
    }

    if (!['approved', 'completed'].includes(candidate.status)) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'BYOD / BYOV can be requested only after approval.');
    }
    if (!requestData?.byod && !requestData?.byov) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Tick at least one: BYOD or BYOV.');
    }
    // A request can be sent again; the date of the last one is kept
    const requests = { byod: false, byov: false };
    const now = new Date();
    if (requestData.byod) {
      candidate.requestsSent.byod = true;
      candidate.requestsSent.byodAt = now;
      requests.byod = true;
    }
    if (requestData.byov) {
      candidate.requestsSent.byov = true;
      candidate.requestsSent.byovAt = now;
      requests.byov = true;
    }
    const names = [requests.byod && 'BYOD', requests.byov && 'BYOV'].filter(Boolean).join(' and ');
    cifFlow.log(candidate, 'deviceRequested', `${names} requested by ${cifFlow.actorName(user)}`, user);
    await candidate.save();
    return { candidate, requests };
  };
}

module.exports = new CandidateService();
