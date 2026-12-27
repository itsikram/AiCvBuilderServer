import { Router } from "express";
import * as reviewsController from "../controllers/reviews.controller.js";
import { authenticate } from "../middleware/auth.middleware.js";
import { reviewLimiter } from "../middleware/rateLimit.middleware.js";

const router = Router();

router.get("/", reviewsController.listPublicReviews);
router.get("/mine", authenticate, reviewsController.getMyReview);
router.put("/mine", authenticate, reviewLimiter, reviewsController.saveMyReview);
router.delete("/mine", authenticate, reviewsController.deleteMyReview);

export default router;
