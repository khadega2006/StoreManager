import express from "express";
import cors from "cors";
import helmet from "helmet";
import connectDB from "./DB/connection.js";
import indexRoutes from "./index.routes.js";
import globalErrorHandler from "./middleware/globalErrorHandler.js";
import { seedAdmin } from "./services/seed.service.js";

const bootstrap = async (PORT) => {
    if (!process.env.JWT_SECRET) {
        console.error("JWT_SECRET is missing in .env");
        process.exit(1);
    }

    const app = express();

    // Needed when the API is behind a proxy (Render / Railway / ...), otherwise the
    // login limiter sees ONE ip for all users. Set it to the number of proxies in front of the API.
    app.set("trust proxy", 1);

    app.use(helmet());

    // Only your own frontend can call the API from a browser
    app.use(cors({
        origin: (process.env.CORS_ORIGINS || "http://localhost:4200")
            .split(",")
            .map((o) => o.trim())
    }));

    app.use(express.json({ limit: "100kb" }));

    await connectDB();
    await seedAdmin();

    app.use("/api", indexRoutes);

    app.get("/", (req, res) => {
        res.status(200).json({
            message: "Store Manager API is Running"
        });
    });

    // Global Error Handler
    app.use(globalErrorHandler);

    app.listen(PORT, () => {
        console.log(`Server is running on port ${PORT}`);
    });
};

export default bootstrap;