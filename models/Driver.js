// models/Driver.js
const mongoose = require('mongoose');

const driverSchema = new mongoose.Schema({
    // Dynamic Reference
    vendorId: { type: mongoose.Schema.Types.ObjectId, required: true, refPath: 'vendorType' },
    vendorType: { type: String, enum: ['Lab', 'Pharmacy', 'Nurse'], required: true },

    name: { type: String, required: true },
    phone: { type: String, required: true, unique: true }, // Phone unique kar diya
    alternateNumber: { type: String },
    password: { type: String, required: true, select: false },
    username: { type: String, unique: true, required: true }, // Username unique hai

    country:{type:String},
    state: { type: String },
    city:{type:String},

    
    // Figma Screenshot fields
    profilePic: { type: String },
    documents: {
        certificate: String,
        license: String,
        rcImage: String
    },
    vehicleNumber: String,
    vehicleType: String,
    aadhaarNumber: String,
    address: String,
    
    status: { type: String, enum: ['Available', 'Busy', 'Offline'], default: 'Available' },
    token: { type: String, default: null },
    // 🚨 ADD THESE TWO KEYS:
isActive: { 
    type: Boolean, 
    default: true 
},
isOnline: { 
    type: Boolean, 
    default: true 
},
location: {
    lat: { type: Number, default: 0 },
    lng: { type: Number, default: 0 }
},
fcmToken: { 
    type: String, 
    default: null 
}

}, { timestamps: true });
driverSchema.index({ fcmToken: 1 });
driverSchema.index({ vendorId: 1, vendorType: 1, status: 1 });

module.exports = mongoose.model('Driver', driverSchema);  