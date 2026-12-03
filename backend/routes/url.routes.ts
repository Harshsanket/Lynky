import { Router } from "express";
import { createShortUrlController } from "../controller/url.controller.js";
import { requireFrontendWebRequest, verifyWebCreate } from "../middleware/web-create.middleware.js";

const router = Router();

// Public URL shortening used by the frontend home page.
router.post(
  "/urls",
  requireFrontendWebRequest,
  verifyWebCreate,
  createShortUrlController
);

export default router;
