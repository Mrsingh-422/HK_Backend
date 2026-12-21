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


// ==========================================
// 2. ORDER WORKFLOW MANAGEMENT
// ==========================================
// Get Pharmacy Driver Dashboard Overview (Figma Screen 2, 3 Map Card)
const getPharmacyDashboard = async (req, res) => {
    try {
        const driverId = req.user.id;

        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Pharmacy driver account not found" });

        // Count active deliveries (Delivered are completed, hence not counted in active)
        const activeCount = await PharmacyBooking.countDocuments({
            driverId,
            deliveryStatus: { $in: ['Accepted', 'OutForDelivery', 'ReachedLocation'] }
        });

        res.json({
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
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get Orders List with Status Filters (Figma Screen 6)
const getDriverOrders = async (req, res) => {
    try {
        const driverId = req.user.id;
        const orders = await PharmacyBooking.find({ driverId })
            .select('orderId status deliveryStatus collectionType address billSummary createdAt')
            .sort({ createdAt: -1 });
        res.json({ success: true, data: orders });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Get Single Order Detail (Figma Screen 17, 18)
const getOrderDetail = async (req, res) => {
    try {
        const { orderId } = req.params;
        const order = await PharmacyBooking.findById(orderId)
            .populate('userId', 'name phone')
            .populate('items.medicineId', 'name basePrice');

        if (!order) return res.status(404).json({ message: "Order not found" });
        res.json({ success: true, data: order });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Accept / Reject Order Assignment (Figma Screen 6 "Accept" Action)
const respondToOrder = async (req, res) => {
    try {
        const { orderId, action } = req.body; 
        const driverId = req.user.id;

        const driver = await Driver.findById(driverId);
        if (action === 'Accept' && driver.status !== 'Available') {
            return res.status(400).json({ success: false, message: "You are currently Busy with another delivery." });
        }

        const order = await PharmacyBooking.findById(orderId);
        if (!order) return res.status(404).json({ message: "Order not found" });

        if (action === 'Accept') {
            order.deliveryStatus = 'Accepted';
            await Driver.findByIdAndUpdate(driverId, { status: 'Busy' });
            await order.save();
        } else {
            await PharmacyBooking.findByIdAndUpdate(orderId, {
                $addToSet: { rejectedBy: driverId },
                driverId: null,
                deliveryStatus: 'PendingAssignment'
            });
        }

        res.json({ success: true, message: `Order ${action}ed successfully` });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Start Trip (Figma Screen 6 "Start" Button Action)
const startDelivery = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const driver = await Driver.findById(driverId);
        const order = await PharmacyBooking.findById(orderId).populate('userId', 'fcmToken name');
        if (!order) return res.status(404).json({ message: "Order not found" });

        if (!order.driverId || order.driverId.toString() !== driverId) {
            return res.status(403).json({ message: "Unauthorized operation" });
        }

        order.deliveryStatus = 'OutForDelivery';
        order.status = 'Shipped';
        order.startedAt = new Date();
        await order.save();

        // 🚨 PATIENT ALERT: Order is on the way!
        if (order.userId) {
            await sendPushNotification(
                order.userId._id,
                'user',
                "Order Out for Delivery! 🚚",
                `Delivery partner ${driver?.name || ''} is on the way with your medicine parcel.`,
                { orderId: order._id.toString(), type: 'order_out_for_delivery' }
            );
        }

        res.json({ success: true, message: "Delivery route started!", data: order });
    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};


// ==========================================
// 1. ARRIVED AT CUSTOMER LOCATION (Returns Customer Phone for Firebase SMS)
// Endpoint: PATCH /driver/pharmacy/orders/arrive/:orderId
// ==========================================
const arriveAtLocation = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const driver = await Driver.findById(driverId);
        const order = await PharmacyBooking.findById(orderId).populate('userId', 'fcmToken name phone');
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.driverId || order.driverId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized operation" });
        }

        order.deliveryStatus = 'ReachedLocation';
        order.arrivedAt = new Date();
        await order.save();

        // Customer contact for Firebase SMS
        const customerPhone = order.address?.phone || order.userId?.phone;
        const cleanPhone = customerPhone ? customerPhone.trim().replace(/\D/g, "").slice(-10) : "";
        const formattedCustomerPhone = `+91${cleanPhone}`;

        // Send Push Notification to Customer that driver reached
        if (order.userId) {
            await sendPushNotification(
                order.userId._id,
                'user',
                "Delivery Partner Arrived! 📦",
                `Delivery partner ${driver?.name || ''} is at your doorstep. Please share the SMS verification OTP upon receiving medicines.`,
                { orderId: order._id.toString(), type: 'pharmacy_driver_arrived' }
            );
        }

        res.json({ 
            success: true, 
            message: "Driver arrived at doorstep. Trigger Firebase SMS OTP to customer's phone.", 
            customerPhone: formattedCustomerPhone, // 👈 Driver App uses this phone to trigger Firebase SMS
            orderId: order.orderId 
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// ==========================================
// 2. VERIFY FIREBASE OTP & COMPLETE DELIVERY (With Proof Photos & Auto COD)
// Endpoint: POST /driver/pharmacy/orders/verify-otp
// ==========================================
const verifyOtpAndDeliver = async (req, res) => {
    try {
        const { orderId, idToken, otp } = req.body;
        const driverId = req.user.id;

        const order = await PharmacyBooking.findById(orderId).populate('userId', 'phone');
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.driverId || order.driverId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized operation" });
        }

        const customerPhone = order.address?.phone || order.userId?.phone;
        const cleanCustomerPhone = customerPhone ? customerPhone.trim().replace(/\D/g, "").slice(-10) : "";

        // 🚨 1. REAL FIREBASE 6-DIGIT SMS OTP VERIFICATION
        if (process.env.NODE_ENV === 'production' || (idToken && idToken.trim() !== "")) {
            if (!idToken) {
                return res.status(400).json({ 
                    success: false, 
                    message: "Firebase idToken is required for doorstep verification." 
                });
            }

            const verification = await verifyFirebasePhoneToken(idToken, cleanCustomerPhone);
            if (!verification.success) {
                return res.status(400).json({ success: false, message: verification.message });
            }
        } else if (otp) {
            // Local dev fallback if idToken is not sent
            if (otp !== '123456' && order.deliveryOTP !== otp) {
                return res.status(400).json({ success: false, message: "Invalid Dev OTP (Use 123456 in development)." });
            }
        } else {
            return res.status(400).json({ success: false, message: "Verification token (idToken) is required." });
        }

        // 🚨 2. Capture Multiple Proof Photos
        let deliveryProofs = [];
        if (req.files?.deliveryPic && req.files.deliveryPic.length > 0) {
            deliveryProofs = req.files.deliveryPic.map(f => f.path.replace(/\\/g, "/"));
        } else if (req.files?.pickupPhotos && req.files.pickupPhotos.length > 0) {
            deliveryProofs = req.files.pickupPhotos.map(f => f.path.replace(/\\/g, "/"));
        }

        if (deliveryProofs.length > 0) {
            order.deliveryProofPic = deliveryProofs[0];
            order.deliveryProofPics = deliveryProofs;
        }

        order.deliveryStatus = 'Delivered';
        order.status = 'Delivered';
        order.deliveredAt = new Date();
        order.deliveryOTP = null;

        // Auto-mark COD as Paid upon verified doorstep handover
        if (order.paymentMethod === 'COD') {
            order.paymentStatus = 'Paid';
            if (!order.paymentDetails) order.paymentDetails = {};
            order.paymentDetails.status = 'captured';
            order.paymentDetails.paidAt = new Date();
            order.paymentDetails.method = 'COD';
        }

        await order.save();

        // Release Driver back to Available
        await Driver.findByIdAndUpdate(driverId, { status: 'Available' });

        res.json({ 
            success: true, 
            message: "Delivery verified via Firebase OTP & parcel handed over successfully!", 
            data: order 
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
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

// REASSIGN PHARMACY ORDER DUE TO EMERGENCY (With Pharmacy Vendor Push Alert)
// Endpoint: POST /driver/pharmacy/reassign-emergency
const reassignOrderDueToEmergency = async (req, res) => {
    try {
        const { orderId, reason } = req.body;
        const driverId = req.user.id;

        const driver = await Driver.findById(driverId);
        const order = await PharmacyBooking.findById(orderId);
        if (!order) return res.status(404).json({ message: "Order not found" });

        if (!order.driverId || order.driverId.toString() !== driverId) {
            return res.status(403).json({ message: "Unauthorized." });
        }

        const pharmacyId = order.pharmacyId;

        order.driverId = null;
        order.deliveryStatus = 'PendingAssignment';
        order.rejectedBy.push(driverId);
        order.cancelReason = reason || "Emergency Release";
        await order.save();

        await Driver.findByIdAndUpdate(driverId, { status: 'Available' });

        // 🚨 CRITICAL FIX: Alert Pharmacy Store that courier dropped parcel
        if (pharmacyId) {
            await sendPushNotification(
                pharmacyId,
                'pharmacy',
                "⚠️ Delivery Courier Emergency!",
                `Delivery partner ${driver?.name || ''} released Order #${order.orderId} due to emergency: "${reason || 'N/A'}". Please re-assign another driver.`,
                { orderId: order._id.toString(), type: 'courier_emergency_dropped' }
            );
        }

        res.json({ success: true, message: "Emergency reported. Order released and Pharmacy notified.", data: order });
    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};

// ==========================================
// 4. MISSING HISTORY & LEGAL APIs (Figma Sidebar Screens)
// ==========================================

// A. Get Pharmacy Driver Delivery History
const getDriverHistory = async (req, res) => {
    try {
        const driverId = req.user.id;

        // Delivered aur Cancelled bookings fetch karna
        const bookings = await PharmacyBooking.find({
            driverId,
            status: { $in: ['Delivered', 'Cancelled'] }
        })
        .populate('userId', 'name phone')
        .sort({ updatedAt: -1 });

        const formattedHistory = bookings.map(b => {
            const bObj = b.toObject();
            
            const formattedDate = bObj.createdAt 
                ? moment(bObj.createdAt).format('DD-MMMM-YYYY') 
                : "";

            return {
                bookingId: bObj._id,
                orderId: bObj.orderId || "N/A",
                patientName: bObj.address ? bObj.address.name : (bObj.userId ? bObj.userId.name : "Self"),
                mobileNo: bObj.address ? bObj.address.phone : (bObj.userId ? bObj.userId.phone : ""),
                location: bObj.address 
                    ? `${bObj.address.houseNo}, ${bObj.address.sector}, ${bObj.address.city}` 
                    : "N/A",
                date: formattedDate,
                time: bObj.appointmentTime || "",
                status: bObj.status,
                totalPrice: bObj.billSummary ? bObj.billSummary.totalAmount : 0,
                cancelReason: bObj.returnReason || bObj.cancelReason || null
            };
        });

        res.json({
            success: true,
            totalOrders: formattedHistory.length, // Figma list header
            data: formattedHistory
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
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

// C. Get About Page Document
const getAboutContent = async (req, res) => {
    try {
        const aboutText = `
            Health Kangaroo - One Stop Healthcare Solution
            
            Our Pharmacy Delivery panel handles secure door-to-door medicine drops, customer signature verifications, dynamic trip routing, and return order management.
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


// @desc    Report Pharmacy Delivery No-Show (Supports both MongoDB _id & custom orderId)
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
        const query = {
            driverId: courierId,
            status: { $in: ['Placed', 'Shipped', 'Packed'] },
            ...(isObjectId ? { _id: orderId } : { orderId: String(orderId).trim() })
        };

        const order = await PharmacyBooking.findOne(query);

        if (!order) {
            return res.status(404).json({ 
                success: false, 
                message: "Active delivery order not found for this driver." 
            });
        }

        const totalPaid = order.billSummary?.totalAmount || 0;
        let noShowFee = 0;

        const config = await NoShowConfig.findOne({ vendorType: 'Pharmacy', isActive: true });
        if (config && config.chargeValue > 0) {
            noShowFee = config.chargeType === 'Percentage'
                ? Math.round((totalPaid * config.chargeValue) / 100)
                : Math.min(config.chargeValue, totalPaid);
        }

        order.status = 'No-Show';
        order.deliveryStatus = 'UserUnreachable';
        if (!order.billSummary) order.billSummary = {};
        order.billSummary.noShowFeeApplied = noShowFee;
        order.paymentStatus = noShowFee > 0 ? 'Refund-Initiated' : 'Refunded';
        order.cancelReason = comments || "Customer unreachable at delivery destination.";

        // Return reserved medicines back to pharmacy inventory
        for (const item of order.items) {
            if (item.medicineId) {
                await MedicineInventory.findOneAndUpdate(
                    { pharmacyId: order.pharmacyId, medicineId: item.medicineId },
                    { $inc: { stock_quantity: item.quantity || 1 }, $set: { is_available: true } }
                );
            }
        }

        await Driver.findByIdAndUpdate(courierId, { status: 'Available', isOnline: true });
        await order.save();

        res.status(200).json({ 
            success: true, 
            message: "Medicine Delivery No-Show logged. Stock returned to inventory.", 
            noShowFeeApplied: noShowFee,
            data: order 
        });
    } catch (error) {
        console.error("Report Pharmacy No-Show Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// =============================== RETURN PICKUP TASKS ==============================
// =========================================================================
// 1. GET DRIVER'S ASSIGNED RETURN TASKS
// Endpoint: GET /driver/pharmacy/return-pickups/my-tasks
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

        res.json({
            success: true,
            count: tasks.length,
            data: tasks
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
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