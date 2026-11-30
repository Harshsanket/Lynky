import { Router } from "express";
import { mcpMethodNotAllowedController, mcpPostController } from "../controller/mcp.controller.js";
import { apiKeyAuthMiddleware } from "../middleware/api-key-auth.middleware.js";

const router = Router();

router.post("/", apiKeyAuthMiddleware, mcpPostController);
router.get("/", mcpMethodNotAllowedController);
router.delete("/", mcpMethodNotAllowedController);

export default router;
