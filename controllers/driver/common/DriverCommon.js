// controllers/driver/common/DriverCommon.js
const bcrypt = require('bcryptjs');
const Driver = require('../../../models/Driver');
const DriverNotification = require('../../../models/DriverNotification');

// 1. UPDATE LIVE GPS LOCATION (From Driver Mobile Background Service)
// Endpoint: PATCH /driver/common/location
const updateDriverLocation = async (req, res) => {
    try {
        const { lat, lng } = req.body;
        const driverId = req.user.id;

        if (lat === undefined || lng === undefined) {
            return res.status(400).json({ success: false, message: "Latitude (lat) and Longitude (lng) are required." });
        }

        const driver = await Driver.findByIdAndUpdate(
            driverId,
            { $set: { location: { lat: Number(lat), lng: Number(lng) } } },
            { new: true }
        ).select('name status location isOnline');

        res.json({
            success: true,
            message: "Driver location updated successfully.",
            location: driver.location
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. GET DRIVER NOTIFICATIONS
// Endpoint: GET /driver/common/notifications
const getDriverNotifications = async (req, res) => {
    try {
        const driverId = req.user.id;
        const notifications = await DriverNotification.find({ driverId })
            .sort({ createdAt: -1 })
            .limit(50);

        const unreadCount = await DriverNotification.countDocuments({ driverId, isRead: false });

        res.json({
            success: true,
            unreadCount,
            count: notifications.length,
            data: notifications
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 3. MARK NOTIFICATION AS READ
// Endpoint: PATCH /driver/common/notifications/read/:id
const markNotificationAsRead = async (req, res) => {
    try {
        const { id } = req.params;
        const driverId = req.user.id;

        await DriverNotification.findOneAndUpdate(
            { _id: id, driverId },
            { $set: { isRead: true } }
        );

        res.json({ success: true, message: "Notification marked as read." });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Update Driver FCM Token (Unbinds duplicate devices for notification isolation)
// @route   PATCH /driver/common/fcm-token
// @access  Private (Driver)
const updateDriverFcmToken = async (req, res) => {
    try {
        const { fcmToken } = req.body;
        const driverId = req.user.id;

        if (!fcmToken || String(fcmToken).trim() === "") {
            return res.status(400).json({ success: false, message: "fcmToken is required." });
        }

        const cleanToken = String(fcmToken).trim();

        // CM-01 Fix: Unbind token from any other driver to prevent stale notification cross-talk
        await Driver.updateMany(
            { fcmToken: cleanToken, _id: { $ne: driverId } },
            { $set: { fcmToken: null } }
        );

        await Driver.findByIdAndUpdate(driverId, { $set: { fcmToken: cleanToken } });

        return res.status(200).json({ 
            success: true, 
            message: "Driver FCM Token updated and bound to current active session." 
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};  

// @desc    Driver Logout (Revokes FCM token, invalidates auth, resets status and stops tracking)
// @route   POST /driver/common/logout
// @access  Private (Driver)
const logoutDriver = async (req, res) => {
    try {
        const driverId = req.user.id;

        // CM-02 Fix: Invalidate session token, clear FCM token, turn off availability and clear active GPS tracking
        await Driver.findByIdAndUpdate(driverId, { 
            $set: { 
                token: null, 
                fcmToken: null, 
                status: 'Offline',
                isOnline: false,
                'location.lat': 0,
                'location.lng': 0
            } 
        });

        return res.status(200).json({ 
            success: true, 
            message: "Logged out successfully." 
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Self-Service Password Change for Driver Roles (Pharmacy, Lab, Nurse)
// @route   PATCH /driver/common/change-password
// @access  Private (Driver)
const changeDriverPasswordCommon = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        const driverId = req.user.id;

        if (!oldPassword || !newPassword) {
            return res.status(400).json({ 
                success: false, 
                message: "Both oldPassword and newPassword are required." 
            });
        }

        if (String(newPassword).length < 6) {
            return res.status(400).json({ 
                success: false, 
                message: "New password must be at least 6 characters long." 
            });
        }

        const driver = await Driver.findById(driverId).select('+password');
        if (!driver) {
            return res.status(404).json({ success: false, message: "Driver account not found." });
        }

        const isMatch = await bcrypt.compare(String(oldPassword), driver.password);
        if (!isMatch) {
            return res.status(400).json({ success: false, message: "Old password does not match." });
        }

        driver.password = await bcrypt.hash(String(newPassword), 10);
        driver.token = null; // Invalidate current session tokens
        await driver.save();

        return res.status(200).json({ 
            success: true, 
            message: "Password updated successfully." 
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    updateDriverLocation,
    getDriverNotifications,
    markNotificationAsRead,
    updateDriverFcmToken,
    logoutDriver,
    changeDriverPasswordCommon
};