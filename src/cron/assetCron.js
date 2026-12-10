/**
 * Assets module daily job (PRD · Assets, sections 7, 8 and 10).
 *
 *   - working day 1: V1 "Monthly asset check is open" to everyone holding assets
 *   - working day 5: V2 reminder to people who haven't verified
 *   - working day 6 (window closed): V3 summary to IT Admin, CC Sanjay Meena and
 *     Shivam Chawla, with the department-wise report attached
 *   - Shivam's approvals: reminders on day 1 and day 2, block logged from day 3
 * Every send is logged, so running it twice the same day sends nothing twice.
 * The access block itself is live in the API (no cron needed).
 *
 * Run once a day, e.g. at 10:00 AM:
 *   node src/cron/assetCron.js
 */
const mongoose = require('mongoose');
require('dotenv').config({ path: './.env.production' }); // Make sure in production it is .env.production
const logger = require('../config/logger');
const assetMgmtService = require('../services/assetMgmtService');

async function runAssetCron(now = new Date()) {
  try {
    return await assetMgmtService.runDaily(now);
  } catch (error) {
    logger.error('Error in asset cron:', error);
    return null;
  }
}

async function main() {
  try {
    if (!mongoose.connection.readyState) {
      await mongoose.connect(process.env.MONGO_URI);
      console.log('✅ Connected to MongoDB');
    }
    const summary = await runAssetCron();
    console.log('ℹ Asset cron:', summary);
    await mongoose.disconnect();
    console.log('✅ Disconnected from MongoDB');
  } catch (error) {
    console.error('❌ Error in asset cron:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { runAssetCron };
