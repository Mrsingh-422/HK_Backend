// controllers/provider/Nurse/NurseStaffManagement.js
const mongoose = require('mongoose');
const NurseBooking = require('../../../models/NurseBooking');
const Driver = require('../../../models/Driver');
const { sendPushNotification } = require('../../../utils/notification');
const { refundBenefitCount } = require('../../../utils/subscriptionBenefitHelper');

// 1. GET AVAILABLE STAFF FOR ASSIGNMENT
// Endpoint: GET /provider/nurse/management/available-staff
const getAvailableStaff = async (req, res) => {
    try {
        // Only return online, available staff belonging to this nurse bureau
        const staff = await Driver.find({ 
            vendorId: req.user.id, 
            vendorType: 'Nurse',
            status: 'Available',
            isOnline: true
        }).select('name phone profilePic status vehicleNumber vehicleType');

        res.json({ success: true, count: staff.length, data: staff });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};


// @desc    Assign Nurse Staff to Booking (Generates Dual 4-Digit OTPs & Dispatches FCM Notification)
// @route   POST /provider/nurse/management/assign-staff
// @access  Private (Nurse Bureau)
const assignStaffToBooking = async (req, res) => {
    try {
        const { bookingId, staffId } = req.body;
        const nurseBureauId = req.user.id;

        if (!bookingId || !staffId) {
            return res.status(400).json({ success: false, message: "bookingId and staffId are required." });
        }

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const booking = await NurseBooking.findOne({
            nurseId: nurseBureauId,
            ...(isObjectId ? { _id: bookingId } : { bookingId: String(bookingId).trim() })
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking record not found or access denied." });
        }

        const staff = await Driver.findOne({ _id: staffId, vendorId: nurseBureauId, vendorType: 'Nurse' });
        if (!staff || staff.status === 'Offline' || staff.isOnline === false) {
            return res.status(400).json({ success: false, message: "Selected nurse staff is currently Offline." });
        }

        // Release previously assigned staff if reassignment happens here
        if (booking.assignedStaffId && String(booking.assignedStaffId) !== String(staffId)) {
            await Driver.findByIdAndUpdate(booking.assignedStaffId, { $set: { status: 'Available' } });
            // Notify previous nurse of reassignment
            await sendPushNotification(
                booking.assignedStaffId,
                'driver',
                "Task Reassigned",
                `Booking #${booking.bookingId} has been reassigned to another staff nurse.`,
                { bookingId: String(booking.bookingId), type: 'nurse_task_reassigned' }
            );
        }

        booking.assignedStaffId = staff._id;
        booking.status = 'Assigned';
        booking.driverAccepted = false;
        booking.acceptedAt = null;

        // Auto-seed strict 4-digit start & completion OTPs if not present
        if (!booking.serviceOTP) {
            booking.serviceOTP = String(Math.floor(1000 + Math.random() * 9000)).padStart(4, '0');
        }
        if (!booking.completionOTP) {
            booking.completionOTP = String(Math.floor(1000 + Math.random() * 9000)).padStart(4, '0');
        }

        await booking.save();

        // Lock assigned nurse status to Busy
        staff.status = 'Busy';
        await staff.save();

        // Dispatch FCM Push Notification with event 'nurse_task_assigned'
        await sendPushNotification(
            staff._id,
            'driver',
            "New Home Nursing Task Assigned! 👩‍⚕️",
            `You have been assigned to patient booking #${booking.bookingId}. Tap to view schedule and clinical details.`,
            { 
                bookingId: String(booking.bookingId), 
                type: 'nurse_task_assigned',
                procedure: String(booking.serviceDetails?.title || "Nursing Care")
            }
        );

        return res.status(200).json({ 
            success: true, 
            message: "Staff assigned successfully and task notification dispatched.", 
            data: booking 
        });

    } catch (error) { 
        console.error("Assign Staff Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};


// @desc    Update Service Progress from Bureau Desk (Handles Driver Push Alerts & Auto-Release on Cancel)
// @route   PUT /provider/nurse/management/update-progress
// @access  Private (Nurse Bureau)
const updateServiceProgress = async (req, res) => {
    try {
        const { bookingId, status, reason } = req.body;
        const nurseBureauId = req.user.id;

        const validStatuses = ['Assigned', 'On-The-Way', 'Arrived', 'Service-Started', 'Completed', 'Cancelled'];
        if (!status || !validStatuses.includes(status)) {
            return res.status(400).json({ success: false, message: "Valid progress status is required." });
        }

        const isObjectId = mongoose.isValidObjectId(bookingId);
        const query = {
            nurseId: nurseBureauId,
            ...(isObjectId ? { _id: bookingId } : { bookingId: String(bookingId).trim() })
        };

        const booking = await NurseBooking.findOne(query);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found or access denied." });
        }

        const previousAssignedStaffId = booking.assignedStaffId;
        booking.status = status;

        if (status === 'Completed') {
            booking.completedAt = new Date();
            if (booking.paymentMethod === 'COD' && booking.paymentStatus !== 'Paid') {
                booking.paymentStatus = 'Paid';
            }
            if (previousAssignedStaffId) {
                await Driver.findByIdAndUpdate(previousAssignedStaffId, { $set: { status: 'Available', isOnline: true } });
            }
        }

        if (status === 'Cancelled') {
            booking.cancelReason = reason || "Cancelled by Nurse Bureau Management.";

            // Free allocated staff nurse driver and notify them
            if (previousAssignedStaffId) {
                await Driver.findByIdAndUpdate(previousAssignedStaffId, { $set: { status: 'Available', isOnline: true } });
                await sendPushNotification(
                    previousAssignedStaffId,
                    'driver',
                    "Task Cancelled",
                    `Booking #${booking.bookingId} has been cancelled by the Bureau. You are now available for new tasks.`,
                    { bookingId: String(booking.bookingId), type: 'nurse_task_cancelled' }
                );
            }

            if (booking.paymentStatus === 'Paid') {
                booking.paymentStatus = 'Refund-Initiated';
            }

            if (booking.subscriptionDetails?.isSubscriptionApplied && booking.userId) {
                try {
                    await refundBenefitCount(booking.userId, 'freeNurseVisitsCount');
                } catch (subErr) {
                    console.error("Subscription benefit refund error:", subErr.message);
                }
            }
        }

        await booking.save();

        // Notify Patient
        if (booking.userId) {
            try {
                await sendPushNotification(
                    booking.userId,
                    'user',
                    `Nursing Booking Update: ${status}`,
                    `Your booking #${booking.bookingId} status has been updated to '${status}'.`,
                    { bookingId: String(booking.bookingId), type: 'nurse_status_updated' }
                );
            } catch (e) {}
        }

        return res.status(200).json({ 
            success: true, 
            message: `Service progress updated to '${status}'.`, 
            data: booking 
        });

    } catch (error) { 
        console.error("Update Progress Error:", error);
        return res.status(500).json({ success: false, message: error.message }); 
    }
};


module.exports = { getAvailableStaff, assignStaffToBooking, updateServiceProgress };