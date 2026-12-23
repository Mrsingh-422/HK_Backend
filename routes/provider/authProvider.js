const express = require('express');
const router = express.Router();
const { protect } = require('../../middleware/authMiddleware');
const { labDocUploads, pharmacyDocUploads, nurseDocUploads } = require('../../middleware/multer'); // Multer import
const { 
    registerProvider, checkProviderExists,
    loginProvider, toggleProviderOnlineStatus,
    uploadLabDocs, uploadPharmacyDocs, uploadNurseDocs,
    forgotPasswordProvider, resetPasswordProvider ,getProviderProfile,
    updateProviderFcmToken,

    logoutProvider, getProviderNotifications, markProviderNotificationRead, markAllProviderNotificationsRead
} = require('../../controllers/provider/authProvider.js');

// Base route: /api/auth/provider

// 1. Step 1: Register (Basic Info)
router.post('/register', registerProvider);
router.post('/check-exists', checkProviderExists);

// 2. Step 2: Login (Get Token & check profileStatus)
router.post('/login', loginProvider);
router.patch('/status/toggle', protect('provider'), toggleProviderOnlineStatus);


router.post('/forgot-password', forgotPasswordProvider);
router.post('/reset-password', resetPasswordProvider);

// 3. Step 3: Complete Profile (Upload Documents)
// Lab
router.put('/upload-docs/lab', protect('lab'), labDocUploads, uploadLabDocs);
// Pharmacy
router.put('/upload-docs/pharmacy', protect('pharmacy'), pharmacyDocUploads, uploadPharmacyDocs);
// Nurse
router.put('/upload-docs/nurse', protect('nurse'), nurseDocUploads, uploadNurseDocs);

// 4. Get Profile (For Dashboard)
router.get('/profile', protect('provider'), getProviderProfile);

router.patch('/fcm-token', protect('provider'), updateProviderFcmToken);

router.post('/logout', protect('provider'), logoutProvider);
router.get('/notifications', protect('provider'), getProviderNotifications);
router.patch('/notifications/read/:id', protect('provider'), markProviderNotificationRead);
router.patch('/notifications/mark-all-read', protect('provider'), markAllProviderNotificationsRead);


module.exports = router;