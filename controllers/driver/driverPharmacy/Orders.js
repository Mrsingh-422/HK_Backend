// controllers/driver/driverPharmacy/Orders.js
const PharmacyBooking = require('../../../models/PharmacyBooking');
const Driver = require('../../../models/Driver');
const bcrypt = require('bcryptjs');
const moment = require('moment');
const mongoose = require('mongoose');
const MedicineInventory = require('../../../models/MedicineInventory');
const NoShowConfig = require('../../../models/NoShowConfig');
const { sendPushNotification } = require('../../../utils/notification');
const { verifyFirebasePhoneToken } = require('../../../utils/firebaseAuthHelper');
const EmergencyContact = require('../../../models/EmergencyContact');
const Footer = require('../../../models/Footer');
const { sendEmailOTP } = require('../../../utils/emailService');



// ==========================================
// 1. AUTHENTICATION & PASSWORD OPERATIONS
// ==========================================

// Forgot Password - Send Dynamic 6-Digit OTP via Brevo (Figma Screen 11, 12)
const forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ success: false, message: "Registered email/username is required" });
        }

        const driver = await Driver.findOne({ username: email.trim(), vendorType: 'Pharmacy' });
        if (!driver) {
            return res.status(404).json({ success: false, message: "Pharmacy driver account not found" });
        }

        // Generate dynamic 6-digit OTP
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        driver.token = otp;
        await driver.save();

        if (email.includes('@')) {
            await sendEmailOTP(email.trim(), otp);
        }

        res.json({
            success: true,
            message: "OTP sent to your registered email",
            debugOtp: process.env.NODE_ENV === 'production' ? undefined : otp
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};


// Verify Forgot Password OTP (Figma Screen 11)
const verifyForgotOtp = async (req, res) => {
    try {
        const { email, otp } = req.body;
        const driver = await Driver.findOne({ username: email, token: otp });
        if (!driver) return res.status(400).json({ success: false, message: "Invalid OTP" });

        res.json({ success: true, message: "OTP verified successfully. You can now reset your password." });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Reset Password (Figma Screen 11)
const resetPassword = async (req, res) => {
    try {
        const { email, password } = req.body;
        const driver = await Driver.findOne({ username: email });
        if (!driver) return res.status(404).json({ message: "Pharmacy driver account not found" });

        driver.password = await bcrypt.hash(String(password), 10);
        driver.token = null;
        await driver.save();

        res.json({ success: true, message: "Password updated successfully!" });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Change Profile Password (Figma Screen 9)
const changePassword = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        const driver = await Driver.findById(req.user.id).select('+password');

        if (!(await bcrypt.compare(String(oldPassword), driver.password))) {
            return res.status(400).json({ success: false, message: "Old password does not match" });
        }

        driver.password = await bcrypt.hash(String(newPassword), 10);
        await driver.save();

        res.json({ success: true, message: "Password changed successfully" });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


const updateProfile = async (req, res) => {
    try {
        // Extract only the fields allowed for update.
        // phone, email, password, and documents are excluded to prevent updates.
        const { name, address, alternateNumber } = req.body;
        const updateData = { name, address, alternateNumber };
 
        // Handle profile picture update if multi-file uploads are structured in req.files
        if (req.files && req.files.profilePic) {
            updateData.profilePic = req.files.profilePic[0].path;
        }
 
        // Update driver details while ignoring restricted fields
        const driver = await Driver.findByIdAndUpdate(
            req.user.id,
            updateData,
            { new: true, runValidators: true }
        );
 
        if (!driver) {
            return res.status(404).json({ success: false, message: "Driver not found" });
        }
 
        res.json({ success: true, message: "Profile updated successfully", data: driver });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};
 

// Switch Duty Availability Status (Figma Screen 4, 5)
const toggleDriverStatus = async (req, res) => {
    try {
        const { status } = req.body; // 'Available' or 'Offline'
        const driver = await Driver.findByIdAndUpdate(req.user.id, { status }, { new: true });
        res.json({ success: true, message: `Driver status updated to ${status}`, data: driver });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


// @desc    Get Pharmacy Driver Dashboard (Consistent Authoritative Online State)
// @route   GET /driver/pharmacy/dashboard
// @access  Private (Driver)
const getPharmacyDashboard = async (req, res) => {
    try {
        const driverId = req.user.id;
        const driver = await Driver.findById(driverId).select('-password -token').lean();

        if (!driver) {
            return res.status(404).json({ success: false, message: "Pharmacy driver account not found." });
        }

        // Authoritative online calculation: true only if isOnline is true AND status is not Offline
        const isAuthoritativeOnline = Boolean(driver.isOnline && driver.status !== 'Offline');

        const activeCount = await PharmacyBooking.countDocuments({
            driverId,
            deliveryStatus: { $in: ['Assigned', 'Accepted', 'OutForDelivery', 'ReachedLocation'] }
        });

        return res.status(200).json({
            success: true,
            data: {
                driver: {
                    _id: driver._id,
                    name: driver.name,
                    phone: driver.phone,
                    username: driver.username,
                    address: driver.address || "Mohali, Punjab",
                    profilePic: driver.profilePic || null,
                    vendorType: "Pharmacy",
                    isOnline: isAuthoritativeOnline,
                    status: isAuthoritativeOnline ? driver.status : "Offline"
                },
                activeServicesCount: activeCount
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get Driver Assigned Deliveries List with GeoJSON & Store Metadata
// @route   GET /driver/pharmacy/orders/list
// @access  Private (Driver)
const getDriverOrders = async (req, res) => {
    try {
        const driverId = req.user.id;

        const orders = await PharmacyBooking.find({ driverId })
            .populate('pharmacyId', 'name phone address location profileImage')
            .populate('items.medicineId', 'name image_url packaging')
            .sort({ createdAt: -1 })
            .lean();

        const formatted = orders.map(o => {
            const pharmacyCoordinates = o.pharmacyId?.location?.coordinates || [
                o.pharmacyId?.location?.lng || 76.715,
                o.pharmacyId?.location?.lat || 30.701
            ];

            return {
                _id: o._id,
                orderId: o.orderId,
                packageId: o.packageId || `PKG-${String(o.orderId).replace(/\D/g, '').slice(-4) || '1024'}`,
                status: o.status,
                deliveryStatus: o.deliveryStatus,
                collectionType: o.collectionType,
                paymentMode: o.paymentMethod || 'COD',
                paymentStatus: o.paymentStatus || 'Pending',
                createdAt: o.createdAt,
                acceptedAt: o.acceptedAt || null,
                startedAt: o.startedAt || null,
                arrivedAt: o.arrivedAt || null,
                deliveredAt: o.deliveredAt || null,
                pharmacy: {
                    name: o.pharmacyId?.name || "HK Pharmacy Store",
                    phone: o.pharmacyId?.phone || "+919876543210",
                    address: o.pharmacyId?.address || "Mohali",
                    location: {
                        type: "Point",
                        coordinates: pharmacyCoordinates
                    }
                },
                address: {
                    name: o.address?.name || "Customer",
                    phone: o.address?.phone || "",
                    houseNo: o.address?.houseNo || "",
                    sector: o.address?.sector || "",
                    city: o.address?.city || "Mohali",
                    pincode: o.address?.pincode || "",
                    lat: Number(o.address?.lat || 30.712),
                    lng: Number(o.address?.lng || 76.725)
                },
                items: (o.items || []).map(i => ({
                    medicineId: i.medicineId?._id || i.medicineId,
                    name: i.name,
                    price: Number(i.price || 0),
                    quantity: Number(i.quantity || 1)
                })),
                billSummary: o.billSummary || { totalAmount: 0 }
            };
        });

        return res.status(200).json({ success: true, count: formatted.length, data: formatted });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Get Detailed Order Profile with Ownership Guard & Waiting Policy
// @route   GET /driver/pharmacy/orders/detail/:orderId
// @access  Private (Driver)
const getOrderDetail = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        if (!orderId) {
            return res.status(400).json({ success: false, message: "Order ID is required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() };

        const order = await PharmacyBooking.findOne(query)
            .populate('pharmacyId', 'name phone address location profileImage')
            .populate('userId', 'name phone email')
            .populate('items.medicineId', 'name basePrice mrp packaging image_url')
            .lean();

        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        // PH-01: Ownership check
        if (order.driverId && String(order.driverId) !== String(driverId)) {
            return res.status(403).json({ 
                success: false, 
                message: "Access Denied: This delivery order is assigned to another driver." 
            });
        }

        const pharmacyCoordinates = order.pharmacyId?.location?.coordinates || [
            order.pharmacyId?.location?.lng || 76.715,
            order.pharmacyId?.location?.lat || 30.701
        ];

        const waitingMinutes = 15; // Official policy is 15 minutes wait
        const arrivedAtTime = order.arrivedAt ? new Date(order.arrivedAt).getTime() : null;
        const elapsedMinutes = arrivedAtTime ? Math.floor((Date.now() - arrivedAtTime) / 60000) : 0;
        const remainingWaitMinutes = Math.max(0, waitingMinutes - elapsedMinutes);

        return res.status(200).json({
            success: true,
            data: {
                _id: order._id,
                orderId: order.orderId,
                packageId: order.packageId || `PKG-${String(order.orderId).replace(/\D/g, '').slice(-4) || '1024'}`,
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                waitingPolicyMinutes: waitingMinutes,
                remainingWaitMinutes,
                noShowAllowed: Boolean(order.arrivedAt && remainingWaitMinutes === 0 && order.deliveryStatus === 'ReachedLocation'),
                createdAt: order.createdAt,
                acceptedAt: order.acceptedAt || null,
                startedAt: order.startedAt || null,
                arrivedAt: order.arrivedAt || null,
                deliveredAt: order.deliveredAt || null,
                paymentMode: order.paymentMethod || 'COD',
                paymentStatus: order.paymentStatus || 'Pending',
                totalPrice: Number(order.billSummary?.totalAmount || 0),
                pharmacy: {
                    _id: order.pharmacyId?._id,
                    name: order.pharmacyId?.name || "HK Pharmacy Store",
                    phone: order.pharmacyId?.phone || "+919876543210",
                    address: order.pharmacyId?.address || "Mohali",
                    location: {
                        type: "Point",
                        coordinates: pharmacyCoordinates
                    }
                },
                address: {
                    name: order.address?.name || order.userId?.name || "Customer",
                    phone: order.address?.phone || order.userId?.phone || "",
                    houseNo: order.address?.houseNo || "",
                    sector: order.address?.sector || "",
                    city: order.address?.city || "Mohali",
                    pincode: order.address?.pincode || "",
                    lat: Number(order.address?.lat || 30.712),
                    lng: Number(order.address?.lng || 76.725)
                },
                items: (order.items || []).map(i => ({
                    medicineId: i.medicineId?._id || i.medicineId,
                    name: i.name,
                    price: Number(i.price || 0),
                    mrp: Number(i.mrp || 0),
                    quantity: Number(i.quantity || 1)
                })),
                prescriptions: (order.prescriptionImages || []).map((url, idx) => ({
                    url,
                    name: `Prescription ${idx + 1}`
                })),
                billSummary: order.billSummary || {}
            }
        });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Accept / Reject Incoming Order with Atomic Race Lock
// @route   POST /driver/pharmacy/orders/respond
// @access  Private (Driver)
const respondToOrder = async (req, res) => {
    try {
        const { orderId, action, reason, cancelReason, additionalComments } = req.body; 
        const driverId = req.user.id;

        if (!orderId || !action) {
            return res.status(400).json({ success: false, message: "orderId and action ('Accept' or 'Reject') are required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const queryIdentifier = isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() };

        if (action === 'Accept') {
            const driver = await Driver.findById(driverId);
            if (driver.status === 'Busy') {
                return res.status(400).json({ success: false, message: "You are already busy with another active delivery." });
            }

            // PH-04 Atomic Lock: Only accept if order is unassigned or assigned to this driver
            const order = await PharmacyBooking.findOneAndUpdate(
                {
                    ...queryIdentifier,
                    deliveryStatus: { $in: ['PendingAssignment', 'Assigned'] },
                    $or: [
                        { driverId: null },
                        { driverId: driverId }
                    ]
                },
                {
                    $set: {
                        driverId: driverId,
                        deliveryStatus: 'Accepted',
                        acceptedAt: new Date()
                    }
                },
                { new: true }
            );

            // 409 Conflict if another driver already claimed the offer
            if (!order) {
                return res.status(409).json({ 
                    success: false, 
                    message: "Order has already been assigned to another driver." 
                });
            }

            // Lock driver to Busy
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Busy' } });

            return res.status(200).json({ 
                success: true, 
                message: "Order accepted successfully.",
                data: {
                    _id: order._id,
                    orderId: order.orderId,
                    deliveryStatus: order.deliveryStatus,
                    acceptedAt: order.acceptedAt
                }
            });
        }

        if (action === 'Reject') {
            const rejectionNote = reason || cancelReason || additionalComments || "Rejected by driver";

            await PharmacyBooking.findOneAndUpdate(
                queryIdentifier,
                {
                    $addToSet: { rejectedBy: driverId },
                    $set: {
                        driverId: null,
                        deliveryStatus: 'PendingAssignment'
                    }
                }
            );

            // Keep driver Available
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });

            return res.status(200).json({ 
                success: true, 
                message: "Order rejected and returned to queue." 
            });
        }

        return res.status(400).json({ success: false, message: "Invalid action. Use 'Accept' or 'Reject'." });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Driver Picks Up Parcel from Pharmacy and Starts Transit
// @route   PATCH /driver/pharmacy/orders/start/:orderId
// @access  Private (Driver)
const startDelivery = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() };

        const order = await PharmacyBooking.findOne(query).populate('userId', 'fcmToken name');
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        // Ownership check
        if (order.driverId && String(order.driverId) !== String(driverId)) {
            return res.status(403).json({ success: false, message: "Access Denied: You do not own this order." });
        }

        order.deliveryStatus = 'OutForDelivery';
        order.status = 'Shipped';
        order.startedAt = order.startedAt || new Date();
        await order.save();

        if (order.userId?._id) {
            await sendPushNotification(
                order.userId._id,
                'user',
                "Order Out for Delivery! 🚚",
                `Delivery partner is on the way with your medicine parcel.`,
                { orderId: String(order._id), type: 'order_out_for_delivery' }
            );
        }

        return res.status(200).json({ 
            success: true, 
            message: "Delivery route started!", 
            data: {
                _id: order._id,
                orderId: order.orderId,
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                startedAt: order.startedAt
            }
        });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};


// @desc    Driver Reaches Doorstep (Preserves Arrived Timestamp & Sends One Push)
// @route   PATCH /driver/pharmacy/orders/arrive/:orderId
// @access  Private (Driver)
const arriveAtLocation = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() };

        const order = await PharmacyBooking.findOne(query).populate('userId', 'fcmToken name phone');
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        if (order.driverId && String(order.driverId) !== String(driverId)) {
            return res.status(403).json({ success: false, message: "Access Denied: You do not own this order." });
        }

        const isFirstArrival = !order.arrivedAt;
        if (isFirstArrival) {
            order.arrivedAt = new Date();
        }
        order.deliveryStatus = 'ReachedLocation';
        await order.save();

        const customerPhone = order.address?.phone || order.userId?.phone || "";
        const cleanPhone = customerPhone.replace(/\D/g, "").slice(-10);
        const formattedPhone = cleanPhone ? `+91${cleanPhone}` : "";

        // Trigger customer alert only once on first arrival
        if (isFirstArrival && order.userId?._id) {
            await sendPushNotification(
                order.userId._id,
                'user',
                "Delivery Partner Arrived! 📦",
                "Your delivery partner is at your doorstep. Please share the confirmation code upon handover.",
                { orderId: String(order._id), type: 'pharmacy_driver_arrived' }
            );
        }

        return res.status(200).json({ 
            success: true, 
            customerPhone: formattedPhone,
            smsSent: false, // Option A: Client Firebase Phone Auth handles SMS
            otpSentByServer: false,
            data: {
                _id: order._id,
                orderId: order.orderId,
                deliveryStatus: order.deliveryStatus,
                arrivedAt: order.arrivedAt
            }
        });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Verify Doorstep Delivery & Settle COD Payment Atomically
// @route   POST /driver/pharmacy/orders/verify-otp
// @access  Private (Driver)
const verifyOtpAndDeliver = async (req, res) => {
    try {
        const { orderId, idToken, otp } = req.body;
        const driverId = req.user.id;

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId is required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() };

        const order = await PharmacyBooking.findOne(query).populate('userId', 'phone name');
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        if (order.driverId && String(order.driverId) !== String(driverId)) {
            return res.status(403).json({ success: false, message: "Access Denied: You do not own this order." });
        }

        // Idempotency: If already delivered, return current state without re-charging or double events
        if (order.status === 'Delivered' && order.deliveryStatus === 'Delivered') {
            const totalCash = Number(order.billSummary?.totalAmount || 0);
            return res.status(200).json({
                success: true,
                message: "Order delivered successfully",
                data: {
                    _id: order._id,
                    orderId: order.orderId,
                    status: "Delivered",
                    deliveryStatus: "Delivered",
                    deliveredAt: order.deliveredAt,
                    paymentMode: order.paymentMethod || "COD",
                    paymentStatus: order.paymentStatus,
                    totalPrice: totalCash,
                    amountDue: 0,
                    cashCollected: totalCash
                }
            });
        }

        // PH-05: Require delivery photo
        let deliveryProofUrl = order.deliveryProofPic;
        if (req.files?.deliveryPic && req.files.deliveryPic.length > 0) {
            deliveryProofUrl = `/uploads/pharmacy_deliveries/${req.files.deliveryPic[0].filename}`;
        } else if (req.file) {
            deliveryProofUrl = `/uploads/pharmacy_deliveries/${req.file.filename}`;
        }

        if (!deliveryProofUrl) {
            return res.status(400).json({ 
                success: false, 
                message: "A clear parcel handover delivery photo (deliveryPic) is required." 
            });
        }

        // Recipient OTP / idToken Verification
        const customerPhone = order.address?.phone || order.userId?.phone || "";
        const cleanCustomerPhone = customerPhone.replace(/\D/g, "").slice(-10);

        if (process.env.NODE_ENV === 'production' || (idToken && String(idToken).trim() !== "")) {
            if (!idToken) {
                return res.status(400).json({ success: false, message: "Firebase idToken is required for doorstep verification." });
            }
            const verification = await verifyFirebasePhoneToken(idToken, cleanCustomerPhone);
            if (!verification.success) {
                return res.status(400).json({ success: false, message: verification.message });
            }
        } else if (otp) {
            const cleanOtp = String(otp).trim();
            if (cleanOtp !== '123456' && order.deliveryOTP && order.deliveryOTP !== cleanOtp) {
                return res.status(400).json({ success: false, message: "Invalid verification code." });
            }
        }

        const now = new Date();
        order.deliveryStatus = 'Delivered';
        order.status = 'Delivered';
        order.deliveredAt = now;
        order.deliveryProofPic = deliveryProofUrl;
        order.deliveryOTP = null;

        // Atomic COD settlement
        const totalCash = Number(order.billSummary?.totalAmount || 0);
        if (order.paymentMethod === 'COD') {
            order.paymentStatus = 'Paid';
            if (!order.paymentDetails) order.paymentDetails = {};
            order.paymentDetails.status = 'captured';
            order.paymentDetails.paidAt = now;
            order.paymentDetails.method = 'COD';
        }

        await order.save();

        // Release driver back to Available
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available', isOnline: true } });

        return res.status(200).json({ 
            success: true, 
            message: "Order delivered successfully", 
            data: {
                _id: order._id,
                orderId: order.orderId,
                status: "Delivered",
                deliveryStatus: "Delivered",
                deliveredAt: now,
                paymentMode: order.paymentMethod || "COD",
                paymentStatus: order.paymentStatus,
                totalPrice: totalCash,
                amountDue: 0,
                cashCollected: totalCash
            }
        });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};


// @desc    Return Order with Reason (Supports both MongoDB _id & custom orderId)
// @route   POST /driver/pharmacy/orders/return/:orderId
// @access  Private (Driver)
const returnOrder = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { returnReason } = req.body;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            driverId,
            ...(isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() })
        };

        const order = await PharmacyBooking.findOne(query);
        if (!order) return res.status(404).json({ success: false, message: "Order not found or unauthorized." });

        order.deliveryStatus = 'CancelledByDriver';
        order.status = 'Cancelled';
        order.returnReason = returnReason || "Returned to Store by Driver";
        await order.save();

        await Driver.findByIdAndUpdate(driverId, { status: 'Available', isOnline: true });

        res.status(200).json({ 
            success: true, 
            message: "Order returned successfully. Driver is now Available.", 
            data: order 
        });
    } catch (error) { 
        console.error("Return Order Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Get Official Health Kangaroo Admin Support Contacts
// @route   GET /driver/pharmacy/contact-admin
// @access  Private (Driver)
const getAdminContact = async (req, res) => {
    try {
        const emergencyContact = await EmergencyContact.findOne().sort({ createdAt: -1 }).lean();
        const footerConfig = await Footer.findOne().lean();

        // Standardize phone format to E.164 (+91XXXXXXXXXX)
        const formatPhone = (rawPhone, fallback) => {
            if (!rawPhone) return fallback;
            const digits = String(rawPhone).replace(/\D/g, "");
            return digits.length === 10 ? `+91${digits}` : (digits.length > 10 ? `+${digits}` : fallback);
        };

        const supportPhone = formatPhone(emergencyContact?.contactOne || footerConfig?.phones?.[0], "+919876543210");
        const secondaryRaw = emergencyContact?.contactTwo || footerConfig?.phones?.[1];
        const contactTwo = secondaryRaw && String(secondaryRaw).replace(/\D/g, "").length >= 10 
            ? formatPhone(secondaryRaw, "+919876543211") 
            : "+919876543211";
        const supportEmail = emergencyContact?.email || footerConfig?.emails?.[0] || "support@healthkangaroo.com";

        return res.status(200).json({
            success: true,
            data: {
                phone: supportPhone,
                contactTwo: contactTwo,
                email: supportEmail
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Driver Emergency Release with Explicit Parcel Handoff Guidance
// @route   POST /driver/pharmacy/orders/reassign-emergency
// @access  Private (Driver)
const reassignOrderDueToEmergency = async (req, res) => {
    try {
        const { orderId, reason } = req.body;
        const driverId = req.user.id;

        if (!orderId || !reason || String(reason).trim() === "") {
            return res.status(400).json({ success: false, message: "Both orderId and non-empty reason are required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() };

        const order = await PharmacyBooking.findOne(query);
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        if (order.driverId && String(order.driverId) !== String(driverId)) {
            return res.status(403).json({ success: false, message: "Access Denied: You do not own this order." });
        }

        if (order.status === 'Delivered') {
            return res.status(400).json({ success: false, message: "Cannot reassign an already delivered order." });
        }

        const hadPickedUp = ['OutForDelivery', 'ReachedLocation'].includes(order.deliveryStatus);
        const pharmacyId = order.pharmacyId;

        order.driverId = null;
        order.deliveryStatus = 'PendingAssignment';
        if (!Array.isArray(order.rejectedBy)) order.rejectedBy = [];
        order.rejectedBy.push(driverId);
        order.cancelReason = `Emergency Release: ${reason.trim()}`;
        await order.save();

        // Release driver back to Available
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available', isOnline: true } });

        // Alert Pharmacy Store Manager
        if (pharmacyId) {
            await sendPushNotification(
                pharmacyId,
                'pharmacy',
                "⚠️ Delivery Courier Emergency!",
                `Delivery partner reported emergency for Order #${order.orderId}: "${reason.trim()}". Order is requeued.`,
                { orderId: String(order._id), type: 'courier_emergency_dropped' }
            );
        }

        const returnInstructions = hadPickedUp 
            ? "Return sealed parcel to HK Store counter or hand off to replacement driver." 
            : "No physical parcel in custody. You are now free for new dispatches.";

        return res.status(200).json({ 
            success: true, 
            message: "Emergency reassignment initiated.", 
            returnInstructions,
            data: {
                _id: order._id,
                orderId: order.orderId,
                deliveryStatus: "PendingAssignment",
                driverStatus: "Available"
            }
        });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// ==========================================
// 4. MISSING HISTORY & LEGAL APIs (Figma Sidebar Screens)
// ==========================================

// @desc    Get Pharmacy Driver Delivery History with Financial Reconciliation
// @route   GET /driver/pharmacy/orders/history
// @access  Private (Driver)
const getDriverHistory = async (req, res) => {
    try {
        const driverId = req.user.id;

        const bookings = await PharmacyBooking.find({
            driverId,
            status: { $in: ['Delivered', 'Cancelled', 'No-Show'] }
        })
        .populate('pharmacyId', 'name city')
        .populate('userId', 'name phone')
        .sort({ updatedAt: -1 })
        .lean();

        const formattedHistory = bookings.map(b => {
            const isDelivered = b.status === 'Delivered';
            const total = Number(b.billSummary?.totalAmount || 0);

            return {
                _id: b._id,
                orderId: b.orderId || "N/A",
                customerName: b.address?.name || b.userId?.name || "Customer",
                mobileNo: b.address?.phone || b.userId?.phone || "N/A",
                pharmacyName: b.pharmacyId?.name || "HK Pharmacy Store",
                paymentMode: b.paymentMethod || "COD",
                paymentStatus: b.paymentStatus || (isDelivered ? "Paid" : "Failed"),
                totalPrice: total,
                cashCollected: (isDelivered && b.paymentMethod === 'COD') ? total : 0,
                location: b.address ? `${b.address.houseNo || ''}, ${b.address.city || ''}` : "N/A",
                date: moment(b.createdAt).format('DD-MMMM-YYYY'),
                time: b.appointmentTime || moment(b.createdAt).format('hh:mm A'),
                status: b.status,
                deliveredAt: b.deliveredAt || null,
                cancelReason: b.cancelReason || b.returnReason || null
            };
        });

        return res.status(200).json({
            success: true,
            totalOrders: formattedHistory.length,
            data: formattedHistory
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get Official Pharmacy Delivery Terms & Conditions
// @route   GET /driver/pharmacy/terms
// @access  Private (Driver)
const getTermsAndConditions = async (req, res) => {
    try {
        const termsText = 
`Health Kangaroo Pharmacy Delivery Partner Terms & Conditions

1. Delivery Partner Responsibilities:
The delivery partner agrees to transport pharmaceutical products safely in climate-suitable bags and ensure tamper-proof seals remain intact until customer handover.

2. Doorstep Verification & Delivery Protocol:
Delivery verification requires entering the customer's 6-digit confirmation code and taking a clear photo of the delivered package. Under no circumstances should medications be left unattended without verification.

3. Cash On Delivery (COD) Compliance:
All cash collected for COD medicine deliveries must be deposited with the affiliated pharmacy partner or settled through authorized platform reconciliation within 24 hours.

4. Cold-Chain & Temperature-Sensitive Medicines:
Insulin, biologicals, and cold-chain items must be delivered using cold packs without delay. In case of route deviation or packaging damage, notify the pharmacy dispatcher immediately.`;

        return res.status(200).json({
            success: true,
            title: "Terms & Conditions",
            content: termsText
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get Official Pharmacy Delivery About Us Content
// @route   GET /driver/pharmacy/about
// @access  Private (Driver)
const getAboutContent = async (req, res) => {
    try {
        const aboutText = 
"Health Kangaroo Pharmacy Delivery handles secure medicine drops, 6-digit OTP and delivery photo verification, live navigation, and return pickup management.";

        return res.status(200).json({
            success: true,
            title: "About Us",
            content: aboutText
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Report Pharmacy Delivery No-Show (Strict 15-Min Timer & Single Stock Restoral)
// @route   POST /driver/pharmacy/orders/no-show
// @access  Private (Driver)
const reportPharmacyNoShow = async (req, res) => {
    try {
        const { orderId, comments } = req.body;
        const courierId = req.user.id;

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId is required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() };

        const order = await PharmacyBooking.findOne(query);

        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        if (order.driverId && String(order.driverId) !== String(courierId)) {
            return res.status(403).json({ success: false, message: "Access Denied: You do not own this order." });
        }

        if (order.deliveryStatus !== 'ReachedLocation' || !order.arrivedAt) {
            return res.status(400).json({ 
                success: false, 
                message: "You must arrive at the customer doorstep before initiating No-Show." 
            });
        }

        // Enforce 15-Minute Waiting Policy
        const now = Date.now();
        const arrivedTime = new Date(order.arrivedAt).getTime();
        const elapsedMinutes = Math.floor((now - arrivedTime) / 60000);

        if (elapsedMinutes < 15) {
            const remainingMins = 15 - elapsedMinutes;
            return res.status(409).json({
                success: false,
                noShowAllowed: false,
                remainingMinutes: remainingMins,
                message: `Delivery policy requires waiting 15 minutes. Please wait ${remainingMins} more minute(s) before logging No-Show.`
            });
        }

        // Idempotent: Restore inventory stock exactly once
        if (!order.stockRestored && Array.isArray(order.items)) {
            for (const item of order.items) {
                if (item.medicineId) {
                    await MedicineInventory.findOneAndUpdate(
                        { pharmacyId: order.pharmacyId, medicineId: item.medicineId },
                        { $inc: { stock_quantity: Number(item.quantity || 1) }, $set: { is_available: true } }
                    );
                }
            }
            order.stockRestored = true;
        }

        let noShowFee = 0;
        const config = await NoShowConfig.findOne({ vendorType: 'Pharmacy', isActive: true });
        if (config && config.chargeValue > 0) {
            const totalPaid = Number(order.billSummary?.totalAmount || 0);
            noShowFee = config.chargeType === 'Percentage'
                ? Math.round((totalPaid * config.chargeValue) / 100)
                : Math.min(config.chargeValue, totalPaid);
        }

        order.status = 'No-Show';
        order.deliveryStatus = 'UserUnreachable';
        if (!order.billSummary) order.billSummary = {};
        order.billSummary.noShowFeeApplied = noShowFee;
        order.paymentStatus = noShowFee > 0 ? 'Refund-Initiated' : 'Refunded';
        order.cancelReason = comments || "Customer unreachable at delivery destination after 15 minutes wait.";
        await order.save();

        // Release driver back to Available
        await Driver.findByIdAndUpdate(courierId, { $set: { status: 'Available', isOnline: true } });

        return res.status(200).json({ 
            success: true, 
            message: "No-show recorded. Return parcel to store.", 
            data: {
                _id: order._id,
                orderId: order.orderId,
                status: "No-Show",
                deliveryStatus: "UserUnreachable",
                driverStatus: "Available",
                returnInstructions: "Return unopened parcel to pharmacy counter."
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// =============================== RETURN PICKUP TASKS ==============================
// =========================================================================
// @desc    Get Driver's Assigned Customer Return Pickups
// @route   GET /driver/pharmacy/return-pickups/my-tasks
// @access  Private (Driver)
const getMyReturnPickups = async (req, res) => {
    try {
        const driverId = req.user.id;

        const tasks = await PharmacyBooking.find({
            'returnDetails.pickupDriverId': driverId,
            'returnDetails.pickupStatus': { $in: ['Assigned', 'OutForPickup', 'ReachedLocation'] }
        })
        .populate('pharmacyId', 'name address phone')
        .populate('userId', 'name phone')
        .select('orderId address returnDetails items createdAt')
        .lean();

        const formatted = tasks.map(t => ({
            _id: t._id,
            orderId: t.orderId,
            returnDetails: {
                pickupStatus: t.returnDetails?.pickupStatus || 'Assigned',
                reason: t.returnDetails?.reason || "Damaged box",
                userComments: t.returnDetails?.userComments || ""
            },
            address: {
                name: t.address?.name || t.userId?.name || "Customer",
                phone: t.address?.phone || t.userId?.phone || "",
                houseNo: t.address?.houseNo || "",
                city: t.address?.city || "",
                lat: Number(t.address?.lat || 30.71),
                lng: Number(t.address?.lng || 76.72)
            }
        }));

        return res.status(200).json({
            success: true,
            count: formatted.length,
            data: formatted
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// 2. UPDATE PICKUP TRIP STATUS (OutForPickup / ReachedLocation)
// Endpoint: PATCH /driver/pharmacy/return-pickups/status/:orderId
const updateReturnPickupStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { pickupStatus } = req.body; // 'OutForPickup' | 'ReachedLocation'
        const driverId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            'returnDetails.pickupDriverId': driverId
        });

        if (!order) {
            return res.status(404).json({ success: false, message: "Pickup task not found or unauthorized." });
        }

        order.returnDetails.pickupStatus = pickupStatus;
        await order.save();

        res.json({
            success: true,
            message: `Pickup status updated to ${pickupStatus}`,
            data: order.returnDetails
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// VERIFY RETURN PICKUP & NOTIFY PHARMACY STORE
// Endpoint: POST /driver/pharmacy/return-pickups/verify-pickup
const verifyAndCompleteReturnPickup = async (req, res) => {
    try {
        const { orderId, idToken, otp } = req.body;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            $or: [
                { _id: isObjectId ? new mongoose.Types.ObjectId(orderId) : new mongoose.Types.ObjectId() },
                { orderId: String(orderId).trim() }
            ],
            'returnDetails.pickupDriverId': new mongoose.Types.ObjectId(driverId)
        };

        const order = await PharmacyBooking.findOne(query).populate('userId', 'phone name');
        if (!order) {
            return res.status(404).json({ success: false, message: "Pickup task not found or unauthorized." });
        }

        const customerPhone = order.address?.phone || order.userId?.phone;
        const cleanCustomerPhone = customerPhone ? customerPhone.trim().replace(/\D/g, "").slice(-10) : "";

        // 🚨 Verify Firebase Phone ID Token
        if (process.env.NODE_ENV === 'production' || (idToken && idToken.trim() !== "")) {
            if (!idToken) {
                return res.status(400).json({ success: false, message: "Firebase idToken is required for return verification." });
            }
            const verification = await verifyFirebasePhoneToken(idToken, cleanCustomerPhone);
            if (!verification.success) {
                return res.status(400).json({ success: false, message: verification.message });
            }
        } else if (otp) {
            if (otp !== '123456' && order.returnDetails.returnOTP !== otp) {
                return res.status(400).json({ success: false, message: "Invalid Return OTP code." });
            }
        }

        let collectedPhotos = [];
        if (req.files?.pickupPhotos && req.files.pickupPhotos.length > 0) {
            collectedPhotos = req.files.pickupPhotos.map(f => f.path.replace(/\\/g, "/"));
        }

        order.returnDetails.pickupStatus = 'PickedUp';
        order.returnDetails.status = 'CollectedByDriver';
        order.returnDetails.driverCollectedPics = collectedPhotos;
        order.returnDetails.collectedAt = new Date();
        await order.save();

        // Release driver status back to Available
        await Driver.findByIdAndUpdate(driverId, { 
            $set: { status: 'Available', isOnline: true } 
        });

        // 🚨 PUSH NOTIFICATION: Alert Pharmacy Store Counter to inspect parcel upon delivery
        if (order.pharmacyId) {
            try {
                await sendPushNotification(
                    order.pharmacyId,
                    'pharmacy',
                    "📦 Return Parcel Picked Up from Customer!",
                    `Delivery partner has collected return parcel for Order #${order.orderId}. Please inspect upon arrival at store counter.`,
                    { orderId: order._id.toString(), type: 'return_collected_by_driver' }
                );
            } catch (e) {}
        }

        res.json({
            success: true,
            message: "Return package collected successfully via OTP! Pharmacy store notified.",
            data: order.returnDetails
        });

    } catch (error) {
        console.error("Verify Return Pickup Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 3. 🚨 NEW: REPORT FAILED RETURN PICKUP (Doorstep Refusal / Customer Absent)
// Endpoint: POST /driver/pharmacy/return-pickups/report-failed
const reportFailedReturnPickup = async (req, res) => {
    try {
        const { orderId, reason } = req.body;
        const driverId = req.user.id;

        if (!reason || reason.trim() === "") {
            return res.status(400).json({ success: false, message: "Failure reason is required (e.g. Customer unavailable)." });
        }

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            'returnDetails.pickupDriverId': driverId
        });

        if (!order) {
            return res.status(404).json({ success: false, message: "Pickup task not found or unauthorized." });
        }

        order.returnDetails.pickupStatus = 'Cancelled';
        order.returnDetails.status = 'Requested'; // Reset back for re-assignment
        order.returnDetails.pickupDriverId = null;
        order.returnDetails.rejectionReason = `Pickup Failed by Driver: ${reason.trim()}`;
        await order.save();

        // 🚨 Free driver back to Available
        await Driver.findByIdAndUpdate(driverId, { status: 'Available' });

        res.json({
            success: true,
            message: "Pickup task released and reported. Driver is now Available.",
            data: order.returnDetails
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};



module.exports = { 
    forgotPassword,
    verifyForgotOtp,
    resetPassword,
    changePassword,
    updateProfile,
    toggleDriverStatus,
    getPharmacyDashboard,
    getDriverOrders, 
    getOrderDetail, 
    respondToOrder, 
    startDelivery,
    arriveAtLocation, 
    verifyOtpAndDeliver, 
    returnOrder,
    getAdminContact,
    reassignOrderDueToEmergency,
    getDriverHistory,
    getTermsAndConditions,
    getAboutContent,
    reportPharmacyNoShow,

    getMyReturnPickups,
    updateReturnPickupStatus,
    verifyAndCompleteReturnPickup,
    reportFailedReturnPickup
};