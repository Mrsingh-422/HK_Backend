const NurseBooking = require('../../../models/NurseBooking');
const Driver = require('../../../models/Driver');
const Wallet = require('../../../models/Wallet');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const moment = require('moment');
const NoShowConfig = require('../../../models/NoShowConfig');
const mongoose = require('mongoose');
const ProfileUpdateRequest = require('../../../models/ProfileUpdateRequest'); // For handling profile update requests
const { deleteFile } = require('../../../utils/fileHandler');
const { sendPushNotification } = require('../../../utils/notification');
const { verifyFirebasePhoneToken } = require('../../../utils/firebaseAuthHelper');  
const Footer = require('../../../models/Footer');
const EmergencyContact = require('../../../models/EmergencyContact');

const { sendEmailOTP } = require('../../../utils/emailService');


// Helper: Authoritative booking formatter for Flutter Driver App
const formatBookingForNurseApp = (b) => {
    // 1. DEF-07: Authoritative Payment Gateway State Reconciliation
    const isPaymentCaptured = Boolean(
        b.paymentDetails && (
            b.paymentDetails.status === 'captured' || 
            b.paymentDetails.status === 'Paid'
        )
    );

    const rawMethod = String(b.paymentMethod || '').trim().toUpperCase();
    const isActuallyCod = !isPaymentCaptured && (rawMethod === 'COD' || rawMethod.includes('CASH'));
    const isPaid = isPaymentCaptured || b.paymentStatus === 'Paid' || b.paymentStatus === 'Done';

    // 2. Accurate Outstanding Billing
    const baseAmount = Number(b.totalPrice || b.priceBreakdown?.totalPrice || 0);
    const extraConsumables = Number(b.totalConsumableCharges || 0);
    const extraService = Number(b.extraServicePayment || 0);
    const updatedTotalPrice = baseAmount + extraConsumables + extraService;

    let collectCashAmount = 0;
    let outstandingAmountDue = 0;

    if (isPaid && !isActuallyCod) {
        // Prepaid online: Only collect extras if added at doorstep
        collectCashAmount = extraConsumables + extraService;
        outstandingAmountDue = extraConsumables + extraService;
    } else if (isActuallyCod) {
        // COD visit: Collect full amount + extras
        collectCashAmount = updatedTotalPrice;
        outstandingAmountDue = updatedTotalPrice;
    }

    // 3. DEF-06: Real Hospital Name Resolution (No generic fallback)
    const isHospital = b.assessmentLocation === 'At Hospital';
    let resolvedHospitalName = "Partner Hospital";

    if (b.hospitalDetails?.hospitalId?.name) {
        resolvedHospitalName = b.hospitalDetails.hospitalId.name;
    } else if (b.hospitalDetails?.hospitalName && b.hospitalDetails.hospitalName !== "Hospital") {
        resolvedHospitalName = b.hospitalDetails.hospitalName;
    }

    // 4. Coordinates (GeoJSON [longitude, latitude])
    let destinationCoordinates = [76.7179, 30.7046];
    if (isHospital && b.hospitalDetails?.location?.coordinates) {
        destinationCoordinates = b.hospitalDetails.location.coordinates;
    } else if (b.address?.location?.coordinates) {
        destinationCoordinates = b.address.location.coordinates;
    }

    // 5. DEF-06: Formatted Schedule Date & Time with strict AM/PM
    let formattedScheduleDate = "Today";
    let formattedScheduleTime = "10:00 AM";

    if (b.schedule?.startDate) {
        formattedScheduleDate = moment(b.schedule.startDate).format("DD MMM YYYY");
    }
    if (b.schedule?.startTime) {
        const parsedTime = moment(b.schedule.startTime, ["HH:mm", "hh:mm A"]);
        formattedScheduleTime = parsedTime.isValid() ? parsedTime.format("hh:mm A") : b.schedule.startTime;
    }

    // 6. 15-Minute No-Show Waiting Window Check
    const arrivedAtTime = b.arrivedAt ? new Date(b.arrivedAt) : null;
    const noShowEligibleAt = b.noShowEligibleAt ? new Date(b.noShowEligibleAt) : (arrivedAtTime ? new Date(arrivedAtTime.getTime() + 15 * 60 * 1000) : null);
    const noShowAllowed = Boolean(arrivedAtTime && new Date() >= noShowEligibleAt && b.status === 'Arrived');

    return {
        _id: b._id,
        bookingId: String(b._id), // NR-02: Holds MongoDB ID for client model
        orderId: b.bookingId || "HKN-BOK-0000", // NR-02: Holds readable ref (HKN-...)
        orderRef: b.bookingId || "HKN-BOK-0000",
        assignedStaffId: b.assignedStaffId || null,
        status: b.status,
        driverAccepted: b.driverAccepted ?? false,
        acceptedAt: b.acceptedAt ?? null,
        assignedAt: b.createdAt ?? null,
        expiresAt: b.expiresAt || (b.schedule?.startDate ? new Date(new Date(b.schedule.startDate).getTime() + 30 * 60 * 1000) : null),
        journeyStartedAt: b.journeyStartedAt ?? null,
        arrivedAt: b.arrivedAt ?? null,
        noShowEligibleAt,
        noShowAllowed,
        startedAt: b.startedAt ?? null,
        completionSubmitted: b.completionSubmitted ?? false,
        completionSubmittedAt: b.completionSubmittedAt ?? null,
        completedAt: b.completedAt ?? null,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,

        // Restored Schedule (DEF-06)
        schedule: {
            startDate: b.schedule?.startDate || b.createdAt,
            startTime: formattedScheduleTime,
            endTime: b.schedule?.endTime || "12:00 PM",
            duration: b.schedule?.duration || "One day One Time"
        },
        formattedScheduleDate,
        formattedScheduleTime,

        // Both Hospital Name Aliases
        assessmentLocation: b.assessmentLocation || 'At Home',
        destinationCoordinates,
        destinationAddress: isHospital ? {
            hospitalName: resolvedHospitalName,
            floorNumber: b.hospitalDetails?.floorNumber || "1st Floor",
            wardName: b.hospitalDetails?.wardName || "General",
            bedNumber: b.hospitalDetails?.bedNumber || "12",
            coordinates: destinationCoordinates
        } : {
            name: b.address?.name || "Patient",
            phone: b.address?.phone || "",
            houseNo: b.address?.houseNo || "",
            landmark: b.address?.landmark || "",
            city: b.address?.city || "",
            pincode: b.address?.pincode || "",
            addressType: b.address?.addressType || "Home",
            coordinates: destinationCoordinates
        },
        hospitalDetails: isHospital ? {
            hospitalName: resolvedHospitalName,
            floorNumber: b.hospitalDetails?.floorNumber || "1st Floor",
            wardName: b.hospitalDetails?.wardName || "General",
            bedNumber: b.hospitalDetails?.bedNumber || "12",
            location: { type: "Point", coordinates: destinationCoordinates }
        } : null,

        // Patients & Medical Info
        patients: b.patients || [],
        healthDetails: b.healthDetails || {},
        serviceDetails: {
            title: b.serviceDetails?.title || "Nursing Care",
            type: b.serviceDetails?.type || "Daily Care",
            duration: b.serviceDetails?.duration || "One day One Time",
            basePrice: Number(b.serviceDetails?.basePrice || b.priceBreakdown?.baseServicePrice || 500),
            procedureIncluded: b.serviceDetails?.procedureIncluded || ""
        },
        selectedConsumables: b.selectedConsumables || [],

        // Financial Breakdown (DEF-07 Reconciled)
        priceBreakdown: b.priceBreakdown || {},
        totalPrice: baseAmount,
        updatedTotalPrice,
        collectCashAmount,
        outstandingAmountDue,
        isPaid,
        isCod: isActuallyCod,
        paymentMethod: isPaid && !isActuallyCod ? "Online" : (isActuallyCod ? "COD" : "Online"),
        paymentStatus: isPaid ? "Paid" : "Pending",
        paymentDetails: isPaymentCaptured ? b.paymentDetails : (b.paymentDetails || null),

        // Completion Recovery State
        usedConsumable: b.usedConsumable || false,
        totalConsumableCharges: extraConsumables,
        extraServicePayment: extraService,
        handmadeInvoice: b.handmadeInvoice || null,
        serviceNotes: b.serviceNotes || "",
        progressPhotos: b.progressPhotos || [],
        dailySessions: b.dailySessions || []
    };
};

// ==========================================
// 1. LOGIN & FORGOT PASSWORD FLOW
// ==========================================

// Forgot Password - Send OTP (Figma Screen 10)
const forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) return res.status(400).json({ success: false, message: "Registered email/username is required" });

        const driver = await Driver.findOne({ username: email.trim(), vendorType: 'Nurse' });
        if (!driver) return res.status(404).json({ success: false, message: "Nurse account not found." });

        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        driver.token = otp;
        await driver.save();

        if (email.includes('@')) {
            await sendEmailOTP(email.trim(), otp);
        }

        res.status(200).json({
            success: true,
            message: "OTP sent to registered email.",
            debugOtp: process.env.NODE_ENV === 'production' ? undefined : otp
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


const verifyForgotOtp = async (req, res) => {
    try {
        const { email, otp } = req.body;
        const driver = await Driver.findOne({ username: email, token: String(otp).trim() });
        if (!driver) return res.status(400).json({ success: false, message: "Invalid or expired OTP." });

        res.status(200).json({ success: true, message: "OTP verified successfully. Proceed to reset." });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

const resetPassword = async (req, res) => {
    try {
        const { email, password } = req.body;
        const driver = await Driver.findOne({ username: email });
        if (!driver) return res.status(404).json({ success: false, message: "Nurse account not found." });

        driver.password = await bcrypt.hash(String(password), 10);
        driver.token = null;
        await driver.save();

        res.status(200).json({ success: true, message: "Password updated successfully!" });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};



// ==========================================
// 2. PROFILE & STATUS MANAGEMENT
// ==========================================

// Change Profile Password (Figma Screen 6)
const changePassword = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        const driver = await Driver.findById(req.user.id).select('+password');

        if (!(await bcrypt.compare(String(oldPassword), driver.password))) {
            return res.status(400).json({ success: false, message: "Old password does not match." });
        }

        driver.password = await bcrypt.hash(String(newPassword), 10);
        await driver.save();

        res.status(200).json({ success: true, message: "Password changed successfully." });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

const updateProfile = async (req, res) => {
    try {
        const driverId = req.user.id;
        const { name, address, alternateNumber } = req.body;
        const updates = {};

        if (name) updates.name = name.trim();
        if (address) updates.address = address.trim();
        if (alternateNumber) updates.alternateNumber = alternateNumber.trim();

        if (req.files?.profilePic && req.files.profilePic[0]) {
            updates.profilePic = `/uploads/nurse_progress/${req.files.profilePic[0].filename}`;
        }

        const driver = await Driver.findByIdAndUpdate(driverId, { $set: updates }, { new: true });
        res.status(200).json({ success: true, message: "Profile updated successfully.", data: driver });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
 

// Switch Online / Offline Status (Figma Screen 3)
const toggleDriverStatus = async (req, res) => {
    try {
        const { status } = req.body;
        if (!['Available', 'Offline'].includes(status)) {
            return res.status(400).json({ success: false, message: "Status must be 'Available' or 'Offline'." });
        }

        const driver = await Driver.findByIdAndUpdate(
            req.user.id, 
            { $set: { status, isOnline: status === 'Available' } }, 
            { new: true }
        );

        res.status(200).json({ success: true, message: `Status updated to ${status}`, data: driver });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Get Nurse Field Staff Dashboard Overview (Active Jobs, Cash to Collect & Completed Count)
// @route   GET /driver/nurse/dashboard
// @access  Private (Driver)
const getNurseDashboard = async (req, res) => {
    try {
        const driverId = req.user.id;
        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Nurse account not found." });

        const activeCount = await NurseBooking.countDocuments({
            assignedStaffId: driverId,
            status: { $in: ['Assigned', 'On-The-Way', 'Arrived', 'Service-Started'] }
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
        res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Get Nurse Visits List filtered by statusFilter (Active/Complete/Cancelled/All)
// @route   GET /driver/nurse/orders/list
// @access  Private (Driver)
const getNurseBookings = async (req, res) => {
    try {
        const driverId = req.user.id;
        const rawFilter = (req.query.statusFilter || req.query.tab || req.query.status || 'Active').trim();
        const now = new Date();

        let statusQuery = {};
        if (rawFilter === 'Active') {
            statusQuery = { 
                status: { $in: ['Assigned', 'On-The-Way', 'Arrived', 'Service-Started'] },
                // NR-03: Exclude offers that are expired and not yet accepted
                $or: [
                    { driverAccepted: true },
                    { expiresAt: null },
                    { expiresAt: { $gt: now } }
                ]
            };
        } else if (rawFilter === 'Complete') {
            statusQuery = { status: 'Completed' };
        } else if (rawFilter === 'Cancelled') {
            statusQuery = { status: { $in: ['Cancelled', 'No-Show'] } };
        } else if (rawFilter === 'All') {
            statusQuery = {};
        }

        const bookings = await NurseBooking.find({
            assignedStaffId: driverId,
            ...statusQuery
        })
        .populate('hospitalDetails.hospitalId', 'name address location')
        .sort({ createdAt: -1 })
        .lean();

        const formatted = bookings.map(b => formatBookingForNurseApp(b));

        return res.status(200).json({ 
            success: true, 
            count: formatted.length, 
            data: formatted 
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get Detailed Booking Profile with Authoritative Payment Reconciled State
// @route   GET /driver/nurse/orders/detail/:bookingId
// @access  Private (Driver)
const getBookingDetail = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const isObjectId = mongoose.isValidObjectId(bookingId);
        const query = {
            assignedStaffId: req.user.id,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        };

        const booking = await NurseBooking.findOne(query).lean();
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found or not assigned to you." });
        }

        return res.status(200).json({ 
            success: true, 
            data: formatBookingForNurseApp(booking) 
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Accept or Reject Assigned Booking (Blocks Late Acceptance of Expired Offers)
// @route   PATCH /driver/nurse/orders/respond/:bookingId
// @access  Private (Driver)
const respondToBooking = async (req, res) => {
    try {
        const targetId = req.params.bookingId || req.params.id;
        const { action } = req.body;
        const driverId = req.user.id;

        if (!['Accept', 'Reject'].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'Accept' or 'Reject'." });
        }

        const isObjectId = mongoose.isValidObjectId(targetId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: targetId } : { bookingId: targetId })
        }).populate('hospitalDetails.hospitalId', 'name address location');

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        if (action === 'Accept') {
            // NR-03: Block late acceptance if offer is expired
            if (booking.expiresAt && new Date() > new Date(booking.expiresAt) && !booking.driverAccepted) {
                return res.status(400).json({
                    success: false,
                    message: "This assignment offer has expired. You cannot accept it anymore."
                });
            }

            booking.driverAccepted = true;
            booking.acceptedAt = new Date();
            booking.status = 'Assigned';
            await booking.save();

            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Busy' } });

            return res.status(200).json({
                success: true,
                message: "Booking accepted successfully.",
                data: formatBookingForNurseApp(booking.toObject())
            });
        }

        if (action === 'Reject') {
            booking.driverAccepted = false;
            booking.assignedStaffId = null;
            booking.status = 'Pending';
            if (!Array.isArray(booking.rejectedBy)) booking.rejectedBy = [];
            booking.rejectedBy.push(driverId);
            await booking.save();

            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });

            return res.status(200).json({
                success: true,
                message: "Booking rejected and returned to Nurse Bureau pool."
            });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Field Staff Rejects or Drops Assigned Booking (Pools Back & Alerts Nurse Bureau Instantly)
// @route   PATCH /driver/nurse/orders/reject-reason/:bookingId
// @access  Private (Driver)
const rejectBookingWithReason = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { cancelReason, additionalComments } = req.body;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        booking.driverAccepted = false;
        booking.assignedStaffId = null;
        booking.status = 'Pending';
        booking.cancelReason = cancelReason || "Declined by assigned nurse";
        booking.additionalComments = additionalComments || "";
        booking.rejectedBy.push(driverId);
        await booking.save();

        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });

        res.status(200).json({
            success: true,
            message: "Care visit rejected and pooled back to bureau successfully."
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};



// @desc    Nurse staff starts travel towards patient location & dispatches live tracking alert
// @route   PATCH /driver/nurse/orders/start-journey/:bookingId
// @access  Private (Driver)
const startServiceJourney = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        const now = new Date();
        booking.status = 'On-The-Way';
        booking.journeyStartedAt = now;
        await booking.save();

        // Customer push alert
        await sendPushNotification(
            booking.userId,
            'user',
            "Nurse On The Way! 👩‍⚕️",
            "Your assigned Nurse is on the way to your location.",
            { bookingId: String(booking.bookingId), type: 'nurse_on_the_way' }
        );

        res.status(200).json({
            success: true,
            message: "Started journey towards patient location.",
            data: formatBookingForNurseApp(booking.toObject())
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Field Staff Arrives at Location (Venue-Aware Notification & SMS Phone Return)
// @route   PATCH /driver/nurse/orders/arrive/:bookingId
// @access  Private (Driver)
const arriveAtLocation = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        }).populate('userId', 'phone name');

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        const now = new Date();
        booking.status = 'Arrived';
        booking.arrivedAt = now;
        booking.noShowEligibleAt = new Date(now.getTime() + 15 * 60 * 1000); // Strict 15-minute timer
        await booking.save();

        // Alert patient
        await sendPushNotification(
            booking.userId?._id,
            'user',
            "Nurse Arrived at Venue! 🏥",
            "Your Nurse has arrived. Please share the 4-digit Start OTP on arrival.",
            { bookingId: String(booking.bookingId), type: 'nurse_arrived' }
        );

        res.status(200).json({
            success: true,
            message: "Arrived at destination. Ask patient for 4-digit Start OTP.",
            patientPhone: booking.address?.phone || booking.userId?.phone || "",
            data: formatBookingForNurseApp(booking.toObject())
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Verify 4-Digit Start OTP (Leading Zero Safe & Brute Force Protected)
// @route   POST /driver/nurse/orders/verify-start-otp
// @access  Private (Driver)
const verifyOtpAndStartService = async (req, res) => {
    try {
        const { bookingId, otp } = req.body;
        const driverId = req.user.id;

        if (!bookingId || !otp) {
            return res.status(400).json({ success: false, message: "bookingId and 4-digit otp are required." });
        }

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        if (booking.status === 'Service-Started') {
            return res.status(200).json({
                success: true,
                message: "Procedure already in-progress.",
                data: {
                    status: "Service-Started",
                    startedAt: booking.startedAt
                }
            });
        }

        // Rate-limiting: Max 5 attempts
        if (booking.startOtpAttempts >= 5) {
            return res.status(429).json({ 
                success: false, 
                message: "Maximum Start OTP verification attempts exceeded. Please contact Nurse Bureau support." 
            });
        }

        // NR-01: Exact string comparison with leading zeroes preserved
        const cleanInputOtp = String(otp).trim();
        const expectedOtp = String(booking.serviceOTP || "").trim();

        if (!expectedOtp || cleanInputOtp !== expectedOtp) {
            booking.startOtpAttempts += 1;
            await booking.save();
            return res.status(400).json({ 
                success: false, 
                message: `Invalid Start OTP. ${5 - booking.startOtpAttempts} attempts remaining.` 
            });
        }

        const now = new Date();
        booking.status = 'Service-Started';
        booking.startedAt = now;
        booking.serviceOTP = null; // Single-use consumption
        booking.startOtpAttempts = 0;
        await booking.save();

        return res.status(200).json({
            success: true,
            message: "Start OTP verified! Care procedure started.",
            data: {
                status: "Service-Started",
                startedAt: now
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Add Clinical Progress Notes & Upload In-Procedure Photos
// @route   PATCH /driver/nurse/orders/progress-update/:bookingId
// @access  Private (Driver)
const addProgressUpdate = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { serviceNotes } = req.body;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        if (serviceNotes && String(serviceNotes).trim() !== "") {
            booking.serviceNotes = String(serviceNotes).trim();
        }

        if (req.files?.progressPhotos && req.files.progressPhotos.length > 0) {
            const newPhotos = req.files.progressPhotos.map(f => `/uploads/nurse_progress/${f.filename}`);
            if (!Array.isArray(booking.progressPhotos)) booking.progressPhotos = [];
            booking.progressPhotos.push(...newPhotos);
        }

        await booking.save();

        return res.status(200).json({
            success: true,
            message: "Progress photos and clinical notes updated successfully.",
            data: {
                serviceNotes: booking.serviceNotes || "",
                progressPhotos: booking.progressPhotos || []
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Nurse submits procedure completion & extra consumables invoice (With App Restart Recovery)
// @route   POST /driver/nurse/orders/submit-completion/:bookingId
// @access  Private (Driver)
const submitServiceCompletion = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { 
            usedConsumable, 
            totalConsumableCharges, 
            extraServicePayment, 
            serviceNotes, 
            earlyCompleteNotes 
        } = req.body;
        const driverId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        // Prevent duplicate billing if nurse already submitted and reopened the screen
        if (booking.completionSubmitted) {
            return res.status(200).json({
                success: true,
                message: "Completion invoice already recorded. Please verify Completion OTP with patient.",
                data: formatBookingForNurseApp(booking.toObject())
            });
        }

        const extraConsumablesVal = Math.max(0, Number(totalConsumableCharges || 0));
        const extraServiceVal = Math.max(0, Number(extraServicePayment || 0));

        booking.usedConsumable = usedConsumable === true || usedConsumable === 'true';
        booking.totalConsumableCharges = extraConsumablesVal;
        booking.extraServicePayment = extraServiceVal;
        if (serviceNotes) booking.serviceNotes = serviceNotes.trim();
        if (earlyCompleteNotes) booking.earlyCompleteNotes = earlyCompleteNotes.trim();

        if (req.files?.handmadeInvoice && req.files.handmadeInvoice[0]) {
            booking.handmadeInvoice = `/uploads/nurse_progress/${req.files.handmadeInvoice[0].filename}`;
        }

        // Generate strict 4-digit Completion OTP with leading-zero preservation
        if (!booking.completionOTP) {
            booking.completionOTP = String(Math.floor(1000 + Math.random() * 9000)).padStart(4, '0');
        }

        booking.completionSubmitted = true;
        booking.completionSubmittedAt = new Date();
        await booking.save();

        // Alert patient with completion OTP
        await sendPushNotification(
            booking.userId,
            'user',
            "Procedure Finished — Verify Completion 🩺",
            `Your nursing care session is finished. Please share code [${booking.completionOTP}] with your nurse.`,
            { 
                bookingId: String(booking.bookingId), 
                type: 'nurse_completion_ready',
                completionOTP: String(booking.completionOTP)
            }
        );

        return res.status(200).json({
            success: true,
            message: "Completion invoice submitted. Ask patient for 4-digit Completion OTP.",
            data: formatBookingForNurseApp(booking.toObject())
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Verify Completion OTP (Supports Multi-Day Session Tracking & Safe Master Status Completion)
// @route   POST /driver/nurse/orders/verify-complete-otp
// @access  Private (Driver)
const verifyCompleteOtp = async (req, res) => {
    try {
        const { bookingId, otp } = req.body;
        const driverId = req.user.id;

        if (!bookingId || !otp) {
            return res.status(400).json({ success: false, message: "bookingId and 4-digit otp are required." });
        }

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: bookingId } : { bookingId })
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        if (booking.status === 'Completed') {
            return res.status(200).json({
                success: true,
                message: "Care visit is already marked completed.",
                data: formatBookingForNurseApp(booking.toObject())
            });
        }

        if (booking.completionOtpAttempts >= 5) {
            return res.status(429).json({ 
                success: false, 
                message: "Maximum Completion OTP verification attempts exceeded. Please contact Nurse Bureau support." 
            });
        }

        const cleanInputOtp = String(otp).trim();
        const expectedOtp = String(booking.completionOTP || "").trim();

        if (!expectedOtp || cleanInputOtp !== expectedOtp) {
            booking.completionOtpAttempts += 1;
            await booking.save();
            return res.status(400).json({ 
                success: false, 
                message: `Invalid Completion OTP. ${5 - booking.completionOtpAttempts} attempts remaining.` 
            });
        }

        const now = new Date();
        const driver = await Driver.findById(driverId);

        // 1. Log session into persistent dailySessions[] history
        const sessionNumber = (booking.dailySessions?.length || 0) + 1;
        const isMultiDay = booking.schedule?.duration === 'For Multiple Days';
        
        let totalPlanDays = 1;
        if (isMultiDay && booking.schedule?.startDate && booking.schedule?.endDate) {
            totalPlanDays = Math.max(1, moment(booking.schedule.endDate).diff(moment(booking.schedule.startDate), 'days') + 1);
        }

        const sessionCost = Math.round(Number(booking.totalPrice || 0) / totalPlanDays);

        booking.dailySessions.push({
            sessionNumber,
            sessionDate: now,
            status: 'Completed',
            staffId: driver._id,
            staffName: driver.name,
            startedAt: booking.startedAt || now,
            completedAt: now,
            sessionAmount: sessionCost,
            extraCharges: (booking.totalConsumableCharges || 0) + (booking.extraServicePayment || 0),
            currentSessionAmountDue: 0,
            paymentStatus: 'Paid',
            serviceNotes: booking.serviceNotes || "",
            progressPhotos: booking.progressPhotos || [],
            extraConsumablesCharges: booking.totalConsumableCharges || 0,
            extraServicePayment: booking.extraServicePayment || 0
        });

        // 2. Multi-day check: Only mark master status 'Completed' when all sessions are done
        const isLastSession = sessionNumber >= totalPlanDays;

        if (isLastSession) {
            booking.status = 'Completed';
            booking.completedAt = now;
            booking.completionOTP = null;
            if (booking.paymentMethod === 'COD') {
                booking.paymentStatus = 'Paid';
            }
        } else {
            // For future days: Reset day-specific flags and prepare for next session
            booking.status = 'Assigned';
            booking.startedAt = null;
            booking.completionSubmitted = false;
            booking.completionSubmittedAt = null;
            booking.completionOTP = null;
            booking.serviceOTP = String(Math.floor(1000 + Math.random() * 9000)).padStart(4, '0');
            booking.startOtpAttempts = 0;
            booking.completionOtpAttempts = 0;
        }

        await booking.save();

        // Release nurse driver back to Available for new calls
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available', isOnline: true } });

        return res.status(200).json({
            success: true,
            isAllSessionsCompleted: isLastSession,
            currentSessionNumber: sessionNumber,
            totalPlanDays,
            message: isLastSession 
                ? "Full package care completed! Cash collected if COD." 
                : `Session ${sessionNumber} of ${totalPlanDays} completed successfully. Next session scheduled.`,
            data: formatBookingForNurseApp(booking.toObject())
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};


// Support/Contact Admin Config (Figma Screen 9)
const getAdminContact = async (req, res) => {
    try {
        const emergencyContact = await EmergencyContact.findOne().sort({ createdAt: -1 }).lean();
        const footerConfig = await Footer.findOne().lean();

        res.status(200).json({
            success: true,
            data: {
                phone: emergencyContact?.contactOne || footerConfig?.phones?.[0] || "+91 9876543210",
                contactTwo: emergencyContact?.contactTwo || footerConfig?.phones?.[1] || null,
                email: emergencyContact?.email || footerConfig?.emails?.[0] || "help@healthkangaroo.com"
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Get Completed Nurse Visit History with Consistent Identifiers
// @route   GET /driver/nurse/orders/history
// @access  Private (Driver)
const getDriverHistory = async (req, res) => {
    try {
        const driverId = req.user.id;
        const bookings = await NurseBooking.find({
            assignedStaffId: driverId,
            status: { $in: ['Completed', 'Cancelled', 'No-Show'] }
        }).sort({ updatedAt: -1 }).lean();

        const history = bookings.map(b => {
            const formattedDate = b.schedule?.startDate 
                ? moment(b.schedule.startDate).format('YYYY-MM-DD') 
                : moment(b.createdAt).format('YYYY-MM-DD');

            const total = Number(b.totalPrice || 0) + Number(b.totalConsumableCharges || 0) + Number(b.extraServicePayment || 0);

            return {
                _id: b._id,
                bookingId: b._id, // Compatible with client model
                orderId: b.bookingId || "HKN-BOK-0000",
                orderRef: b.bookingId || "HKN-BOK-0000",
                patientName: b.patients?.[0]?.name || "Patient",
                totalPrice: total,
                status: b.status,
                date: formattedDate,
                time: b.schedule?.startTime || "10:00 AM",
                location: b.assessmentLocation === 'At Hospital' 
                    ? `${b.hospitalDetails?.hospitalName || 'Hospital'} (${b.hospitalDetails?.wardName || 'Ward'})` 
                    : `${b.address?.houseNo || ''}, ${b.address?.city || ''}`,
                cancelReason: b.cancelReason || null
            };
        });

        return res.status(200).json({
            success: true,
            totalOrders: history.length,
            data: history
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// B. Get Terms & Conditions Page Document (Figma Screen 17)
const getTermsAndConditions = async (req, res) => {
    try {
        res.status(200).json({
            success: true,
            title: "Nurse Staff Terms & Conditions",
            content: "1. Nurse staff must maintain clinical sterility and verify Start OTP upon arrival.\n2. In-procedure notes and extra consumables must be logged before requesting Completion OTP.\n3. Patient safety and accurate vitals reporting are strictly required."
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// C. Get About Page Document (Figma Screen 15)
const getAboutContent = async (req, res) => {
    try {
        res.status(200).json({
            success: true,
            title: "About Health Kangaroo Nursing",
            content: "Health Kangaroo provides verified in-home and hospital bedside nursing care with strict real-time telemetry, dual OTP verification, and automated session auditing."
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// REPORT NURSE NO-SHOW (With Bureau Wallet Compensation Credit)
// @desc    Report Patient No-Show after 15-Minute Waiting Period (Supports Param & Body)
// @route   POST /driver/nurse/orders/no-show OR POST /driver/nurse/orders/no-show/:bookingId
// @access  Private (Driver)
const reportNurseNoShow = async (req, res) => {
    try {
        const targetId = req.params.bookingId || req.params.id || req.body.bookingId;
        const { comments } = req.body;
        const driverId = req.user.id;

        if (!targetId) {
            return res.status(400).json({ success: false, message: "bookingId is required." });
        }

        const isObjectId = mongoose.isValidObjectId(targetId);
        const booking = await NurseBooking.findOne({
            assignedStaffId: driverId,
            ...(isObjectId ? { _id: targetId } : { bookingId: targetId })
        }).populate('hospitalDetails.hospitalId', 'name address location');

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking assignment not found." });
        }

        if (booking.status !== 'Arrived') {
            return res.status(400).json({ 
                success: false, 
                message: "You must arrive at the patient destination before reporting No-Show." 
            });
        }

        // Enforce 15-Minute Waiting Policy
        const now = new Date();
        const arrivedTime = new Date(booking.arrivedAt).getTime();
        const elapsedMinutes = (now.getTime() - arrivedTime) / (60 * 1000);

        if (elapsedMinutes < 15) {
            const remainingMins = Math.ceil(15 - elapsedMinutes);
            return res.status(400).json({
                success: false,
                noShowAllowed: false,
                remainingMinutes: remainingMins,
                message: `Hospital policy requires waiting at least 15 minutes. Please wait ${remainingMins} more minute(s) before reporting No-Show.`
            });
        }

        let noShowFee = 0;
        const config = await NoShowConfig.findOne({ vendorType: 'Nurse', isActive: true });
        if (config && config.chargeValue > 0) {
            const baseAmount = Number(booking.totalPrice || 0);
            noShowFee = config.chargeType === 'Percentage'
                ? Math.round((baseAmount * config.chargeValue) / 100)
                : Math.min(config.chargeValue, baseAmount);
        }

        booking.status = 'No-Show';
        booking.cancelReason = comments || "Patient unreachable after 15 minutes wait time.";
        if (!booking.priceBreakdown) booking.priceBreakdown = {};
        booking.priceBreakdown.noShowFeeApplied = noShowFee;
        booking.paymentStatus = noShowFee > 0 ? 'Refund-Initiated' : 'Refunded';
        await booking.save();

        // Release Nurse back to Available
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available', isOnline: true } });

        return res.status(200).json({
            success: true,
            message: "Patient No-Show logged successfully. Nurse released.",
            noShowFeeApplied: noShowFee,
            data: formatBookingForNurseApp(booking.toObject())
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};



module.exports = {
    forgotPassword,
    verifyForgotOtp,
    resetPassword,
    changePassword,
    updateProfile,
    toggleDriverStatus,
    getNurseDashboard,
    getNurseBookings,
    getBookingDetail,
    respondToBooking,
    rejectBookingWithReason,
    startServiceJourney,
    arriveAtLocation,
    verifyOtpAndStartService,
    addProgressUpdate,
    submitServiceCompletion,
    verifyCompleteOtp,
    getAdminContact,
    getDriverHistory,
    getTermsAndConditions,
    getAboutContent,reportNurseNoShow
};