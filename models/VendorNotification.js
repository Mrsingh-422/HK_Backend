// models/VendorNotification.js
const mongoose = require('mongoose');

const vendorNotificationSchema = new mongoose.Schema({
    vendorId: { 
        type: mongoose.Schema.Types.ObjectId, 
        required: true, 
        refPath: 'vendorModel',
        index: true 
    },
    vendorModel: { 
        type: String, 
        enum: ['Lab', 'Pharmacy', 'Nurse'], 
        required: true 
    },
    title: { type: String, required: true },
    message: { type: String, required: true },
    type: { type: String, default: 'GENERAL' },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    isRead: { type: Boolean, default: false, index: true }
}, { timestamps: true });

vendorNotificationSchema.index({ vendorId: 1, createdAt: -1 });

module.exports = mongoose.model('VendorNotification', vendorNotificationSchema);