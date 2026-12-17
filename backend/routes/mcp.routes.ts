import { Router } from "express";
import { mcpMethodNotAllowedController, mcpPostController } from "../controller/mcp.controller.js";
import { apiKeyAuthMiddleware } from "../middleware/api-key-auth.middleware.js";
import { databaseConnectionMiddleware } from "../middleware/database.middleware.js";

const router = Router();

router.post("/", databaseConnectionMiddleware, apiKeyAuthMiddleware, mcpPostController);
router.get("/", mcpMethodNotAllowedController);
router.delete("/", mcpMethodNotAllowedController);

export default router;
