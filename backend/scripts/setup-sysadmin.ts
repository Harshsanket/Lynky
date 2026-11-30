import "dotenv/config";
import { parseArgs } from "node:util";
import mongoose from "mongoose";
import { connectDatabase } from "../database/index.database.js";
import { AdminAuthError, provisionSysadmin } from "../service/admin-auth.service.js";

try {
  const { values } = parseArgs({ options: { username: { type: "string" }, origin: { type: "string" } } });
  if (!values.username || !values.origin) {
    throw new AdminAuthError("Usage: npm run sysadmin:setup -- --username sysuser --origin https://your-frontend-host", 400);
  }
  await connectDatabase();
  const token = await provisionSysadmin(values.username, values.origin);
  console.log(`Open ${values.origin}/sysadmin/setup and enter this one-time token within 15 minutes.`);
  console.log(token);
} catch (error) {
  console.error(error instanceof AdminAuthError ? error.message : "Unable to provision Sysadmin.");
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
