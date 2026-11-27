import { Router } from "express";
import rateLimit from "express-rate-limit";
import { register, login, getMe } from "./auth.controller.js";
import validate from "../../middleware/validation.middleware.js";
import { registerSchema, loginSchema } from "./auth.validation.js";
import { authenticate } from "../../middleware/auth.middleware.js";
import loginLimiter from "../../middleware/loginLimiter.js";

const router = Router();

// Stops bots from creating thousands of accounts
const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many accounts created from this device. Please try again later."
    }
});

router.post("/register", registerLimiter, validate(registerSchema), register);

router.post("/login", loginLimiter, validate(loginSchema), login);

router.get("/me", authenticate, getMe);

export default router;