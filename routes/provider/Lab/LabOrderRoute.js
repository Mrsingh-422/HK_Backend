// routes/provider/Lab/labsOrder.js

const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');
const { labDocUploads, labReportUpload } = require('../../../middleware/multer'); 
const { 
    getLabStats, 
    getOrders, 
    handleOrderAction, 
    assignStaff, 
    updateProgressStatus, 
    uploadReport ,
    getReportData,            
        uploadClientGeneratedPDF, 
    
    getReportTemplates,getReportTemplatesDropdown, // 👈 Added
    getReportTemplatesForBooking, // 👈 Added
    saveDraftResults, // 👈 Added
    getDraftResults, // 👈 Added
    getLabOrderHistory,

    getProviderLabPrescriptionRequests,
    getProviderLabPrescriptionRequestDetails,
    startLabPrescriptionReview,
    submitLabReviewBill,
    rejectLabPrescriptionRequest,
    getAvailablePhlebotomists,
    reassignDriverStaff,
    getBookingTrackingDetails,
    getPhlebotomistActiveDetail,
    labWalkInNoShow,
    getLabOrderDetail
} = require('../../../controllers/provider/Lab/LabsOrder');

const { getLabVendorReportSignedUrl, downloadLabVendorReport } = require('../../../controllers/user/Lab/ReportAccess');

// Base URL: /provider/labs

// Get statistics for dashboard
router.get('/dashboard', protect('provider'), getLabStats);

// Get orders list (supports status & priority filters)
router.get('/orders', protect('provider'), getOrders); 

// Accept/Reject booking
router.patch('/order-action/:orderId', protect('provider'), handleOrderAction);

// Assign staff / phlebotomist
router.patch('/assign-staff/:orderId', protect('provider'), assignStaff);

// Update testing status
router.patch('/update-progress/:orderId', protect('provider'), updateProgressStatus);
 
// Upload report PDF
router.post('/upload-report/:orderId', protect('provider'), labReportUpload, uploadReport);

// 🚨 NEW REAL-TIME SMART REPORT HANDSHAKE ENDPOINTS
router.get('/report-templates', protect('provider'), getReportTemplates);
router.get('/report-templates/dropdown', protect('provider'), getReportTemplatesDropdown); // Dropdown List API
router.get('/report-templates/booking/:orderId', protect('provider'), getReportTemplatesForBooking); // Smart Auto-Resolver API

router.post('/save-draft/:orderId', protect('provider'), saveDraftResults); // Save Draft API
router.get('/get-draft/:orderId', protect('provider'), getDraftResults); // Get Draft API

router.get('/get-report-data/:orderId', protect('provider'), getReportData);
router.post('/upload-client-pdf/:orderId', protect('provider'), labReportUpload, uploadClientGeneratedPDF); // 👈 Replaced userReportUploads with labReportUpload

router.get('/order-history', protect('provider'), getLabOrderHistory);

// AI prescriptioin Flow
router.get(
    '/prescription-request/list', 
    protect('provider'), 
    getProviderLabPrescriptionRequests
);

router.get(
    '/prescription-request/details/:requestId', 
    protect('provider'), 
    getProviderLabPrescriptionRequestDetails
);

router.post(
    '/prescription-request/start-review/:requestId', 
    protect('provider'), 
    startLabPrescriptionReview
);

router.post(
    '/prescription-request/review/:requestId', 
    protect('provider'), 
    submitLabReviewBill
);

router.post(
    '/prescription-request/reject/:requestId', 
    protect('provider'), 
    rejectLabPrescriptionRequest
);
 
router.get('/available-phlebotomists', protect('provider'), getAvailablePhlebotomists);
 
// Assign staff / phlebotomist (First time)
// router.patch('/assign-staff/:orderId', protect('provider'), assignDriverStaff);
 
// Re-assign staff / phlebotomist (Changes driver and resets timestamps)
router.patch('/reassign-staff/:orderId', protect('provider'), reassignDriverStaff);
 
// Get live tracking detail schema for modal popups
router.get('/booking-tracking/:orderId', protect('provider'), getBookingTrackingDetails);
router.get('/phlebotomist-detail/:phlebotomistId', protect('provider'), getPhlebotomistActiveDetail);

router.post('/walk-in/no-show', protect('provider'), labWalkInNoShow);

 router.get('/order-details/:orderId', protect('provider'), getLabOrderDetail);




/////////////// controller in ReportAccess.js file
// Fix LV-07 Multer mismatch (labDocUploads -> labReportUpload)
router.post('/upload-report/:orderId', protect('provider'), labReportUpload, uploadReport);

router.get('/reports/signed-url/:bookingId', protect('provider'), getLabVendorReportSignedUrl);
router.get('/reports/download/:bookingId', protect('provider'), downloadLabVendorReport);



module.exports = router;