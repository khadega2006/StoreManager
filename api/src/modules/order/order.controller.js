import mongoose from "mongoose";
import Order, { TRANSFER_METHODS } from "../../DB/models/order.model.js";
import Product from "../../DB/models/product.model.js";
import User from "../../DB/models/user.model.js";
import Review from "../../DB/models/review.model.js";
import AppError from "../../utils/AppError.js";
import uploadToCloudinary from "../../utils/uploadToCloudinary.js";
import getPublicId from "../../utils/getPublicId.js";
import cloudinary from "../../config/cloudinary.js";
import { restoreStock } from "../../utils/stock.js";

export const createOrder = async (req, res, next) => {
    let reserved = [];

    try {
        const { items, shippingAddress, paymentMethod } = req.body;

        // Merge the same product if it was sent twice
        const quantities = new Map();
        for (const item of items) {
            quantities.set(item.product, (quantities.get(item.product) || 0) + item.quantity);
        }

        // Prices come from the database, never from the client
        const products = await Product.find({ _id: { $in: [...quantities.keys()] } });

        if (products.length !== quantities.size || products.some(p => p.isActive === false)) {
            return next(new AppError("Some products in your cart are no longer available", 400));
        }

        const orderItems = products.map(p => ({
            product: p._id,
            name: p.name,
            price: p.price,
            image: p.image,
            quantity: quantities.get(String(p._id))
        }));

        // Reserve the stock. Each update only matches if there is enough stock (atomic),
        // so two customers can never buy the last piece together.
        for (const item of orderItems) {
            const updated = await Product.findOneAndUpdate(
                { _id: item.product, isActive: { $ne: false }, stock: { $gte: item.quantity } },
                { $inc: { stock: -item.quantity } }
            );

            if (!updated) {
                throw new AppError(
                    `"${item.name}" is out of stock or the quantity you asked for is not available`,
                    400
                );
            }

            reserved.push(item);
        }

        const totalPrice = Math.round(
            orderItems.reduce((sum, i) => sum + i.price * i.quantity, 0) * 100
        ) / 100;

        const order = await Order.create({
            user: req.user._id,
            items: orderItems,
            shippingAddress,
            paymentMethod,
            totalPrice,
            statusHistory: [{ status: "pending", at: new Date() }]
        });

        // The order exists now, so the stock must stay reserved
        reserved = [];

        // Save the address for the next order
        const user = await User.findByIdAndUpdate(
            req.user._id,
            {
                phone: shippingAddress.phone,
                address: {
                    governorate: shippingAddress.governorate,
                    city: shippingAddress.city,
                    street: shippingAddress.street
                }
            },
            { new: true }
        );

        res.status(201).json({
            status: "success",
            message: "Order placed successfully",
            data: order,
            user: user.toSafeObject()
        });

    } catch (error) {
        // Something failed before the order was saved: give the stock back
        if (reserved.length) {
            await restoreStock(reserved).catch((e) =>
                console.error("Could not restore stock:", e.message)
            );
        }
        next(error);
    }
};


// Orders of the logged in user
// Every item also gets "myRating" (0 = the user did not review this product yet)
export const getMyOrders = async (req, res, next) => {
    try {
        const orders = await Order.find({ user: req.user._id }).sort({ createdAt: -1 });

        const reviews = await Review.find({ user: req.user._id }).select("product rating");
        const ratings = new Map(reviews.map(r => [String(r.product), r.rating]));

        const data = orders.map(order => {
            const obj = order.toObject();
            obj.items = obj.items.map(item => ({
                ...item,
                myRating: ratings.get(String(item.product)) || 0
            }));
            return obj;
        });

        res.status(200).json({
            status: "success",
            results: data.length,
            data
        });

    } catch (error) {
        next(error);
    }
};


// Admin: active orders only (delivered ones move to the dashboard)
export const getAllOrders = async (req, res, next) => {
    try {
        const orders = await Order.find({ status: { $ne: "delivered" } })
            .populate("user", "name email")
            .sort({ createdAt: -1 });

        res.status(200).json({
            status: "success",
            results: orders.length,
            data: orders
        });

    } catch (error) {
        next(error);
    }
};


// Admin: delivered orders (dashboard)
export const getDeliveredOrders = async (req, res, next) => {
    try {
        const orders = await Order.find({ status: "delivered" })
            .populate("user", "name email")
            .sort({ updatedAt: -1 });

        res.status(200).json({
            status: "success",
            results: orders.length,
            data: orders
        });

    } catch (error) {
        next(error);
    }
};


// Which status can come after which (an order can never go backwards)
const ALLOWED_TRANSITIONS = {
    pending: ["confirmed", "cancelled"],
    confirmed: ["shipped", "cancelled"],
    shipped: ["delivered", "cancelled"],
    delivered: [],
    cancelled: []
};

// Admin: change the order status

export const updateOrderStatus = async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return next(new AppError("Invalid order id", 400));
        }

        const order = await Order.findById(req.params.id);

        if (!order) {
            return next(new AppError("Order not found", 404));
        }

        const { status } = req.body;

        if (order.status === status) {
            return res.status(200).json({
                status: "success",
                message: "Order status updated",
                data: order
            });
        }

        if (!ALLOWED_TRANSITIONS[order.status].includes(status)) {
            return next(new AppError(`An order that is ${order.status} cannot become ${status}`, 400));
        }

        // Atomic: only matches if nobody changed the status in the meantime
        const updated = await Order.findOneAndUpdate(
            { _id: order._id, status: order.status },
            { status, $push: { statusHistory: { status, at: new Date() } } },
            { new: true }
        );

        if (!updated) {
            return next(new AppError("The order was just changed by someone else, please refresh", 409));
        }

        if (status === "cancelled") {
            await restoreStock(updated.items);
        }

        res.status(200).json({
            status: "success",
            message: "Order status updated",
            data: updated
        });

    } catch (error) {
        next(error);
    }
};


// The user uploads (or replaces) the screenshot of his transfer
export const uploadPaymentProof = async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return next(new AppError("Invalid order id", 400));
        }

        // Only his own order
        const order = await Order.findOne({ _id: req.params.id, user: req.user._id });

        if (!order) {
            return next(new AppError("Order not found", 404));
        }

        if (!TRANSFER_METHODS.includes(order.paymentMethod)) {
            return next(new AppError("This order is not paid by transfer", 400));
        }

        if (order.status !== "pending") {
            return next(new AppError("The payment screenshot can only be sent while the order is pending", 400));
        }

        if (!req.file) {
            return next(new AppError("Please choose an image", 400));
        }

        const result = await uploadToCloudinary(req.file.buffer, {
            folder: "store-payment-proofs",
            transformation: [{ width: 1600, height: 1600, crop: "limit" }]
        });

        // Replacing an old screenshot: delete it from Cloudinary
        if (order.paymentProof) {
            const publicId = getPublicId(order.paymentProof);

            if (publicId) {
                try {
                    await cloudinary.uploader.destroy(publicId);
                } catch (error) {
                    console.error("Could not delete the old payment screenshot:", error.message);
                }
            }
        }

        order.paymentProof = result.secure_url;
        await order.save();

        res.status(200).json({
            status: "success",
            message: "Payment screenshot uploaded",
            data: { paymentProof: order.paymentProof }
        });

    } catch (error) {
        next(error);
    }
};


// The user can cancel his own order only within 24 hours, and only before it is shipped
const CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;
const CANCELLABLE_STATUSES = ["pending", "confirmed"];

export const cancelOrder = async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return next(new AppError("Invalid order id", 400));
        }

        const cutoff = new Date(Date.now() - CANCEL_WINDOW_MS);

        // One atomic update: it only matches if ALL the rules are true
        const order = await Order.findOneAndUpdate(
            {
                _id: req.params.id,
                user: req.user._id,
                status: { $in: CANCELLABLE_STATUSES },
                createdAt: { $gte: cutoff }
            },
            {
                status: "cancelled",
                $push: { statusHistory: { status: "cancelled", at: new Date() } }
            },
            { new: true }
        );

        if (order) {
            // Give the pieces back to the stock (runs once, because the update above is atomic)
            await restoreStock(order.items);

            return res.status(200).json({
                status: "success",
                message: "Order cancelled",
                data: order
            });
        }

        // It did not match: find out why, to send a clear message
        const existing = await Order.findOne({ _id: req.params.id, user: req.user._id });

        if (!existing) {
            return next(new AppError("Order not found", 404));
        }

        if (existing.status === "cancelled") {
            return next(new AppError("This order is already cancelled", 400));
        }

        if (!CANCELLABLE_STATUSES.includes(existing.status)) {
            return next(new AppError(`This order can no longer be cancelled because it is ${existing.status}`, 400));
        }

        return next(new AppError("Orders can only be cancelled within 24 hours of placing them", 400));

    } catch (error) {
        next(error);
    }
};