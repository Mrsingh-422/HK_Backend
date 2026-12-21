// models/NurseBooking.js
const mongoose = require('mongoose');

const nurseBookingSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    nurseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Nurse', required: true },
    serviceId: { type: mongoose.Schema.Types.ObjectId, ref: 'NurseService' },
    packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'NursePackage' },
    assignedStaffId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' }, 
    bookingId: { type: String, unique: true },
    bookingType: { 
        type: String, 
        enum: ['Regular', 'Prescription'], 
        default: 'Regular' 
    },
    serviceDetails: {
        title: { type: String },
        type: { type: String }, 
        duration: { type: String },
        basePrice: { type: Number },
        procedureIncluded: { type: String },
        servicesOffered: { type: String }
    },
    priceBreakdown: {
        baseServicePrice: Number,
        originalBasePrice: { type: Number, default: 0 },
        slotSurcharge: Number,
        consumableTotal: Number,
        travelFee: { type: Number, default: 0 },
        deliveryCharge: { type: Number, default: 0 },
        originalTravelFee: { type: Number, default: 0 },
        couponDiscount: { type: Number, default: 0 },
        fasterServiceCharge: { type: Number, default: 0 },
        taxAmount: { type: Number, default: 0 },
        totalPrice: Number,
        cancellationFeeApplied: { type: Number, default: 0 },
        noShowFeeApplied: { type: Number, default: 0 }
    },
    couponCode: { type: String, uppercase: true },
    appliedCoupon: {
        couponId: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon' },
        discountAmount: { type: Number, default: 0 },
        couponName: String
    },
    patients: [{
        patientId: { type: String },
        name: String,
        age: Number,
        gender: { type: String, enum: ['Male', 'Female', 'Other'] },
        relation: String
    }],
    assessmentLocation: { 
        type: String, 
        enum: ['At Home', 'At Hospital'], 
        required: true 
    },
    healthDetails: { 
        height: String,
        dob: Date,
        language: String,
        specialInstructions: String
    },
    schedule: {
        startDate: Date,
        endDate: Date,
        startTime: String,
        endTime: String,
        duration: { 
            type: String, 
            enum: ['One day One Time', 'For Multiple Days', 'Acc. To Per/Hours'] 
        }
    },
    totalPrice: Number,
    address: {
        name: String,
        phone: String,
        houseNo: String,
        sector: String,
        landmark: String,
        city: String,
        state: String,
        country: String,
        pincode: String,
        addressType: { type: String, default: 'Home' },
        // GeoJSON [longitude, latitude] format
        location: {
            type: { type: String, enum: ['Point'], default: 'Point' },
            coordinates: { type: [Number], default: [76.7179, 30.7046] }
        }
    },
    status: { 
        type: String, 
        enum: ['Pending', 'Confirmed', 'Assigned', 'On-The-Way', 'Arrived', 'Service-Started', 'Completed', 'Cancelled', 'No-Show'],  
        default: 'Pending' 
    },
    selectedConsumables: [{
        consumableId: { type: mongoose.Schema.Types.ObjectId, ref: 'MasterConsumable' },
        itemName: String,
        price: Number,
        unitType: String
    }],
    needConsumable: { type: Boolean, default: false },
    prescriptionImage: String,

    // --- Authoritative Lifecycle Timestamps & Flags ---
    driverAccepted: { type: Boolean, default: false },
    acceptedAt: { type: Date, default: null },
    journeyStartedAt: { type: Date, default: null },
    arrivedAt: { type: Date, default: null },
    noShowEligibleAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    completionSubmitted: { type: Boolean, default: false },
    completionSubmittedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    
    // Clinical Notes & Progress
    serviceNotes: { type: String, default: null },
    progressPhotos: [{ type: String }],
    handmadeInvoice: { type: String, default: null },

    // Extra Charges & Reconciliation
    usedConsumable: { type: Boolean, default: false },
    consumablesSelected: [{
        name: String,
        price: Number
    }],
    totalConsumableCharges: { type: Number, default: 0 },
    earlyCompleteNotes: { type: String, default: null },
    extraServicePayment: { type: Number, default: 0 },
    cancelReason: { type: String, default: null },
    additionalComments: { type: String, default: null },

    // Dual 4-Digit OTPs & Security Attempts Limit
    serviceOTP: { type: String, default: null },
    completionOTP: { type: String, default: null },
    startOtpAttempts: { type: Number, default: 0 },
    completionOtpAttempts: { type: Number, default: 0 },
    rejectedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Driver' }],

    paymentMethod: { 
        type: String, 
        enum: [
            'Online', 'COD', 'UPI', 'Card', 'Netbanking', 'Wallet', 
            'online', 'cod', 'upi', 'card', 'netbanking', 'wallet', 'emi', 'paylater',
            'ONLINE', 'COD'
        ], 
        default: 'COD' 
    },
    paymentStatus: { 
        type: String, 
        enum: ['Pending', 'Paid', 'Done', 'Failed', 'Refunded', 'Refund-Initiated'], 
        default: 'Pending' 
    },
    paymentDetails: {
        razorpayPaymentId: { type: String, default: "" },
        razorpayOrderId: { type: String, default: "" },
        razorpaySignature: { type: String, default: "" },
        method: { type: String, default: "" },
        amount: { type: Number, default: 0 },
        currency: { type: String, default: "INR" },
        status: { type: String, default: "" },
        bank: { type: String, default: "" },
        wallet: { type: String, default: "" },
        vpa: { type: String, default: "" },
        cardDetails: {
            last4: String,
            network: String,
            type: String
        },
        paidAt: { type: Date, default: null }
    },
    prescriptionRequestId: { 
        type: mongoose.Schema.Types.ObjectId, 
        ref: 'NursingPrescriptionRequest',
        default: null 
    },
    subscriptionDetails: {
        isSubscriptionApplied: { type: Boolean, default: false },
        userSubscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserSubscription', default: null },
        planName: { type: String, default: "" }
    },
    hospitalDetails: {
        hospitalId: { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', default: null },
        isHKHospital: { type: Boolean, default: false },
        hospitalName: { type: String, default: "" },
        hospitalAddress: { type: String, default: "" },
        city: { type: String, default: "" },
        wardName: { type: String, default: "" },
        bedNumber: { type: String, default: "" },
        floorNumber: { type: String, default: "" },
        location: {
            type: { type: String, enum: ['Point'], default: 'Point' },
            coordinates: { type: [Number], default: [76.7179, 30.7046] }
        }
    },
    dailySessions: [{
        sessionNumber: { type: Number, default: 1 },
        sessionDate: { type: Date, default: Date.now },
        status: { type: String, enum: ['Scheduled', 'In-Progress', 'Completed'], default: 'Scheduled' },
        staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
        staffName: { type: String, default: "" },
        startedAt: { type: Date },
        completedAt: { type: Date },
        sessionAmount: { type: Number, default: 0 },
        extraCharges: { type: Number, default: 0 },
        currentSessionAmountDue: { type: Number, default: 0 },
        paymentStatus: { type: String, enum: ['Pending', 'Paid'], default: 'Pending' },
        serviceNotes: { type: String, default: "" },
        progressPhotos: [{ type: String }],
        extraConsumablesCharges: { type: Number, default: 0 },
        extraServicePayment: { type: Number, default: 0 }
    }]
}, { timestamps: true });

nurseBookingSchema.index({ nurseId: 1, status: 1 });
nurseBookingSchema.index({ "schedule.startDate": 1, "schedule.endDate": 1 });
nurseBookingSchema.index({ userId: 1 });
nurseBookingSchema.index({ assignedStaffId: 1, status: 1 });
nurseBookingSchema.index({ assignedStaffId: 1, createdAt: -1 });

module.exports = mongoose.model('NurseBooking', nurseBookingSchema);