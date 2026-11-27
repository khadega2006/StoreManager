import Product from "../DB/models/product.model.js";

// Gives the quantities back to the stock (used when an order fails or is cancelled)
export const restoreStock = (items) => {
    if (!items.length) return Promise.resolve();

    return Product.bulkWrite(
        items.map((i) => ({
            updateOne: {
                filter: { _id: i.product },
                update: { $inc: { stock: i.quantity } }
            }
        }))
    );
};