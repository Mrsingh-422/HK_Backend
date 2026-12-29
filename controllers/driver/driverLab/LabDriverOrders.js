const LabBooking = require('../../../models/LabBooking');
const Driver = require('../../../models/Driver');
const LabTest = require('../../../models/LabTest');
const LabPackage = require('../../../models/LabPackage');
const User = require('../../../models/User');
const bcrypt = require('bcryptjs');
const moment = require('moment');
const NoShowConfig = require('../../../models/NoShowConfig');
const mongoose = require('mongoose');
const ProfileUpdateRequest = require('../../../models/ProfileUpdateRequest'); // For handling profile update requests
const { deleteFile } = require('../../../utils/fileHandler');
const { sendPushNotification } = require('../../../utils/notification');
const { verifyFirebasePhoneToken } = require('../../../utils/firebaseAuthHelper');
const EmergencyContact = require('../../../models/EmergencyContact');
const Footer = require('../../../models/Footer');
const { sendEmailOTP } = require('../../../utils/emailService');

// Razorpay Utilities integration
const { createRazorpayOrder, verifyRazorpaySignature, fetchAndMapRazorpayPayment } = require('../../../utils/razorpay');

// ==========================================
// 💡 RECALCULATE PRICING ENGINE (Updated to use discountPrice & offerPrice)
// ==========================================
const recalculateBookingPrice = async (bookingId) => {
    const booking = await LabBooking.findById(bookingId)
        .populate('items.tests.testId')
        .populate('items.packages.packageId');
        
    if (!booking) return null;

    let singlePatientCost = 0;
    
    // Add individual test costs (using schema's discountPrice or amount fallback)
    if (booking.items.tests) {
        booking.items.tests.forEach(t => {
            if (t.testId) {
                singlePatientCost += Number(t.testId.discountPrice || t.testId.amount || 0);
            }
        });
    }

    // Add individual package costs (using schema's offerPrice or mrp fallback)
    if (booking.items.packages) {
        booking.items.packages.forEach(p => {
            if (p.packageId) {
                singlePatientCost += Number(p.packageId.offerPrice || p.packageId.mrp || 0);
            }
        });
    }

    const patientCount = booking.patients.length || 1;
    const subtotal = singlePatientCost * patientCount;
    
    const tax = Math.round(subtotal * 0.05); 
    const grandTotal = subtotal + tax;

    booking.totalPrice = grandTotal;
    
    if (!booking.billSummary) {
        booking.billSummary = {};
    }
    booking.billSummary.itemTotal = subtotal;
    booking.billSummary.taxAmount = tax;
    booking.billSummary.totalAmount = grandTotal;

    await booking.save();
    return booking;
};

// ==========================================
// 1. AUTHENTICATION & PASSWORD OPERATIONS
// ==========================================

// Forgot Password - Send Dynamic 6-Digit OTP via Brevo (Figma Screen 10)
const forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ success: false, message: "Registered email/username is required" });
        }

        const driver = await Driver.findOne({ username: email.trim(), vendorType: 'Lab' });
        if (!driver) {
            return res.status(404).json({ success: false, message: "Phlebotomist account not found" });
        }

        // Generate dynamic 6-digit OTP
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        driver.token = otp;
        await driver.save();

        // Dispatch real email if username is a valid email format
        if (email.includes('@')) {
            await sendEmailOTP(email.trim(), otp);
        }

        res.json({
            success: true,
            message: "OTP sent to registered email",
            debugOtp: process.env.NODE_ENV === 'production' ? undefined : otp
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// Verify Forgot Password OTP (Figma Screen 10)
const verifyForgotOtp = async (req, res) => {
    try {
        const { email, otp } = req.body;
        const driver = await Driver.findOne({ username: email, token: otp });
        if (!driver) return res.status(400).json({ success: false, message: "Invalid OTP" });

        res.json({ success: true, message: "OTP verified successfully. Proceed to reset." });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Reset Password (Figma Screen 10)
const resetPassword = async (req, res) => {
    try {
        const { email, password } = req.body;
        const driver = await Driver.findOne({ username: email });
        if (!driver) return res.status(404).json({ message: "Phlebotomist account not found" });

        driver.password = await bcrypt.hash(String(password), 10);
        driver.token = null;
        await driver.save();

        res.json({ success: true, message: "Password updated successfully!" });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Change Profile Password (Figma Screen 18)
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
        const driverId = req.user.id;
        const { name, address, alternateNumber } = req.body;
       
        const updates = { name, address, alternateNumber };
 
        if (req.files && req.files.profilePic) {
            updates.profilePic = req.files.profilePic[0].path;
        } else if (req.file) {
            updates.profilePic = req.file.path;
        }

        // 🚨 DISK CLEANUP: Delete unapproved files from any existing PENDING request
        const existingPending = await ProfileUpdateRequest.findOne({ vendorId: driverId, vendorModel: 'Driver', status: 'Pending' });
        if (existingPending) {
            if (updates.profilePic && existingPending.updatedFields?.profilePic) {
                deleteFile(existingPending.updatedFields.profilePic);
            }
            await ProfileUpdateRequest.findByIdAndDelete(existingPending._id);
        }
 
        const request = await ProfileUpdateRequest.create({
            vendorId: driverId,
            vendorModel: 'Driver',
            updatedFields: updates,
            status: 'Pending'
        });
 
        res.json({ 
            success: true, 
            message: "Profile changes submitted to Admin for review. Your profile will update once approved.", 
            data: request 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
 
const getLatestDriverProfileRequest = async (req, res) => {
    try {
        const latestRequest = await ProfileUpdateRequest.findOne({
            vendorId: req.user.id,
            vendorModel: 'Driver'
        })
        .sort({ createdAt: -1 })
        .lean();

        res.json({ success: true, data: latestRequest || null });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// Switch Duty Availability Status (Figma Screen 4, 5)
const toggleDriverStatus = async (req, res) => {
    try {
        const { status } = req.body; 
        const driver = await Driver.findByIdAndUpdate(req.user.id, { status }, { new: true });
        res.json({ success: true, message: `Status updated to ${status}`, data: driver });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


// ==========================================
// 2. WORKFLOW & DIAGNOSTIC MANAGEMENT
// ==========================================

// @desc    Get Lab Phlebotomist Dashboard Overview (Counts In-Transit & Collection Tasks)
// @route   GET /driver/lab/dashboard
// @access  Private (Driver)
const getLabDashboard = async (req, res) => {
    try {
        const driverId = req.user.id;

        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Phlebotomist account not found" });

        // 🚨 BUG FIX: Include both 'Sample Collected' and 'Sample on the way to lab' in active tasks
        const activeCount = await LabBooking.countDocuments({
            phlebotomistId: driverId,
            status: { 
                $in: [
                    'Phlebotomist Assigned', 
                    'Arrived', 
                    'Sample Collected', 
                    'Sample on the way to lab' 
                ] 
            }
        });

        res.status(200).json({
            success: true,
            data: {
                driver: {
                    name: driver.name,
                    address: driver.address || "Tdi City Mohali, Punjab",
                    profilePic: driver.profilePic,
                    isOnline: driver.status !== 'Offline',
                    status: driver.status
                },
                activeServicesCount: activeCount
            }
        });
    } catch (error) {
        console.error("Get Lab Dashboard Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get All Lab Assigned Orders for Phlebotomist (Includes collectionAttempt in select)
// @route   GET /driver/lab/orders/list?tab=Active
// @access  Private (Driver)
const getDriverOrders = async (req, res) => {
    try {
        const phlebotomistId = req.user.id;
        const { tab = 'Active' } = req.query;
        
        let query = { phlebotomistId };

        if (tab === 'Active') {
            query.status = { 
                $in: [
                    'Phlebotomist Assigned', 
                    'Arrived', 
                    'Sample Collected', 
                    'Sample on the way to lab' 
                ] 
            };
        } else if (tab === 'Complete') {
            query.status = { 
                $in: [
                    'Sample Delivered to Lab', 
                    'Sample Deposited', 
                    'Testing', 
                    'Report Generated', 
                    'Completed' 
                ] 
            };
        } else if (tab === 'Cancelled') {
            query.status = { $in: ['Cancelled', 'Sample Rejected', 'No-Show'] };
        }

        // 🚨 PROJECTION FIX: Added collectionAttempt, recollectionCount & sampleRejectionReason
        const orders = await LabBooking.find(query)
            .select('bookingId status collectionType address appointmentDate appointmentTime totalPrice billSummary createdAt sampleTransitStartedAt sampleDeliveredToLabAt collectionAttempt recollectionCount sampleRejectionReason')
            .sort({ createdAt: -1 })
            .lean();

        const formatted = orders.map(o => ({
            ...o,
            collectionAttempt: o.collectionAttempt || 1, // 👈 1 on first attempt, 2 on recollection
            recollectionCount: o.recollectionCount || 0
        }));

        return res.status(200).json({ 
            success: true, 
            count: formatted.length, 
            data: formatted 
        });
    } catch (error) { 
        console.error("Get Driver Orders Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Get Single Lab Booking Detail with Dual Destinations & Real Timestamps
// @route   GET /driver/lab/orders/detail/:id
// @access  Private (Driver)
const getOrderDetail = async (req, res) => {
    try {
        const targetId = req.params.id || req.params.bookingId;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(targetId);
        const query = isObjectId ? { _id: targetId } : { bookingId: String(targetId).trim() };

        const order = await LabBooking.findOne(query)
            .populate('userId', 'name phone address')
            .populate('labId', 'name phone address location profileImage')
            .populate('items.tests.testId', 'testName discountPrice amount sampleType')
            .populate('items.packages.packageId', 'packageName offerPrice mrp')
            .lean();

        if (!order) {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }

        // Ownership check
        if (order.phlebotomistId && String(order.phlebotomistId) !== String(driverId)) {
            return res.status(403).json({ success: false, message: "Access Denied: This task belongs to another phlebotomist." });
        }

        const labCoordinates = order.labId?.location?.coordinates || [
            order.labId?.location?.lng || 76.74,
            order.labId?.location?.lat || 30.69
        ];

        return res.status(200).json({
            success: true,
            data: {
                _id: order._id,
                bookingId: order.bookingId,
                status: order.status,
                collectionType: order.collectionType,
                collectionAttempt: order.collectionAttempt || 1, // 👈 Identifies current attempt
                recollectionCount: order.recollectionCount || 0,
                sampleRejectionReason: order.sampleRejectionReason || null,
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime,
                totalPrice: Number(order.totalPrice || order.billSummary?.totalAmount || 0),
                paymentMethod: order.paymentMethod || 'COD',
                paymentStatus: order.paymentStatus || 'Pending',
                isPaid: order.paymentStatus === 'Paid',

                address: {
                    name: order.address?.name || order.userId?.name || "Patient",
                    phone: order.address?.phone || order.userId?.phone || "",
                    houseNo: order.address?.houseNo || "",
                    city: order.address?.city || "Mohali",
                    pincode: order.address?.pincode || "",
                    lat: Number(order.address?.lat || 30.71),
                    lng: Number(order.address?.lng || 76.72)
                },
                assignedLab: {
                    _id: order.labId?._id,
                    name: order.labId?.name || "HK Central Lab",
                    phone: order.labId?.phone || "+919876543210",
                    address: order.labId?.address || "Mohali Center",
                    location: {
                        type: "Point",
                        coordinates: labCoordinates
                    }
                },

                patients: order.patients || [],
                items: order.items || { tests: [], packages: [] },

                createdAt: order.createdAt,
                startedAt: order.startedAt || null,
                arrivedAt: order.arrivedAt || null,
                collectedAt: order.collectedAt || null,
                sampleTransitStartedAt: order.sampleTransitStartedAt || null,
                sampleDeliveredToLabAt: order.sampleDeliveredToLabAt || null,
                depositedAt: order.depositedAt || order.sampleDeliveredToLabAt || null,
                labDepositName: order.labDepositName || null
            }
        });
    } catch (error) { 
        console.error("Get Order Detail Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};





// @desc    Get Assigned Lab's Authorized Tests and Packages Catalogue
// @route   GET /driver/lab/catalogue
// @access  Private (Driver)
const getLabCatalogue = async (req, res) => {
    try {
        const driverId = req.user.id;
        const driver = await Driver.findById(driverId).select('vendorId').lean();

        if (!driver || !driver.vendorId) {
            return res.status(400).json({ success: false, message: "Driver is not linked to any authorized laboratory." });
        }

        const labId = driver.vendorId;

        const [tests, packages] = await Promise.all([
            LabTest.find({ labId, isActive: true })
                .select('_id testName discountPrice amount sampleType')
                .sort({ testName: 1 })
                .lean(),
            LabPackage.find({ labId, isActive: true })
                .select('_id packageName offerPrice mrp totalTestsIncluded')
                .sort({ packageName: 1 })
                .lean()
        ]);

        const formattedTests = tests.map(t => ({
            _id: t._id,
            name: t.testName,
            price: Number(t.discountPrice || t.amount || 0),
            sampleType: t.sampleType || "Blood"
        }));

        const formattedPackages = packages.map(p => ({
            _id: p._id,
            name: p.packageName,
            price: Number(p.offerPrice || p.mrp || 0),
            totalTestsIncluded: p.totalTestsIncluded || 0
        }));

        return res.status(200).json({
            success: true,
            data: {
                tests: formattedTests,
                packages: formattedPackages
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Accept or Reject Lab Booking Offer (Atomic Conditional Race Lock)
// @route   POST /driver/lab/orders/respond/:id
// @access  Private (Driver)
const respondToOrder = async (req, res) => {
    try {
        const targetId = req.params.id || req.params.orderId || req.body.orderId;
        const { action, cancelReason, additionalComments } = req.body;
        const driverId = req.user.id;

        if (!targetId || !action) {
            return res.status(400).json({ success: false, message: "Booking ID and action ('Accept' or 'Reject') are required." });
        }

        const isObjectId = mongoose.isValidObjectId(targetId);
        const query = isObjectId ? { _id: targetId } : { bookingId: String(targetId).trim() };

        if (action === 'Accept') {
            const driver = await Driver.findById(driverId);
            if (driver.status === 'Busy') {
                return res.status(400).json({ success: false, message: "You are currently busy with another collection task." });
            }

            // LB-01 Atomic Lock: Only win offer if order is unassigned or assigned to this driver
            const order = await LabBooking.findOneAndUpdate(
                {
                    ...query,
                    status: { $in: ['Pending', 'Confirmed', 'Phlebotomist Assigned'] },
                    $or: [
                        { phlebotomistId: null },
                        { phlebotomistId: driverId }
                    ]
                },
                {
                    $set: {
                        phlebotomistId: driverId,
                        status: 'Phlebotomist Assigned'
                    }
                },
                { new: true }
            );

            // 409 Conflict if another phlebotomist claimed the offer first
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
                message: "Booking accepted.",
                data: {
                    _id: order._id,
                    bookingId: order.bookingId,
                    status: order.status
                }
            });
        }

        if (action === 'Reject') {
            await LabBooking.findOneAndUpdate(
                query,
                {
                    $addToSet: { rejectedBy: driverId },
                    $set: {
                        phlebotomistId: null,
                        status: 'Confirmed',
                        cancelReason: cancelReason || "Declined by phlebotomist",
                        noShowComments: additionalComments || ""
                    }
                }
            );

            // Keep driver Available
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });

            return res.status(200).json({ 
                success: true, 
                message: "Booking rejected." 
            });
        }

        return res.status(400).json({ success: false, message: "Invalid action. Use 'Accept' or 'Reject'." });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Phlebotomist starts journey to patient (Enforces that task is in 'Phlebotomist Assigned' stage)
// @route   PATCH /driver/lab/orders/start/:orderId
// @access  Private (Driver)
const startDelivery = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            ...(isObjectId ? { _id: orderId } : { bookingId: String(orderId).trim() }),
            phlebotomistId: driverId
        };

        const order = await LabBooking.findOne(query);
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found or not assigned to you." });
        }

        // Guard: A retired or completed trip cannot be re-started
        if (order.status !== 'Phlebotomist Assigned') {
            return res.status(400).json({
                success: false,
                message: `Cannot start trip. Current order status is '${order.status}'.`
            });
        }

        order.startedAt = new Date();
        await order.save();

        // Customer notification
        if (order.userId) {
            await sendPushNotification(
                order.userId,
                'user',
                "Phlebotomist On The Way! 🛵",
                "Your phlebotomist has started travelling to your address for blood sample collection.",
                { bookingId: String(order.bookingId), type: 'phlebotomist_started_travel' }
            );
        }

        return res.status(200).json({
            success: true,
            message: "Sample collection trip started!",
            data: {
                _id: order._id,
                bookingId: order.bookingId,
                status: order.status,
                startedAt: order.startedAt,
                collectionAttempt: order.collectionAttempt || 1
            }
        });
    } catch (error) {
        console.error("Start Delivery Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Phlebotomist arrives at patient destination
// @route   PATCH /driver/lab/orders/arrive/:orderId
// @access  Private (Driver)
const arriveAtLocation = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            ...(isObjectId ? { _id: orderId } : { bookingId: String(orderId).trim() }),
            phlebotomistId: driverId
        };

        const driver = await Driver.findById(driverId);
        const order = await LabBooking.findOne(query).populate('userId', 'fcmToken name phone');
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found or not assigned to you." });
        }

        // Guard: Must be coming from Phlebotomist Assigned stage
        if (order.status === 'Arrived') {
            const patientPhone = order.address?.phone || order.userId?.phone;
            const cleanPhone = patientPhone ? patientPhone.trim().replace(/\D/g, "").slice(-10) : "";
            return res.status(200).json({
                success: true,
                message: "Already arrived at location.",
                patientPhone: `+91${cleanPhone}`,
                bookingId: order.bookingId,
                collectionAttempt: order.collectionAttempt || 1
            });
        }

        if (order.status !== 'Phlebotomist Assigned') {
            return res.status(400).json({
                success: false,
                message: `Cannot mark arrived. Order is currently in '${order.status}' stage.`
            });
        }

        order.arrivedAt = new Date();
        order.status = 'Arrived';
        await order.save();

        const patientPhone = order.address?.phone || order.userId?.phone;
        const cleanPhone = patientPhone ? patientPhone.trim().replace(/\D/g, "").slice(-10) : "";
        const formattedPatientPhone = `+91${cleanPhone}`;

        if (order.userId?._id) {
            await sendPushNotification(
                order.userId._id,
                'user',
                "Phlebotomist Arrived! 🩸",
                `Phlebotomist ${driver?.name || ''} has arrived. Please share your pickup OTP.`,
                { bookingId: String(order.bookingId), type: 'lab_phlebotomist_arrived' }
            );
        }

        return res.status(200).json({ 
            success: true, 
            message: "Phlebotomist arrived at patient location.",
            patientPhone: formattedPatientPhone,
            bookingId: order.bookingId,
            collectionAttempt: order.collectionAttempt || 1
        });
    } catch (error) { 
        console.error("Arrive at Location Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};


// @desc    Phlebotomist Verifies Sample Collection OTP (Permanently destroys OTP & ends customer live tracking)
// @route   POST /driver/lab/orders/verify-otp
// @access  Private (Driver)
const verifySampleCollection = async (req, res) => {
    try {
        const { orderId, otp } = req.body || {};
        const driverId = req.user.id;

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId is required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            ...(isObjectId ? { _id: orderId } : { bookingId: String(orderId).trim() }),
            phlebotomistId: driverId
        };

        const order = await LabBooking.findOne(query).populate('userId', 'phone');
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found or not assigned to you." });
        }

        // Idempotency: If already collected in this attempt, return cleanly
        if (order.status === 'Sample Collected' || order.status === 'Sample on the way to lab') {
            return res.status(200).json({
                success: true,
                message: "Sample has already been collected and verified.",
                data: {
                    _id: order._id,
                    bookingId: order.bookingId,
                    status: order.status,
                    collectedAt: order.collectedAt,
                    collectionAttempt: order.collectionAttempt || 1
                }
            });
        }

        // Guard: Driver must be at Arrived stage to collect sample
        if (order.status !== 'Arrived') {
            return res.status(400).json({
                success: false,
                message: `Cannot verify sample collection. You must be at patient destination (Current status: '${order.status}').`
            });
        }

        // Verify OTP strictly
        const incomingOtp = String(otp || "").trim();
        const expectedOtp = order.tracking?.otp ? String(order.tracking.otp).trim() : null;

        const isMatch = (process.env.NODE_ENV === 'development' && incomingOtp === '123456') || 
                        (expectedOtp && incomingOtp === expectedOtp);

        if (!isMatch) {
            return res.status(400).json({ success: false, message: "Invalid OTP code entered." });
        }

        const now = new Date();
        order.status = 'Sample Collected';
        order.collectedAt = now;

        // BE-LAB-03: Destroy collection OTP immediately after verification
        if (order.tracking) {
            order.tracking.otp = null;
            order.tracking.otpInvalidatedAt = now;
        }

        await order.save();

        return res.status(200).json({ 
            success: true, 
            message: "Sample verified and collected successfully! Patient tracking has ended.", 
            data: {
                _id: order._id,
                bookingId: order.bookingId,
                status: order.status,
                collectedAt: now,
                collectionAttempt: order.collectionAttempt || 1
            } 
        });
    } catch (error) { 
        console.error("Verify Sample Collection Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};
// @desc    Phlebotomist starts journey from patient location to lab with collected samples
// @route   PATCH /driver/lab/orders/transit-to-lab/:orderId
// @access  Private (Driver)
const startSampleTransitToLab = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            ...(isObjectId ? { _id: orderId } : { bookingId: String(orderId).trim() }),
            phlebotomistId: driverId
        };

        const order = await LabBooking.findOne(query)
            .populate('userId', 'name phone fcmToken')
            .populate('labId', 'name');

        if (!order) {
            return res.status(404).json({ success: false, message: "Active booking order not found for this phlebotomist." });
        }

        if (order.status !== 'Sample Collected') {
            return res.status(400).json({ 
                success: false, 
                message: `Cannot start transit to lab. Current status is '${order.status}'. Please collect sample first.` 
            });
        }

        // Update status to 'Sample on the way to lab'
        order.status = 'Sample on the way to lab';
        order.sampleTransitStartedAt = new Date();
        await order.save();

        const driverName = req.user?.name || "Phlebotomist";

        // Notify Patient
        if (order.userId) {
            try {
                await sendPushNotification(
                    order.userId._id,
                    'user',
                    "🧪 Sample On The Way To Lab",
                    `Phlebotomist ${driverName} is now carrying your collected diagnostic sample to ${order.labId?.name || 'the testing laboratory'}.`,
                    {
                        type: 'LAB_SAMPLE_IN_TRANSIT',
                        serviceType: 'Lab',
                        bookingId: String(order.bookingId),
                        id: String(order._id),
                        status: 'Sample on the way to lab',
                        click_action: 'FLUTTER_NOTIFICATION_CLICK'
                    }
                );
            } catch (e) {
                console.error("Sample Transit Push Error:", e.message);
            }
        }

        res.status(200).json({ 
            success: true, 
            message: "Sample is now on the way to the laboratory.", 
            data: order 
        });
    } catch (error) {
        console.error("Start Sample Transit Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// @desc    Phlebotomist Deposits Sample at Lab (Persists depositedAt in UTC ISO 8601)
// @route   POST /driver/lab/orders/deliver-lab/:id
// @access  Private (Driver)
const deliverSampleToLab = async (req, res) => {
    try {
        const targetId = req.params.id || req.params.orderId;
        const { labDepositName } = req.body || {}; 
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(targetId);
        const query = {
            ...(isObjectId ? { _id: targetId } : { bookingId: String(targetId).trim() }),
            phlebotomistId: driverId
        };

        const order = await LabBooking.findOne(query).populate('userId', 'name phone fcmToken');
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found or unauthorized access." });
        }

        // Guard: Must have collected sample first
        const validDepositPreStates = ['Sample Collected', 'Sample on the way to lab'];
        if (!validDepositPreStates.includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot deposit sample at lab. Current status is '${order.status}'.`
            });
        }

        const now = new Date();
        const depositDesk = labDepositName || "Main Pathology Processing Desk";

        order.status = 'Sample Delivered to Lab';
        order.labDepositName = depositDesk;
        order.depositedAt = now;
        order.sampleDeliveredToLabAt = now;
        await order.save();

        // Release Phlebotomist back to Available
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available', isOnline: true } });

        // Alert Patient
        if (order.userId?._id) {
            try {
                await sendPushNotification(
                    order.userId._id,
                    'user',
                    "Sample Delivered to Lab 🏥",
                    `Your diagnostic sample has been safely deposited at ${depositDesk}. Testing will begin shortly.`,
                    { bookingId: String(order.bookingId), type: 'lab_sample_delivered' }
                );
            } catch (e) {}
        }

        return res.status(200).json({ 
            success: true, 
            message: "Sample delivered to lab successfully.", 
            data: {
                _id: order._id,
                bookingId: order.bookingId,
                status: "Sample Delivered to Lab",
                depositedAt: now.toISOString(),
                labDepositName: depositDesk,
                collectionAttempt: order.collectionAttempt || 1
            } 
        });
    } catch (error) { 
        console.error("Deliver Sample to Lab Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Create Fresh Diagnostic Booking from Patient's House (Links real Patient User ID)
// @route   POST /driver/lab/orders/create
// @access  Private (Driver)
const createBookingAtHome = async (req, res) => {
    try {
        const phlebotomistId = req.user.id;
        const driver = await Driver.findById(phlebotomistId);
        if (!driver) return res.status(404).json({ success: false, message: "Phlebotomist profile not found" });

        const { 
            name, dob, phone, gender, address, city, pincode, 
            testsSelected, 
            packagesSelected 
        } = req.body;

        if (!name || !phone) {
            return res.status(400).json({ success: false, message: "Patient Name and Phone number are required." });
        }

        const cleanPhone = String(phone).trim().replace(/\D/g, "").slice(-10);

        // 1. Find or create the Patient User Account so it doesn't link to Driver's ID
        let targetPatientUser = await User.findOne({ phone: cleanPhone });
        if (!targetPatientUser) {
            const tempPassword = await bcrypt.hash('Patient@123', 10);
            targetPatientUser = await User.create({
                name: name.trim(),
                phone: cleanPhone,
                countryCode: '+91',
                password: tempPassword,
                role: 'user',
                isPhoneVerified: true,
                profileStatus: 'Approved'
            });
        }

        const bookingId = "ORD-" + Math.random().toString(36).substring(2, 10).toUpperCase();

        let newOrder = await LabBooking.create({
            bookingId,
            userId: targetPatientUser._id, // 👈 Saved actual patient user account
            labId: driver.vendorId,        // Lab vendor
            bookingType: "Direct",
            patients: [{
                patientId: "Self",
                name: name.trim(),
                age: dob ? Math.max(1, new Date().getFullYear() - new Date(dob).getFullYear()) : 30,
                gender: gender || "Male",
                relation: "Self"
            }],
            items: {
                tests: Array.isArray(testsSelected) ? testsSelected.map(id => ({ testId: id })) : [],
                packages: Array.isArray(packagesSelected) ? packagesSelected.map(id => ({ packageId: id })) : []
            },
            collectionType: "Home Collection",
            address: {
                name: name.trim(),
                phone: cleanPhone,
                houseNo: address || "",
                city: city || "",
                pincode: pincode || "",
                addressType: "Home"
            },
            status: "Phlebotomist Assigned",
            phlebotomistId
        });

        newOrder = await recalculateBookingPrice(newOrder._id);

        res.status(201).json({ 
            success: true, 
            message: "Diagnostic booking registered and linked to patient account successfully!", 
            data: newOrder 
        });
    } catch (error) { 
        console.error("Create Booking At Home Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Add Family Members to Existing Doorstep Booking (Auto-generates required patientId)
// @route   POST /driver/lab/orders/add-family/:bookingId
// @access  Private (Driver)
const addFamilyToBooking = async (req, res) => {
    try {
        const { bookingId } = req.params;
        let { familyList } = req.body; 

        if (typeof familyList === 'string') {
            try { familyList = JSON.parse(familyList); } catch (e) {}
        }

        if (!Array.isArray(familyList) || familyList.length === 0) {
            return res.status(400).json({ success: false, message: "Valid non-empty familyList array is required." });
        }

        let order = await LabBooking.findById(bookingId);
        if (!order) return res.status(404).json({ success: false, message: "Booking not found." });

        // Ensure patientId is never null/undefined to prevent schema validation failure
        const formattedMembers = familyList.map((m, idx) => ({
            patientId: m.patientId ? String(m.patientId).trim() : `Fam-${Date.now()}-${idx + 1}`,
            name: m.name ? String(m.name).trim() : "Family Member",
            age: Number(m.age) || 30,
            gender: m.gender || "Male",
            relation: m.relation || "Family"
        }));

        if (!Array.isArray(order.patients)) {
            order.patients = [];
        }

        order.patients.push(...formattedMembers);
        await order.save();

        order = await recalculateBookingPrice(bookingId);

        res.status(200).json({ 
            success: true, 
            message: `${formattedMembers.length} family member(s) added successfully. Price updated.`, 
            data: order 
        });
    } catch (error) { 
        console.error("Add Family To Booking Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// Add New Tests/Packages Dynamically
const appendItemsToBooking = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { testIds, packageIds } = req.body; 

        let order = await LabBooking.findById(bookingId);
        if (!order) return res.status(404).json({ message: "Booking not found" });

        if (testIds) {
            const mappedTests = testIds.map(id => ({ testId: id }));
            order.items.tests.push(...mappedTests);
        }

        if (packageIds) {
            const mappedPkgs = packageIds.map(id => ({ packageId: id }));
            order.items.packages.push(...mappedPkgs);
        }

        await order.save();

        order = await recalculateBookingPrice(bookingId);

        res.json({ success: true, message: "Items successfully appended to booking", data: order });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


// @desc    Get Official Health Kangaroo Admin Support Contacts for Phlebotomist
// @route   GET /driver/lab/contact-admin
// @access  Private (Driver)
const getAdminContact = async (req, res) => {
    try {
        const emergencyContact = await EmergencyContact.findOne().sort({ createdAt: -1 }).lean();
        const footerConfig = await Footer.findOne().lean();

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

// @desc    Reassign Lab Order due to Driver Emergency (Blocks if blood sample is already in driver possession)
// @route   POST /driver/lab/orders/reassign-emergency
// @access  Private (Driver)
const reassignLabOrderDueToEmergency = async (req, res) => {
    try {
        const { bookingId, reason } = req.body;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const query = {
            ...(isObjectId ? { _id: bookingId } : { bookingId: String(bookingId).trim() }),
            phlebotomistId: driverId
        };

        const order = await LabBooking.findOne(query);
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found or unauthorized operation." });
        }

        // 🚨 SECURITY GUARD: Prevent driver from abandoning an order once physical blood sample is drawn!
        if (order.status === 'Sample Collected' || order.status === 'Sample on the way to lab') {
            return res.status(400).json({
                success: false,
                message: "Security Block: Patient sample has already been collected and is in your possession. You cannot drop this duty. Please deposit the sample at the laboratory or contact your lab supervisor immediately."
            });
        }

        const labId = order.labId;

        order.phlebotomistId = null;
        order.status = 'Confirmed'; 
        order.cancelReason = reason || "Emergency Release by Phlebotomist";
        
        if (!Array.isArray(order.rejectedBy)) {
            order.rejectedBy = [];
        }
        order.rejectedBy.push(driverId);
        await order.save();

        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available', isOnline: true } });

        // Alert Lab Vendor to reassign another staff
        if (labId) {
            try {
                await sendPushNotification(
                    labId,
                    'lab',
                    "⚠️ Phlebotomist Emergency Reported!",
                    `Phlebotomist reported emergency for Order #${order.bookingId}: "${reason || 'Emergency'}". Order returned to pool for reassignment.`,
                    { orderId: order._id.toString(), type: 'driver_emergency_dropped' }
                );
            } catch (e) {}
        }

        res.status(200).json({ 
            success: true, 
            message: "Lab collection duty released and Lab Vendor notified.", 
            data: order 
        });
    } catch (error) { 
        console.error("Reassign Lab Order Emergency Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Get Phlebotomist Service History (Includes Sample Delivered to Lab orders)
// @route   GET /driver/lab/orders/history
// @access  Private (Driver)
const getDriverHistory = async (req, res) => {
    try {
        const phlebotomistId = req.user.id;

        // 🚨 BUG FIX: Include 'Sample Delivered to Lab' and in-lab statuses in history
        const bookings = await LabBooking.find({
            phlebotomistId,
            status: { 
                $in: [
                    'Sample Delivered to Lab', 
                    'Sample Deposited', 
                    'Testing', 
                    'Report Generated', 
                    'Completed', 
                    'Cancelled', 
                    'No-Show'
                ] 
            }
        })
        .populate('userId', 'name phone')
        .sort({ updatedAt: -1 })
        .lean();

        const formattedHistory = bookings.map(bObj => {
            const formattedDate = bObj.appointmentDate 
                ? moment(bObj.appointmentDate).format('DD-MMMM-YYYY') 
                : moment(bObj.createdAt).format('DD-MMMM-YYYY');

            return {
                bookingId: bObj._id,
                orderId: bObj.bookingId || "N/A",
                patientName: bObj.patients && bObj.patients.length > 0 ? bObj.patients[0].name : "Self",
                mobileNo: bObj.address ? bObj.address.phone : (bObj.userId ? bObj.userId.phone : ""),
                location: bObj.address 
                    ? `${bObj.address.houseNo || ''}, ${bObj.address.city || ''}, ${bObj.address.pincode || ''}`.replace(/^, |, $/g, '') 
                    : "N/A",
                date: formattedDate,
                time: bObj.appointmentTime || "",
                status: bObj.status,
                totalPrice: bObj.totalPrice || bObj.billSummary?.totalAmount || 0,
                cancelReason: bObj.cancelReason || bObj.noShowComments || null,
                deliveredAt: bObj.sampleDeliveredToLabAt || bObj.depositedAt || null
            };
        });

        res.status(200).json({
            success: true,
            totalOrders: formattedHistory.length, 
            data: formattedHistory
        });
    } catch (error) {
        console.error("Get Driver History Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get Official Phlebotomist Partner Terms & Conditions
// @route   GET /driver/lab/terms
// @access  Private (Driver)
const getTermsAndConditions = async (req, res) => {
    try {
        const termsText = 
`Health Kangaroo Phlebotomist Partner Terms & Conditions

1. Diagnostic Sample Collection Protocol:
All biological specimens (blood, urine, swab) must be collected using sterile, single-use vacuum vials and labeled with the matching order barcode in the presence of the patient.

2. Mandatory Cold-Chain Transportation:
Samples requiring cold preservation must be stored immediately inside standard ice-pack collection bags at regulated temperatures (2°C - 8°C).

3. Sample Security & Handover Lock:
Once a sample has been verified and collected from the patient, the phlebotomist is strictly prohibited from abandoning or emergency-cancelling the task. All drawn samples must be transported directly to the designated laboratory processing center.

4. Doorstep Add-on Compliance:
Any extra tests or family members added at the doorstep must be logged and reconciled through the app prior to sample verification.`;

        return res.status(200).json({
            success: true,
            title: "Terms & Conditions",
            content: termsText
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Get About Page Document
const getAboutContent = async (req, res) => {
    try {
        const aboutText = `
            Health Kangaroo - One Stop Healthcare Solution
            
            Our Phlebotomist panel ensures seamless home diagnostic collections with dynamic tracking systems, verified OTP validations, and automated laboratory deposits workflows.
        `;

        res.json({
            success: true,
            title: "About Us",
            content: aboutText
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// @desc    Generate Doorstep Payment QR Code with Idempotent Retry Handling
// @route   POST /driver/lab/orders/doorstep-payment/:id
// @access  Private (Driver)
const createDoorstepOrder = async (req, res) => {
    try {
        const targetId = req.params.id || req.params.bookingId;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(targetId);
        const query = {
            ...(isObjectId ? { _id: targetId } : { bookingId: String(targetId).trim() }),
            phlebotomistId: driverId
        };

        const booking = await LabBooking.findOne(query).populate('labId', 'name bankDetails');
        if (!booking) {
            return res.status(404).json({ success: false, message: "Active booking not found or unauthorized access." });
        }

        if (booking.paymentStatus === 'Paid') {
            return res.status(400).json({ 
                success: false, 
                message: "This booking is already paid. Cannot create a new payment request." 
            });
        }

        const amountDue = Number(booking.totalPrice || booking.billSummary?.totalAmount || 0);
        if (amountDue <= 0) {
            return res.status(400).json({ success: false, message: "Amount due must be greater than zero." });
        }

        // Idempotency: If a Razorpay order was already generated in the last 15 minutes, reuse it
        let rzpOrderId = booking.paymentDetails?.razorpayOrderId;
        const lastPaidAt = booking.paymentDetails?.paidAt;
        const isRecentOrder = rzpOrderId && booking.updatedAt && (Date.now() - new Date(booking.updatedAt).getTime() < 14 * 60 * 1000);

        if (!isRecentOrder || !rzpOrderId) {
            const receiptId = `rcpt_${String(booking.bookingId).replace(/\D/g, '').slice(-6)}_${Date.now().toString().slice(-4)}`;
            const razorpayOrder = await createRazorpayOrder(amountDue, receiptId);
            rzpOrderId = razorpayOrder.id;

            if (!booking.paymentDetails) booking.paymentDetails = {};
            booking.paymentDetails.razorpayOrderId = rzpOrderId;
            await booking.save();
        }

        const merchantVpa = booking.labId?.bankDetails?.upiId || "healthkangaroo@icici";
        const merchantName = booking.labId?.name || "Health Kangaroo Lab";

        const upiUri = `upi://pay?pa=${merchantVpa}&pn=${encodeURIComponent(merchantName)}&am=${amountDue.toFixed(2)}&cu=INR&tr=${rzpOrderId}&tn=${encodeURIComponent('Lab Test ' + booking.bookingId)}`;
        const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(upiUri)}`;
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

        return res.status(200).json({
            success: true,
            data: {
                razorpayOrderId: rzpOrderId,
                qrString: upiUri,
                upiUri: upiUri,
                qrImageUrl: qrImageUrl,
                currency: "INR",
                amountDue: amountDue,
                expiresAt: expiresAt,
                qrExpiresAt: expiresAt
            }
        });
    } catch (error) {
        console.error("Doorstep Payment Creation Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const verifyDoorstepPayment = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        const driverId = req.user.id;

        const booking = await LabBooking.findOne({ _id: bookingId, phlebotomistId: driverId });
        if (!booking) return res.status(404).json({ success: false, message: "Active booking not found" });

        const isValid = verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);

        if (isValid) {
            const paymentDetails = await fetchAndMapRazorpayPayment(razorpay_payment_id, razorpay_signature);
            
            booking.paymentStatus = 'Paid';
            booking.paymentMethod = paymentDetails ? paymentDetails.method : 'Online';
            if (paymentDetails) {
                booking.paymentDetails = paymentDetails;
            } else {
                booking.paymentDetails = {
                    razorpayPaymentId: razorpay_payment_id,
                    razorpayOrderId: razorpay_order_id,
                    razorpaySignature: razorpay_signature,
                    status: 'captured',
                    paidAt: new Date()
                };
            }
            
            await booking.save();

            res.status(200).json({
                success: true,
                message: "Doorstep QR Payment verified and logged successfully!",
                data: booking
            });
        } else {
            res.status(400).json({
                success: false,
                message: "Invalid signature, verification failed."
            });
        }
    } catch (error) {
        console.error("Signature Verification Error:", error);
        res.status(500).json({ message: "Internal Server Error", error: error.message });
    }
};

// @desc    Phlebotomist Collects Doorstep Cash (Strictly Blocks Cash if Online Payment is Settled)
// @route   POST /driver/lab/orders/collect-cash/:bookingId
// @access  Private (Driver)
const collectCashPayment = async (req, res) => {
    try {
        const targetId = req.params.bookingId || req.params.id;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(targetId);
        const query = {
            ...(isObjectId ? { _id: targetId } : { bookingId: String(targetId).trim() }),
            phlebotomistId: driverId
        };

        const booking = await LabBooking.findOne(query);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Active booking not found or unauthorized access." });
        }

        // LB-02: Block cash collection if already paid online
        if (booking.paymentStatus === 'Paid' || booking.paymentDetails?.status === 'captured') {
            return res.status(400).json({
                success: false,
                message: "Payment is already marked Paid online. Collecting cash is blocked to prevent double-charging."
            });
        }

        const cashAmount = Number(booking.totalPrice || booking.billSummary?.totalAmount || 0);

        booking.paymentStatus = 'Paid';
        booking.paymentMethod = 'Cash';
        booking.paymentDetails = {
            method: 'Cash',
            amount: cashAmount,
            currency: 'INR',
            status: 'captured',
            paidAt: new Date()
        };
        await booking.save();

        return res.status(200).json({
            success: true,
            message: "Cash payment collected and booking settled successfully.",
            data: {
                _id: booking._id,
                bookingId: booking.bookingId,
                paymentMethod: "Cash",
                paymentStatus: "Paid",
                amountPaid: cashAmount
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};


// ==========================================
// 💡 6. NEW ADD-ONS: ACTIVE TESTS & PACKAGES LISTINGS (Screenshot 9, 10)
// ==========================================

// A. List Available Lab Tests (Figma Screenshot 9)
const getAvailableTests = async (req, res) => {
    try {
        const driverId = req.user.id;
        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Driver profile not found" });

        const { search } = req.query;
        let query = { labId: driver.vendorId, isActive: true };

        // Support dynamic text search matching Screenshot 9
        if (search) {
            query.testName = { $regex: search, $options: 'i' };
        }

        const tests = await LabTest.find(query);
        res.json({ success: true, count: tests.length, data: tests });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// B. List Available Lab Packages (Figma Screenshot 10 Selection support)
const getAvailablePackages = async (req, res) => {
    try {
        const driverId = req.user.id;
        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Driver profile not found" });

        const { search } = req.query;
        let query = { labId: driver.vendorId, isActive: true };

        if (search) {
            query.packageName = { $regex: search, $options: 'i' };
        }

        const packages = await LabPackage.find(query);
        res.json({ success: true, count: packages.length, data: packages });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// C. Get Single Package Detail with Populated Included Master Tests (Figma Screenshot 10 Checklist)
const getPackageDetail = async (req, res) => {
    try {
        const { packageId } = req.params;
        const packageData = await LabPackage.findById(packageId)
            .populate('tests', 'testName sampleType mainCategory'); // Populates test list included

        if (!packageData) {
            return res.status(404).json({ success: false, message: "Lab Package details not found" });
        }

        res.json({ success: true, data: packageData });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// Reject Lab Order with Reasons Form (Figma Screen 26 style)
// endpoint: PATCH /driver/lab/orders/reject-reason/:orderId
const rejectOrderWithReason = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { cancelReason, additionalComments } = req.body;
        const driverId = req.user.id;

        const order = await LabBooking.findByIdAndUpdate(orderId, {
            $addToSet: { rejectedBy: driverId },
            phlebotomistId: null,
            status: 'Confirmed', // Pool back to original pool
            cancelReason,
            noShowComments: additionalComments // Map custom comments safely
        }, { new: true });

        // Phlebotomist Driver status released back to Available
        await Driver.findByIdAndUpdate(driverId, { status: 'Available' });

        res.json({ success: true, message: "Collection duty rejected and pooled back successfully", data: order });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// @desc    Phlebotomist Reports Patient No-Show / Unreachable (Idempotent Safe)
// @route   POST /driver/lab/orders/no-response/:orderId
// @access  Private (Driver)
const reportNoResponse = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { noShowComments } = req.body || {}; 
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            ...(isObjectId ? { _id: orderId } : { bookingId: String(orderId).trim() }),
            phlebotomistId: driverId
        };

        const order = await LabBooking.findOne(query);
        if (!order) return res.status(404).json({ success: false, message: "Order not found or unauthorized access." });

        // Follow-Up 03: Idempotent check (Do not duplicate action or penalty)
        if (order.status === 'No-Show') {
            return res.status(200).json({
                success: true,
                message: "No-Show has already been recorded for this booking.",
                noShowFeeApplied: order.billSummary?.noShowFeeApplied || 0,
                data: order
            });
        }

        const totalPaid = Number(order.billSummary?.totalAmount || order.totalPrice || 0);
        let noShowFee = 0;

        const config = await NoShowConfig.findOne({ vendorType: 'Lab', isActive: true });
        if (config && config.chargeValue > 0) {
            noShowFee = config.chargeType === 'Percentage'
                ? Math.round((totalPaid * config.chargeValue) / 100)
                : Math.min(config.chargeValue, totalPaid);
        }

        order.status = 'No-Show';
        order.noShowComments = noShowComments || "Patient not responding at doorstep.";
        order.cancelReason = "No Show - Patient Unreachable";
        
        if (!order.billSummary) order.billSummary = {};
        order.billSummary.noShowFeeApplied = noShowFee;
        order.billSummary.refundAmount = Math.max(0, totalPaid - noShowFee);

        // BE-LAB-03: Strip collection OTP on No-Show
        if (order.tracking) {
            order.tracking.otp = null;
            order.tracking.otpInvalidatedAt = new Date();
        }

        if (order.paymentStatus === 'Paid') {
            order.paymentStatus = (totalPaid - noShowFee) > 0 ? 'Refund-Initiated' : 'Refunded';
        }

        await order.save();

        // Release Phlebotomist driver back to Available
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available', isOnline: true } });

        return res.status(200).json({ 
            success: true, 
            message: "Home Collection No-Show logged successfully. Phlebotomist released.", 
            noShowFeeApplied: noShowFee,
            data: order 
        });
    } catch (error) { 
        console.error("Report No Response Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};

module.exports = {
    forgotPassword,
    verifyForgotOtp,
    resetPassword,
    changePassword,
    updateProfile,getLatestDriverProfileRequest,
    toggleDriverStatus,
    getLabDashboard,
    getDriverOrders,
    getOrderDetail,
    getLabCatalogue,
    respondToOrder,
    startDelivery,
    arriveAtLocation,
    verifySampleCollection,
    startSampleTransitToLab,deliverSampleToLab,
    reportNoResponse,
    createBookingAtHome,
    addFamilyToBooking,
    appendItemsToBooking,
    getAdminContact,
    reassignLabOrderDueToEmergency,
    getDriverHistory,
    getTermsAndConditions,
    getAboutContent,
    createDoorstepOrder,
    verifyDoorstepPayment,
    collectCashPayment,

    // Missing listings exports shamil
    getAvailableTests,
    getAvailablePackages,
    getPackageDetail,
    rejectOrderWithReason
};