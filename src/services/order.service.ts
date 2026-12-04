import Order from '../models/Order';
import Client from '../models/Client';
import Proforma from '../models/Proforma';
import { IOrder, PaginationOptions, PaymentMethod } from '../types';

export interface PaymentDetails {
    method?: PaymentMethod;
    reference?: string;
    note?: string;
    paidAt?: Date | string;
}

/**
 * Order Service
 * Handles order business logic
 */

/**
 * Create a new order
 */
export const createOrder = async (
    organizationId: string,
    orderData: any,
    userId: string
): Promise<IOrder> => {
    // Generate order number
    const orderNumber = await (Order as any).generateOrderNumber(organizationId);

    // Validate style if provided
    if (orderData.styleId) {
        const style = await require('./style.service').default.getStyleById(orderData.styleId, organizationId);
        if (!style) {
            throw new Error('Valid style is required');
        }
    }

    const { paymentMethod, paymentReference, payments: _ignored, proformaId, ...rest } = orderData || {};

    // Converting a pro forma: make sure it belongs to this org and hasn't been used
    if (proformaId) {
        const proforma = await Proforma.findOne({ _id: proformaId, organizationId });
        if (!proforma) {
            throw new Error('Pro forma not found');
        }
        if (proforma.convertedOrderId) {
            throw new Error('This pro forma has already been converted to an order');
        }
    }

    const order = new Order({
        ...rest,
        orderNumber,
        organizationId,
        createdBy: userId,
    });

    // Log any deposit taken at creation as the first payment in the ledger
    const deposit = Number(rest.amountPaid) || 0;
    if (deposit > 0) {
        order.payments = [
            {
                amount: deposit,
                method: paymentMethod || PaymentMethod.OTHER,
                reference: paymentReference || undefined,
                note: 'Deposit at order creation',
                paidAt: new Date(),
                recordedBy: userId,
            } as any,
        ];
    }

    if (proformaId) order.proformaId = proformaId;

    await order.save();

    if (proformaId) {
        // Claim the pro forma atomically so two concurrent conversions can't both succeed
        const claimed = await Proforma.updateOne(
            { _id: proformaId, organizationId, convertedOrderId: null },
            { $set: { convertedOrderId: order._id, convertedAt: new Date() } }
        );
        if (claimed.modifiedCount === 0) {
            await Order.deleteOne({ _id: order._id });
            throw new Error('This pro forma has already been converted to an order');
        }
    }

    return order;
};

/**
 * Get all orders in an organization
 */
export const getOrders = async (
    organizationId: string | undefined,
    options: PaginationOptions,
    filters: any = {}
): Promise<{ orders: IOrder[]; total: number }> => {
    const query: any = organizationId ? { organizationId } : {};
    
    // Apply filters
    if (filters.clientId) query.clientId = filters.clientId;
    if (filters.status) query.status = filters.status;
    if (filters.paymentStatus) query.paymentStatus = filters.paymentStatus;
    if (filters.orderNumber) query.orderNumber = { $regex: filters.orderNumber, $options: 'i' };
    if (filters.assignedToId) query.assignedToId = filters.assignedToId;

    if (filters.search && String(filters.search).trim()) {
        const regex = new RegExp(String(filters.search).trim(), 'i');
        const clientFilter: any = organizationId
            ? { organizationId, $or: [{ name: regex }, { phone: regex }] }
            : { $or: [{ name: regex }, { phone: regex }] };
        const matchingClients = await Client.find(clientFilter).select('_id').lean();
        const clientIds = matchingClients.map((c: any) => c._id);

        const orConditions: any[] = [
            { orderNumber: regex },
            { title: regex },
            { 'items.name': regex },
            { notes: regex },
            { styleNotes: regex },
            { clothSize: regex },
        ];
        if (clientIds.length > 0) {
            orConditions.push({ clientId: { $in: clientIds } });
        }
        query.$or = orConditions;
    }
    
    // Maintain backward compatibility: Only paginate if explicitly requested
    const shouldPaginate = !!(filters.page && filters.limit);
    
    let ordersQuery = Order.find(query)
        .populate('client', 'name phone email photoUrl')
        .populate('style')
        .sort({ createdAt: -1 });

    if (shouldPaginate) {
        ordersQuery = ordersQuery.skip(options.skip).limit(options.limit);
    }

    const [orders, total] = await Promise.all([
        ordersQuery,
        Order.countDocuments(query),
    ]);

    return { orders, total };
};


/**
 * Get order by ID
 */
export const getOrderById = async (id: string, organizationId: string | undefined): Promise<IOrder> => {
    const query: any = { _id: id };
    if (organizationId) query.organizationId = organizationId;

    const order = await Order.findOne(query)
        .populate('client', 'name phone email photoUrl')
        .populate('style');

    if (!order) {
        throw new Error('Order not found');
    }

    return order;
};

/**
 * Update order
 */
export const updateOrder = async (
    id: string,
    organizationId: string,
    updateData: any
): Promise<IOrder> => {
    // Validate style if provided
    if (updateData.styleId) {
        const style = await require('./style.service').default.getStyleById(updateData.styleId, organizationId);
        if (!style) {
            throw new Error('Valid style is required');
        }
    }

    const query: any = { _id: id };
    if (organizationId) query.organizationId = organizationId;

    // The payment ledger is only changed through recordPayment / deletePayment
    const { payments: _payments, paymentMethod: _m, paymentReference: _r, ...safeUpdate } = updateData || {};

    const order = await Order.findOne(query);

    if (!order) {
        throw new Error('Order not found');
    }

    // save() (rather than findOneAndUpdate) so the pre-save hook keeps
    // paymentStatus in step with amount / amountPaid
    order.set(safeUpdate);
    await order.save();

    return order;
};

/**
 * Update order status
 */
export const updateOrderStatus = async (
    id: string,
    organizationId: string,
    status: string
): Promise<IOrder> => {
    const query: any = { _id: id };
    if (organizationId) query.organizationId = organizationId;

    const order = await Order.findOneAndUpdate(
        query,
        { $set: { status } },
        { new: true }
    );

    if (!order) {
        throw new Error('Order not found');
    }

    // Trigger notification
    try {
        const notificationService = require('./notification.service').default;
        await notificationService.sendToUser(order.createdBy, {
            title: 'Order Status Updated',
            message: `Order #${order.orderNumber} is now ${status}.`,
            type: 'ORDER_STATUS_UPDATED',
            data: { orderId: order._id.toString(), status },
        });
    } catch (error) {
        console.error('Failed to send status update notification', error);
    }

    return order;
};

/**
 * Record payment for an order
 */
export const recordPayment = async (
    id: string,
    organizationId: string | undefined,
    amount: number,
    details: PaymentDetails = {},
    userId?: string
): Promise<IOrder> => {
    const query: any = { _id: id };
    if (organizationId) query.organizationId = organizationId;

    const order = await Order.findOne(query);

    if (!order) {
        throw new Error('Order not found');
    }

    if (!(amount > 0)) {
        throw new Error('Payment amount must be greater than zero');
    }

    // Check if payment exceeds total (small epsilon for float rounding)
    if (order.amountPaid + amount > order.amount + 0.001) {
        throw new Error('Payment amount exceeds total order amount');
    }

    order.amountPaid += amount;
    order.payments = order.payments || [];
    order.payments.push({
        amount,
        method: details.method || PaymentMethod.OTHER,
        reference: details.reference?.trim() || undefined,
        note: details.note?.trim() || undefined,
        paidAt: details.paidAt ? new Date(details.paidAt) : new Date(),
        recordedBy: userId,
    } as any);
    await order.save();

    // Trigger notification
    try {
        const notificationService = require('./notification.service').default;
        await notificationService.sendToUser(order.createdBy, {
            title: 'Payment Received',
            message: `A payment of ${amount} has been recorded for Order #${order.orderNumber}.`,
            type: 'PAYMENT_RECEIVED',
            data: { orderId: order._id.toString(), amount },
        });
    } catch (error) {
        console.error('Failed to send payment notification', error);
    }

    return order;
};

/**
 * Remove a recorded payment (e.g. entered by mistake)
 */
export const deletePayment = async (
    id: string,
    organizationId: string | undefined,
    paymentId: string
): Promise<IOrder> => {
    const query: any = { _id: id };
    if (organizationId) query.organizationId = organizationId;

    const order = await Order.findOne(query);

    if (!order) {
        throw new Error('Order not found');
    }

    const payment = (order.payments || []).find((p: any) => p._id === paymentId);
    if (!payment) {
        throw new Error('Payment not found');
    }

    order.payments = (order.payments || []).filter((p: any) => p._id !== paymentId);
    order.amountPaid = Math.max(0, order.amountPaid - payment.amount);
    await order.save();

    return order;
};

/**
 * Delete order
 */
export const deleteOrder = async (id: string, organizationId: string | undefined): Promise<boolean> => {
    const query: any = { _id: id };
    if (organizationId) query.organizationId = organizationId;

    const result = await Order.deleteOne(query);

    if (result.deletedCount === 0) {
        throw new Error('Order not found');
    }

    // If this order came from a pro forma, release it so it can be converted again
    await Proforma.updateOne(
        { convertedOrderId: id },
        { $set: { convertedOrderId: null, convertedAt: null } }
    );

    return true;
};

/**
 * Get financial summary for an organization
 */
export const getFinancialSummary = async (
    organizationId: string | undefined,
    query: any = {}
): Promise<any> => {
    const match: any = organizationId ? { organizationId } : {};

    // Add date filtering if provided
    if (query.startDate || query.endDate) {
        match.createdAt = {};
        if (query.startDate) match.createdAt.$gte = new Date(query.startDate);
        if (query.endDate) match.createdAt.$lte = new Date(query.endDate);
    }

    const summary = await Order.aggregate([
        { $match: match },
        {
            $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                totalRevenue: { $sum: '$amount' },
                totalCollected: { $sum: '$amountPaid' },
                totalOutstanding: { $sum: { $subtract: ['$amount', '$amountPaid'] } },
            },
        },
    ]);

    return (
        summary[0] || {
            totalOrders: 0,
            totalRevenue: 0,
            totalCollected: 0,
            totalOutstanding: 0,
        }
    );
};

/**
 * Get monthly revenue stats for the last 6 months
 */
export const getMonthlyRevenueStats = async (
    organizationId: string | undefined
): Promise<any[]> => {
    const match: any = organizationId ? { organizationId: organizationId } : {};
    
    // Get stats for the last 6 months
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    match.createdAt = { $gte: sixMonthsAgo };

    const stats = await Order.aggregate([
        { $match: match },
        {
            $group: {
                _id: {
                    month: { $month: '$createdAt' },
                    year: { $year: '$createdAt' },
                },
                revenue: { $sum: '$amount' },
            },
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } },
    ]);

    // Format for frontend (e.g., { name: 'Jan', revenue: 4000 })
    return stats.map((item) => {
        const date = new Date(item._id.year, item._id.month - 1);
        return {
            name: date.toLocaleString('default', { month: 'short' }),
            revenue: item.revenue,
        };
    });
};

const orderService = {
    createOrder,
    getOrders,
    getOrderById,
    updateOrder,
    updateOrderStatus,
    recordPayment,
    deletePayment,
    deleteOrder,
    getFinancialSummary,
    getMonthlyRevenueStats,
};

export default orderService;
