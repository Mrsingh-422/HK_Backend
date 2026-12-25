// utils/notification.js (DRIVER PUSH NOTIFICATION BUG FIXED)
const admin = require('firebase-admin'); 
require('../config/firebase'); // 👈 Guarantees Firebase is initialized before messaging calls

// Schema imports
const User = require('../models/User'); 
const Ambulance = require('../models/Ambulance'); 
const Admin = require('../models/Admin');
const Doctor = require('../models/Doctor');
const Hospital = require('../models/Hospital');
const Lab = require('../models/Lab');
const Nurse = require('../models/Nurse');
const Pharmacy = require('../models/Pharmacy');
const Driver = require('../models/Driver'); // 👈 Imported Driver Model
const UserNotification = require('../models/UserNotification'); // 👈 Imported UserNotification Model
const DriverNotification = require('../models/DriverNotification');
const { getMessaging } = require('firebase-admin/messaging'); // 👈 Modular import
const VendorNotification = require('../models/VendorNotification');

// @desc    Dispatches FCM push notification & persists UserNotification, DriverNotification, and VendorNotification in MongoDB
const sendPushNotification = async (targetId, targetType, title, body, data = {}) => {
    try {
        if (!targetId || !targetType) return;

        const cleanTargetId = targetId?._id ? targetId._id : targetId;
        const normalizedTargetType = String(targetType).toLowerCase().trim();

        // 1. Save in MongoDB UserNotification inbox
        if (normalizedTargetType === 'user') {
            try {
                await UserNotification.create({
                    userId: cleanTargetId,
                    title: String(title),
                    message: String(body),
                    type: data.type || 'GENERAL',
                    serviceType: data.serviceType || 'General',
                    data: data || {}
                });
            } catch (dbErr) {
                console.error("Error saving UserNotification:", dbErr.message);
            }
        }

        // 2. Save in MongoDB DriverNotification inbox
        if (normalizedTargetType === 'driver') {
            try {
                await DriverNotification.create({
                    driverId: cleanTargetId,
                    title: String(title),
                    message: String(body),
                    type: data.type || 'New Task Assigned'
                });
            } catch (dbDriverErr) {
                console.error("Error saving DriverNotification:", dbDriverErr.message);
            }
        }

        // 3. Save in MongoDB VendorNotification inbox for Lab, Pharmacy, and Nurse
        if (['lab', 'pharmacy', 'nurse'].includes(normalizedTargetType)) {
            try {
                const vendorModelMap = { lab: 'Lab', pharmacy: 'Pharmacy', nurse: 'Nurse' };
                await VendorNotification.create({
                    vendorId: cleanTargetId,
                    vendorModel: vendorModelMap[normalizedTargetType],
                    title: String(title),
                    message: String(body),
                    type: data.type || 'GENERAL',
                    data: data || {}
                });
            } catch (dbVendorErr) {
                console.error("Error saving VendorNotification:", dbVendorErr.message);
            }
        }

        let recipient;
        switch (normalizedTargetType) {
            case 'user': recipient = await User.findById(cleanTargetId).select('fcmToken'); break;
            case 'admin': recipient = await Admin.findById(cleanTargetId).select('fcmToken'); break;
            case 'doctor': recipient = await Doctor.findById(cleanTargetId).select('fcmToken'); break;
            case 'hospital': recipient = await Hospital.findById(cleanTargetId).select('fcmToken'); break;
            case 'lab': recipient = await Lab.findById(cleanTargetId).select('fcmToken'); break;
            case 'nurse': recipient = await Nurse.findById(cleanTargetId).select('fcmToken'); break;
            case 'pharmacy': recipient = await Pharmacy.findById(cleanTargetId).select('fcmToken'); break;
            case 'driver': recipient = await Driver.findById(cleanTargetId).select('fcmToken vendorType'); break;
            case 'ambulance': recipient = await Ambulance.findById(cleanTargetId).select('fcmToken'); break;
            default: return;
        }

        const deviceToken = recipient ? recipient.fcmToken : null;

        if (deviceToken) {
            const stringifiedData = {};
            for (const key in data) {
                if (data[key] !== undefined && data[key] !== null) {
                    stringifiedData[key] = String(data[key]);
                }
            }

            let channelId = "high_importance_channel";
            let soundName = "default";

            if (normalizedTargetType === 'driver') {
                if (recipient?.vendorType === 'Pharmacy') {
                    channelId = "pharmacy_incoming_orders_v1";
                    soundName = "pharmacy_order_alert";
                } else if (recipient?.vendorType === 'Nurse') {
                    channelId = "nurse_incoming_visits_v1";
                    soundName = "pharmacy_order_alert";
                } else if (recipient?.vendorType === 'Lab') {
                    channelId = "lab_incoming_orders_v1";
                    soundName = "pharmacy_order_alert";
                }
            }

            // NR-05 Privacy Rule: Ensure NO patient PII in Nurse Driver notification payload
            const safeTitle = (normalizedTargetType === 'driver' && recipient?.vendorType === 'Nurse')
                ? "New Patient Visit Assigned" 
                : String(title);

            const safeBody = (normalizedTargetType === 'driver' && recipient?.vendorType === 'Nurse')
                ? "You have a new nursing visit assignment. Open app to view schedule."
                : String(body);

            const message = {
                notification: { 
                    title: safeTitle, 
                    body: safeBody 
                },
                data: {
                    ...stringifiedData,
                    eventId: `evt_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
                    click_action: "FLUTTER_NOTIFICATION_CLICK"
                },
                android: {
                    priority: "high",
                    notification: {
                        sound: soundName,
                        channelId: channelId,
                        defaultVibrateTimings: true,
                        defaultSound: soundName === "default"
                    }
                },
                apns: {
                    headers: { "apns-priority": "10" },
                    payload: { aps: { sound: `${soundName}.aiff`, badge: 1, contentAvailable: true } }
                },
                token: deviceToken
            };

            await getMessaging().send(message);
            console.log(`[FCM v1]: Dispatched to ${normalizedTargetType} [${cleanTargetId}] on Channel: ${channelId}`);
        }
    } catch (error) {
        if (error.code === 'messaging/registration-token-not-registered' || error.code === 'messaging/invalid-registration-token') {
            const cleanTargetId = targetId?._id ? targetId._id : targetId;
            const normType = String(targetType).toLowerCase().trim();
            if (normType === 'driver') await Driver.findByIdAndUpdate(cleanTargetId, { $set: { fcmToken: null } });
            else if (normType === 'lab') await Lab.findByIdAndUpdate(cleanTargetId, { $set: { fcmToken: null } });
            else if (normType === 'pharmacy') await Pharmacy.findByIdAndUpdate(cleanTargetId, { $set: { fcmToken: null } });
            else if (normType === 'nurse') await Nurse.findByIdAndUpdate(cleanTargetId, { $set: { fcmToken: null } });
        } else {
            console.error("FCM Push Error:", error.message);
        }
    }
};

const notifyAdminsAndVendor = async (vendorId, vendorType, title, body, data = {}) => {
    try {
        await sendPushNotification(vendorId, vendorType, title, body, data);
        const admins = await Admin.find({ isActive: true }).select('_id');
        const adminPromises = admins.map(adminUser => 
            sendPushNotification(adminUser._id, 'admin', title, body, data)
        );
        await Promise.all(adminPromises);
    } catch (error) {
        console.error("Multicast Notification Error:", error.message);
    }
};

module.exports = { sendPushNotification, notifyAdminsAndVendor };