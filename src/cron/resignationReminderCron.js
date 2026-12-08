/**
 * Resignation approver reminders (PRD Module 3).
 *
 * For every resignation waiting for the TL or HR:
 *   - working day 4: E2 "Reminder: [Employee]'s resignation is waiting for you"
 *   - working day 5 (deadline day): E3 "Action needed today"
 *   - after the deadline: the access block is logged on the request
 *     (Meetings, Tickets and Expenses are blocked live by the API; no email).
 * Each reminder is saved on the request, so running it again the same day
 * sends nothing twice.
 *
 * Run once a day, e.g. at 10:00 AM:
 *   node src/cron/resignationReminderCron.js
 */
const mongoose = require('mongoose');
const logger = require('../config/logger');
require('dotenv').config({ path: './.env.production' }); // Make sure in production it is .env.production

const resignationService = require('../services/resignationService');

async function sendResignationReminders() {
  try {
    return await resignationService.runReminders(new Date());
  } catch (error) {
    logger.error('Error in sendResignationReminders:', error);
    return null;
  }
}

async function main() {
  try {
    if (!mongoose.connection.readyState) {
      await mongoose.connect(process.env.MONGO_URI, {
        useNewUrlParser: true,
        useUnifiedTopology: true,
      });
      console.log('✅ Connected to MongoDB');
    }

    const summary = await sendResignationReminders();
    console.log('ℹ Resignation reminders:', summary);

    await mongoose.disconnect();
    console.log('✅ Disconnected from MongoDB');
  } catch (error) {
    console.error('❌ Error in resignation reminder cron:', error);
    process.exit(1);
  }
}

// Run if called directly
if (require.main === module) {
  main();
}

module.exports = { sendResignationReminders };
