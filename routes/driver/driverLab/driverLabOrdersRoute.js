const express = require('express');
const router = express.Router();
const { driverDocUploads } = require('../../../middleware/multer'); 
const { protect } = require('../../../middleware/authMiddleware');

const { 
    forgotPassword,
    verifyForgotOtp,
    resetPassword,
    changePassword,
    updateProfile,getLatestDriverProfileRequest,
    toggleDriverStatus,
    getLabDashboard,
    getDriverOrders,
    getOrderDetail,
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
    
    // Listings controls
    getAvailableTests,
    getAvailablePackages,
    getPackageDetail,
    rejectOrderWithReason,
    getLabCatalogue
} = require('../../../controllers/driver/driverLab/LabDriverOrders');

// Base URL: /driver/lab

// ==========================================
// 1. AUTHENTICATION & PROFILE ACTIONS
// ==========================================
router.post('/forgot-password', forgotPassword);
router.post('/verify-forgot-otp', verifyForgotOtp);
router.post('/reset-password', resetPassword);
router.patch('/change-password', protect('driver'), changePassword);
router.put('/update-profile', protect('driver'), driverDocUploads, updateProfile);
router.get('/profile/update-status', protect('driver'), getLatestDriverProfileRequest);
router.patch('/toggle-status', protect('driver'), toggleDriverStatus);
router.get('/contact-admin', protect('driver'), getAdminContact);

// ==========================================
// 2. DIAGNOSTIC WORKFLOWS
// ==========================================
router.get('/dashboard', protect('driver'), getLabDashboard);
router.get('/orders/list', protect('driver'), getDriverOrders);
// LB-04 & LB-05: Detail & Lab Deposit Confirmation
router.get('/orders/detail/:id', protect('driver'), getOrderDetail);
router.post('/orders/deliver-lab/:id', protect('driver'), deliverSampleToLab);

router.get('/catalogue', protect('driver'), getLabCatalogue);
// LB-01: Single Standardized Response Route (Accepts :id or :orderId)
router.post('/orders/respond/:id', protect('driver'), respondToOrder);
router.post('/orders/respond', protect('driver'), respondToOrder);

router.patch('/orders/start/:orderId', protect('driver'), startDelivery); 
router.patch('/orders/arrive/:orderId', protect('driver'), arriveAtLocation); 
router.post('/orders/verify-otp', protect('driver'), verifySampleCollection); 
router.patch('/orders/transit-to-lab/:orderId', protect('driver'), startSampleTransitToLab);
// router.post('/orders/deliver-lab/:orderId', protect('driver'), deliverSampleToLab);

router.post('/orders/no-response/:orderId', protect('driver'), reportNoResponse); 

router.patch('/orders/reject-reason/:orderId', protect('driver'), rejectOrderWithReason);

// ==========================================
// 3. DYNAMIC ADDITIONS & AT-HOME LOGS
// ==========================================
router.post('/orders/create', protect('driver'), createBookingAtHome); 
router.post('/orders/add-family/:bookingId', protect('driver'), addFamilyToBooking); 
router.patch('/orders/add-items/:bookingId', protect('driver'), appendItemsToBooking); 
router.post('/orders/reassign-emergency', protect('driver'), reassignLabOrderDueToEmergency);

// ==========================================
// 4. HISTORY & INFORMATION
// ==========================================
router.get('/orders/history', protect('driver'), getDriverHistory);
router.get('/terms', protect('driver'), getTermsAndConditions);
router.get('/about', protect('driver'), getAboutContent);

// ==========================================
// 5. DOORSTEP PAYMENT PATHS
// ==========================================
// LB-02: Doorstep Payment QR & Verification
router.post('/orders/doorstep-payment/:id', protect('driver'), createDoorstepOrder);
router.post('/orders/verify-doorstep-payment/:id', protect('driver'), verifyDoorstepPayment);
router.post('/orders/collect-cash/:bookingId', protect('driver'), collectCashPayment); 

// ==========================================
// 💡 6. NEW LISTINGS (Figma Screen 9, 10 Selection)
// ==========================================
router.get('/tests', protect('driver'), getAvailableTests); // Dynamic tests search listings
router.get('/packages', protect('driver'), getAvailablePackages); // Dynamic packages listings
router.get('/packages/detail/:packageId', protect('driver'), getPackageDetail); // Full Package Tests included

module.exports = router;