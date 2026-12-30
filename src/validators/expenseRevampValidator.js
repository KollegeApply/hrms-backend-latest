const Joi = require('joi');
const {
  EXPENSE_TYPES_CREATE,
  TRAVEL_SUBCATEGORIES,
  FOOD_SUBCATEGORIES,
  MISCELLANEOUS_SUBCATEGORIES,
  TRIP_CONTEXT_VALUES,
  TRIP_LEG_VALUES,
  TRIP_ORIGIN_VALUES,
  FLIGHT_MIN_DISTANCE_KM,
  FLIGHT_MIN_TRAVEL_HOURS,
} = require('../utility/expensePolicyConstants');

const id = Joi.string().hex().length(24);
const text = (max) => Joi.string().trim().max(max).empty('');
const number = (max) => Joi.number().min(0).max(max).empty('');

/** The service keeps only the fields that belong to the chosen type. */
const lineFields = {
  type: Joi.string().valid(...EXPENSE_TYPES_CREATE).required(),
  subCategory: text(120)
    .when('type', { is: 'Travel', then: Joi.valid(...TRAVEL_SUBCATEGORIES).required() })
    .when('type', { is: 'Food', then: Joi.valid(...FOOD_SUBCATEGORIES).required() })
    .when('type', { is: 'Miscellaneous', then: Joi.valid(...MISCELLANEOUS_SUBCATEGORIES).required() })
    .when('type', { is: Joi.valid('Mobile Bill', 'Technical Tools', 'Team Lunch').required(), then: Joi.strip() })
    .messages({ 'any.required': 'Choose a sub-category.', 'any.only': 'Choose a valid sub-category.' }),
  amount: Joi.number().positive().max(10000000).empty('').messages({ 'number.positive': 'Amount must be greater than 0.' }),
  name: text(100),
  purpose: text(500),
  // Travel
  tripContext: text(60).valid(...TRIP_CONTEXT_VALUES).default(TRIP_CONTEXT_VALUES[0]),
  tripLeg: text(20).valid(...TRIP_LEG_VALUES).default('Outbound'),
  tripOrigin: text(20).valid(...TRIP_ORIGIN_VALUES).default('Office'),
  tripReturnTo: text(20).valid(...TRIP_ORIGIN_VALUES).default('Office'),
  tripOriginDetail: text(200),
  destination: text(300),
  travelMiscDescription: text(200),
  distanceKm: number(20000),
  // Miscellaneous
  travelTimeHours: number(500),
  cityTier: text(20).valid('Metro', 'Non-Metro'),
  clientName: text(100),
  clientPocName: text(100),
  clientPocDesignation: text(100),
  miscOthersDescription: text(300),
  attendeeUserIds: Joi.array().items(id).max(200).unique().default([]),
  // Without a CRM meeting only: a meeting line takes these from the meeting.
  expenseCategory: text(10).valid('sales', 'normal').default('sales'),
  kappId: text(50),
  instituteName: text(200),
  date: Joi.date().iso().empty(''),
};

const isTravel = (v) => v.type === 'Travel';
const isMisc = (...subs) => (v) => v.type === 'Miscellaneous' && subs.includes(v.subCategory);
const isVehicle = (v) => isTravel(v) && ['2 Wheeler', '4 Wheeler'].includes(v.subCategory);

/** Details each kind of expense must carry — the same set as the Add Expense form. */
const REQUIRED_DETAILS = [
  [isVehicle, (v) => v.distanceKm > 0, 'Enter the distance in km for a personal vehicle.'],
  [(v) => isTravel(v) && v.subCategory === 'Misc', (v) => v.travelMiscDescription, 'Describe this travel expense.'],
  [(v) => isTravel(v) && v.tripLeg === 'Inter-client', (v) => v.tripOriginDetail, 'Enter the client site the trip started from.'],
  [(v) => isTravel(v) && v.tripLeg === 'Outbound' && v.tripOrigin === 'Other', (v) => v.tripOriginDetail, 'Enter the actual starting point of the trip.'],
  [(v) => isTravel(v) && v.tripLeg === 'Return' && v.tripReturnTo === 'Other', (v) => v.tripOriginDetail, 'Enter where the return trip actually ended.'],
  [isTravel, (v) => v.destination, 'Enter the destination (client site).'],
  [isMisc('Hotel Accommodation'), (v) => v.cityTier, 'Choose the city tier (Metro or Non-Metro).'],
  [isMisc('Flight'), (v) => v.distanceKm !== undefined && v.travelTimeHours !== undefined, 'Enter the distance and travel time of the flight.'],
  [isMisc('Flight'), (v) => v.distanceKm > FLIGHT_MIN_DISTANCE_KM || v.travelTimeHours > FLIGHT_MIN_TRAVEL_HOURS,
    `Air travel is allowed only above ${FLIGHT_MIN_DISTANCE_KM} km or ${FLIGHT_MIN_TRAVEL_HOURS} hours of travel time.`],
  [isMisc('Client Lunch'), (v) => v.clientName, 'Enter the client name.'],
  [isMisc('Client Gifting', 'Client Lunch'), (v) => v.clientPocName, 'Enter the POC name.'],
  [isMisc('Client Gifting', 'Client Lunch'), (v) => v.clientPocDesignation, 'Enter the POC designation.'],
  [isMisc('Others'), (v) => v.miscOthersDescription, 'Describe this expense.'],
  [(v) => v.type === 'Team Lunch', (v) => v.attendeeUserIds.length > 0, 'Add at least one attendee for a Team Lunch.'],
  // Vehicle travel and Team Lunch amounts are worked out by the server.
  [(v) => !isVehicle(v) && v.type !== 'Team Lunch', (v) => v.amount, 'Enter an amount.'],
];
function requireDetails(value, helpers) {
  const missing = REQUIRED_DETAILS.find(([applies, present]) => applies(value) && !present(value));
  return missing ? helpers.message({ custom: missing[2] }) : value;
}

const createLine = Joi.object({
  ...lineFields,
  crmMeetingId: text(40),
  meetingDate: Joi.date().iso().empty(''),
}).custom(requireDetails);

const updateLine = Joi.object({
  ...lineFields,
  /** Attachment paths to drop. */
  removeAttachments: Joi.array().items(Joi.string().max(500)).max(20).default([]),
}).custom(requireDetails);

const submitLines = Joi.object({ ids: Joi.array().items(id).min(1).max(200).required() });

const decision = Joi.object({
  action: Joi.string().valid('approve', 'reject', 'send-back').required(),
  approvedAmount: Joi.number().positive().when('action', { is: 'approve', otherwise: Joi.strip() })
    .messages({ 'number.positive': 'Approved amount must be greater than 0. Use Reject to disallow the whole claim.' }),
  remark: text(500).when('action', {
    is: Joi.valid('reject', 'send-back'),
    then: Joi.required().messages({ 'any.required': 'A reason is required.' }),
  }),
  /** Status the approver was looking at — a claim that moved on is not actioned twice. */
  expectedStatus: text(40),
});

const period = Joi.object({
  month: Joi.number().integer().min(1).max(12),
  year: Joi.number().integer().min(2020).max(2100),
  scope: Joi.string().valid('am', 'tl', 'zonal', 'ceo').default('am'),
  userId: id,
}).and('month', 'year');

const idParam = Joi.object({ id: id.required() });

const options = { abortEarly: true, stripUnknown: true };
module.exports = {
  createLine: createLine.options(options),
  updateLine: updateLine.options(options),
  submitLines: submitLines.options(options),
  decision: decision.options(options),
  period: period.options(options),
  idParam: idParam.options(options),
};
