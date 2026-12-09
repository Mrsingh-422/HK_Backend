const PoliceStaff = require('../../../models/PoliceStaff');
const PoliceCase = require('../../../models/PoliceCase');
const LeaveRequest = require('../../../models/LeaveRequest');
const bcrypt = require('bcryptjs');
const moment = require('moment'); // Required for "Running: X Days" logic
const PoliceNotification = require('../../../models/PoliceNotification');
 
// --- DASHBOARD (Screen 1 - Includes Duty & Shift Status for Check-In/Check-Out Toggle) ---
const getStaffDashboard = async (req, res) => {
    try {
        const staffId = req.user.id;

        const stats = {
            fresh: await PoliceCase.countDocuments({ 
                assignedStaff: staffId, 
                status: { $in: ['Fresh', 'Pending'] }
            }),
            pending: await PoliceCase.countDocuments({ 
                assignedStaff: staffId, 
                status: { $in: ['Under Investigation', 'On Hold', 'Critical'] }
            }),
            closed: await PoliceCase.countDocuments({ 
                assignedStaff: staffId, 
                status: { $in: ['Closed', 'Archived'] }
            })
        };

        res.json({
            success: true,
            data: {
                officerName: req.user.fullName,
                badgeId: req.user.badgeId,
                profileImage: req.user.profileImage,
                status: req.user.status || 'On Duty', // 'On Duty', 'Off Duty', 'On Leave'
                shift: req.user.shift || 'Shift A (08:00 - 16:00)',
                lastCheckIn: req.user.lastCheckIn || null,
                lastCheckOut: req.user.lastCheckOut || null,
                stats
            }
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

 
// --- CASE MANAGEMENT (Screens 10, 12, 19) ---
 
const getAssignedCases = async (req, res) => {
    try {
        const { priority, search, status } = req.query;
        let query = { assignedStaff: req.user.id };
 
        if (status) {
            if (status === 'Fresh') {
                query.status = { $in: ['Fresh', 'Pending'] };
            } else {
                query.status = status;
            }
        }
        if (priority && priority !== 'All') query.severity = priority;
        if (search) query.caseNo = new RegExp(search, 'i');
 
        const cases = await PoliceCase.find(query).sort({ createdAt: -1 });
 
        // FIX: Safe object destructuring taaki null/lean query par crash na ho
        const formattedCases = cases.map(c => {
            const doc = c._doc ? c._doc : c;
            const start = moment(doc.updatedAt || doc.createdAt || Date.now());
            const now = moment();
            return {
                ...doc,
                runningDays: now.diff(start, 'days') || 0
            };
        });
 
        res.json({ success: true, data: formattedCases });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};
 
// Accept Case (Image 12)
const acceptCase = async (req, res) => {
    try {
        const updatedCase = await PoliceCase.findByIdAndUpdate(
            req.params.id,
            { status: 'Under Investigation', 'progress.isAccepted': true },
            { new: true }
        );
        res.json({ success: true, message: "Case Accepted", data: updatedCase });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
 
// Update Progress Dots (Image 19)
const updateProgressStep = async (req, res) => {
    try {
        const { step } = req.body; // 'isSiteVisited', 'isReportSubmitted'
        const update = {};
        update[`progress.${step}`] = true;
 
        const updatedCase = await PoliceCase.findByIdAndUpdate(req.params.id, update, { new: true });
        res.json({ success: true, message: "Progress Updated", data: updatedCase });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
 
// Add Evidence / Attach Document (Null-Safe)
const uploadEvidence = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ message: "No file uploaded" });
 
        const pcase = await PoliceCase.findById(req.params.id);
        if (!pcase) {
            return res.status(404).json({ success: false, message: "Case not found" });
        }

        const newEvidence = {
            fileName: req.file.originalname,
            fileUrl: `/uploads/police_staff/${req.file.filename}`,
            fileType: req.file.mimetype.startsWith('image/') ? 'Image' : (req.file.mimetype.startsWith('video/') ? 'Video' : 'Document'),
            uploadedAt: Date.now()
        };
 
        if (!Array.isArray(pcase.evidence)) pcase.evidence = [];
        pcase.evidence.push(newEvidence);
        if (!pcase.progress) pcase.progress = {};
        pcase.progress.isEvidenceCollected = true;
        await pcase.save();
 
        res.json({ success: true, message: "Document Attached Successfully", data: pcase });
    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};
 
const closeCase = async (req, res) => {
    try {
        const closedCase = await PoliceCase.findByIdAndUpdate(
            req.params.id,
            { status: 'Closed', 'progress.isReportSubmitted': true },
            { new: true }
        );
        res.json({ success: true, message: "Case Closed Successfully" });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
 
// OFFICER PROFILE (Screen 26 - Null-Safe Station Lookup)
const getDetailedProfile = async (req, res) => {
    try {
        const staffId = req.user.id;
        const staff = await PoliceStaff.findById(staffId).populate('stationId');
        if (!staff) {
            return res.status(404).json({ success: false, message: "Officer profile not found" });
        }
 
        const activeCases = await PoliceCase.countDocuments({ assignedStaff: staffId, status: 'Under Investigation' });
        
        const activity = await PoliceCase.find({ assignedStaff: staffId })
            .sort({ updatedAt: -1 })
            .limit(5);
 
        res.json({
            success: true,
            data: {
                fullName: staff.fullName,
                rank: staff.rank,
                badgeId: staff.badgeId,
                status: staff.status, // 'On Duty', 'Off Duty', 'On Leave'
                shift: staff.shift,
                lastCheckIn: staff.lastCheckIn,
                lastCheckOut: staff.lastCheckOut,
                stationName: staff.stationId?.stationName || "Assigned Station",
                joiningDate: staff.createdAt,
                stats: {
                    activeCases,
                    attendance: "96%",
                },
                recentActivity: activity
            }
        });
    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};

 
// --- PROFILE SETTINGS (Screens 8, 9) ---
 
const updateProfile = async (req, res) => {
    try {
        const updates = req.body;
        if (req.file) updates.profileImage = `/uploads/police_staff/${req.file.filename}`;
 
        const updated = await PoliceStaff.findByIdAndUpdate(req.user.id, updates, { new: true });
        res.json({ success: true, message: "Profile Updated Successfully", data: updated });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
 
const changePassword = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        const staff = await PoliceStaff.findById(req.user.id).select('+password');
        
        const isMatch = await bcrypt.compare(oldPassword, staff.password);
        if (!isMatch) return res.status(400).json({ message: "Current password is wrong" });
 
        staff.password = await bcrypt.hash(newPassword, 10);
        await staff.save();
        res.json({ success: true, message: "Password Changed" });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
 
// --- LEAVE REQUEST (Screens 5, 6) ---
const submitLeave = async (req, res) => {
    try {
        const { leaveType, duration, startDate, endDate, reason } = req.body;
        const leave = await LeaveRequest.create({
            stationId: req.user.stationId,
            staffId: req.user.id,
            leaveType, duration, startDate, endDate, reason
        });
        res.status(201).json({ success: true, message: "Leave Request Submitted", data: leave });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
 
/**
 * 1A. SHIFT CHECK-IN (On-Duty Activation)
 * Endpoint: POST /policeStationStaff/staff/shift/check-in
 */
const checkInShift = async (req, res) => {
    try {
        const staffId = req.user.id;
        const { shift } = req.body || {};

        const currentStaff = await PoliceStaff.findById(staffId);
        if (!currentStaff) {
            return res.status(404).json({ success: false, message: "Officer profile not found." });
        }

        // Preserve officer's existing assigned shift (Shift A / Shift B / Night Shift) unless overridden
        const allowedShifts = ['Shift A (08:00 - 16:00)', 'Shift B (16:00 - 00:00)', 'Night Shift'];
        const activeShift = (shift && allowedShifts.includes(shift))
            ? shift
            : (currentStaff.shift && currentStaff.shift !== 'Off Duty' ? currentStaff.shift : 'Shift A (08:00 - 16:00)');

        const now = new Date();
        const updatedStaff = await PoliceStaff.findByIdAndUpdate(
            staffId,
            {
                $set: {
                    status: 'On Duty',
                    shift: activeShift,
                    lastCheckIn: now
                }
            },
            { new: true }
        );

        res.json({
            success: true,
            message: "Shift Checked-in successfully. You are now On Duty.",
            data: {
                fullName: updatedStaff.fullName,
                status: updatedStaff.status,
                shift: updatedStaff.shift,
                lastCheckIn: updatedStaff.lastCheckIn,
                checkInTimeFormatted: moment(now).format('hh:mm A')
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 1B. SHIFT CHECK-OUT (Off-Duty Deactivation - Preserves Assigned Shift for Next Day)
 * Endpoint: POST /policeStationStaff/staff/shift/check-out
 */
const checkOutShift = async (req, res) => {
    try {
        const staffId = req.user.id;

        const currentStaff = await PoliceStaff.findById(staffId);
        if (!currentStaff) {
            return res.status(404).json({ success: false, message: "Officer profile not found." });
        }

        if (currentStaff.status === 'Off Duty') {
            return res.status(400).json({ 
                success: false, 
                message: "You are already Checked-Out (Off Duty)." 
            });
        }

        const now = new Date();
        // Set status to 'Off Duty' while keeping 'shift' intact so the officer does not lose their Shift A/B assignment
        const updatedStaff = await PoliceStaff.findByIdAndUpdate(
            staffId,
            {
                $set: {
                    status: 'Off Duty',
                    lastCheckOut: now
                }
            },
            { new: true }
        );

        res.json({
            success: true,
            message: "Shift Checked-out successfully. You are now Off Duty.",
            data: {
                fullName: updatedStaff.fullName,
                status: updatedStaff.status,
                shift: updatedStaff.shift,
                lastCheckIn: updatedStaff.lastCheckIn,
                lastCheckOut: updatedStaff.lastCheckOut,
                checkOutTimeFormatted: moment(now).format('hh:mm A')
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};




/**
 * 2. SUBMIT ROSTER REQUEST (Leave, Present, Shift Change, Overtime)
 * Figma Link: Screen 41 (Present Tab), Screen 43 (Leave Tab with Medical Certificate upload)
 */
const submitRosterRequest = async (req, res) => {
    try {
        const { requestType, leaveType, duration, startDate, endDate, reason, fromShift, toShift } = req.body;

        const requestPayload = {
            stationId: req.user.stationId,
            staffId: req.user.id,
            requestType: requestType || 'Leave',
            duration: duration || "1 Day",
            startDate,
            endDate,
            reason
        };

        // Figma Screen 43: Medical Certificate Attachment handling (Optional)
        if (req.file) {
            requestPayload.reason += ` | Attachment: /uploads/police_staff/${req.file.filename}`;
        }

        // Schema validation compatibility (leaveType is required in Mongoose Schema)
        if (requestType === 'Shift Change' || requestType === 'Present') {
            requestPayload.leaveType = 'Casual Leave'; // Fallback mapping to satisfy schema schema validator
            requestPayload.shiftDetails = {
                fromShift: fromShift || 'Morning',
                toShift: toShift || 'Night'
            };
        } else {
            requestPayload.leaveType = leaveType || 'Sick Leave';
        }

        const leave = await LeaveRequest.create(requestPayload);

        res.status(201).json({
            success: true,
            message: `${requestType || 'Leave'} Request Submitted successfully`,
            data: leave
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 3. CLOSE CASE WITH REMARKS & FINAL REPORT FILE
 * Figma Link: Screen 40 (Close Case page - status dropdown, final remarks text, and report file upload)
 */
const closeCaseWithReport = async (req, res) => {
    try {
        const { id } = req.params;
        const { remarks, severityStatus } = req.body; // severityStatus: 'Suspect Arrested', 'False Report' etc.

        const updateData = {
            status: 'Closed',
            'progress.isReportSubmitted': true,
            remarks: remarks || "Case resolved smoothly.",
            severityStatus: severityStatus || "Resolved",
            resolvedAt: Date.now()
        };

        // Image 40: Optional Final Report file PDF/DOCX handling
        if (req.file) {
            const finalReportDoc = {
                fileName: req.file.originalname,
                fileUrl: `/uploads/police_staff/${req.file.filename}`,
                fileType: 'Document',
                fileSize: `${(req.file.size / (1024 * 1024)).toFixed(2)} MB`,
                uploadedAt: Date.now()
            };
            // Pushing the final report to the evidence array as a validated Document
            await PoliceCase.findByIdAndUpdate(id, { $push: { evidence: finalReportDoc } });
        }

        const closedCase = await PoliceCase.findByIdAndUpdate(
            id,
            { $set: updateData },
            { new: true }
        );

        if (!closedCase) {
            return res.status(404).json({ success: false, message: "Case not found" });
        }

        res.json({
            success: true,
            message: "Case Closed Successfully with final report registration",
            data: closedCase
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 1. UPDATE DETAILED CASE STATUS (On-Ground Progress)
 * Figma Link: Screen 40/17 (Using req.files array)
 */
const updateStaffCaseStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { statusStep, remarks } = req.body; 

        const allowedSteps = [
            'Site Visit Completed', 
            'Evidence Collected', 
            'Suspect Identified', 
            'Suspect Arrested', 
            'Awaiting Approval', 
            'Investigation Ongoing'
        ];

        if (!statusStep || !allowedSteps.includes(statusStep)) {
            return res.status(400).json({ success: false, message: "Invalid status step value." });
        }

        const caseData = await PoliceCase.findById(id);
        if (!caseData) {
            return res.status(404).json({ success: false, message: "Case not found." });
        }

        if (statusStep === 'Site Visit Completed') {
            caseData.progress.isSiteVisited = true;
        } else if (statusStep === 'Evidence Collected') {
            caseData.progress.isEvidenceCollected = true;
        } else if (statusStep === 'Suspect Arrested') {
            caseData.legalProgress.arrestStatus = 'Arrested';
        }

        caseData.severityStatus = statusStep;
        
        if (remarks) {
            caseData.remarks = `[Milestone: ${statusStep}] - ${remarks}\n` + (caseData.remarks || '');
        }

        // FIX: Safe array extraction jo single file aur multi-file dono accept kare bina crash hue
        const filesList = req.files ? (Array.isArray(req.files) ? req.files : Object.values(req.files).flat()) : (req.file ? [req.file] : []);

        if (filesList.length > 0) {
            filesList.forEach(file => {
                let cleanPath = file.path.replace(/\\/g, '/');
                cleanPath = cleanPath.startsWith('public/') ? cleanPath.replace('public/', '/') : (cleanPath.startsWith('/') ? cleanPath : '/' + cleanPath);

                caseData.evidence.push({
                    fileName: file.originalname,
                    fileUrl: cleanPath,
                    fileType: file.mimetype.startsWith('image/') ? 'Image' : 'Document',
                    fileSize: `${(file.size / (1024 * 1024)).toFixed(2)} MB`,
                    uploadedAt: Date.now()
                });
            });
        }

        await caseData.save();

        res.json({
            success: true,
            message: `Case progress status updated to: ${statusStep}`,
            data: caseData
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 2. ADD EVIDENCE / UPLOAD MEDIA FROM GROUND STAFF
 * Figma Link: Card Button "Add Evidence" -> Screen 8 (Using req.files array)
 */
const addStaffCaseEvidence = async (req, res) => {
    try {
        const { id } = req.params;
        const { evidenceType, description } = req.body;

        // FIX: Safe multi-part handler
        const filesList = req.files ? (Array.isArray(req.files) ? req.files : Object.values(req.files).flat()) : (req.file ? [req.file] : []);

        if (filesList.length === 0) {
            return res.status(400).json({ success: false, message: "Please upload at least one evidence file." });
        }

        const allowedEvidenceTypes = ['Photo', 'Video', 'FIR Copy', 'Witness Statement', 'Forensic Report'];
        if (!evidenceType || !allowedEvidenceTypes.includes(evidenceType)) {
            return res.status(400).json({ success: false, message: "Invalid evidence type value." });
        }

        const caseData = await PoliceCase.findById(id);
        if (!caseData) {
            return res.status(404).json({ success: false, message: "Case not found." });
        }

        filesList.forEach(file => {
            let schemaFileType = 'Document';
            if (file.mimetype.startsWith('image/')) schemaFileType = 'Image';
            else if (file.mimetype.startsWith('video/')) schemaFileType = 'Video';

            let cleanPath = file.path.replace(/\\/g, '/');
            cleanPath = cleanPath.startsWith('public/') ? cleanPath.replace('public/', '/') : (cleanPath.startsWith('/') ? cleanPath : '/' + cleanPath);

            caseData.evidence.push({
                fileName: file.originalname,
                fileUrl: cleanPath,
                fileType: schemaFileType,
                fileSize: `${(file.size / (1024 * 1024)).toFixed(2)} MB`,
                uploadedAt: Date.now()
            });
        });

        caseData.progress.isEvidenceCollected = true;
        caseData.remarks = `[Evidence Attached: ${evidenceType}] - ${description || 'No description'}\n` + (caseData.remarks || '');
        
        await caseData.save();

        res.json({
            success: true,
            message: `${filesList.length} Evidence file(s) successfully submitted`,
            data: caseData
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};



/**
 * GET STAFF CASE HISTORY (Closed vs Transferred)
 * Figma Link: Screen 12 (History page - tabs: Closed vs Transferred)
 */
const getStaffCaseHistory = async (req, res) => {
    try {
        const staffId = req.user.id;
        const { tab, search } = req.query; // Expects 'Closed' or 'Transferred'
        let query = { assignedStaff: staffId };

        if (tab === 'Transferred') {
            query.status = 'Archived';
            query.emergencyOverride = true; // Logged for transferred scope
        } else {
            query.status = 'Closed';
        }

        if (search) {
            query.caseNo = new RegExp(search, 'i');
        }

        const cases = await PoliceCase.find(query)
            .populate('stationId', 'stationName stationCode shoName')
            .populate('transferDetails.transferredTo', 'stationName stationCode shoName')
            .sort({ resolvedAt: -1, updatedAt: -1 });

        res.json({
            success: true,
            count: cases.length,
            data: cases
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};




/**
 * 2B. GET OFFICER'S OWN SUBMITTED LEAVE & ROSTER REQUESTS
 * Endpoint: GET /policeStationStaff/staff/leave/my-requests
 */
const getMyRosterRequests = async (req, res) => {
    try {
        const staffId = req.user.id;
        const { status, requestType } = req.query;

        const query = { staffId };
        if (status && status !== 'All') {
            query.status = status; // 'Pending', 'Approved', 'Rejected'
        }
        if (requestType && requestType !== 'All') {
            query.requestType = requestType; // 'Leave', 'Shift Change', 'Present', 'Overtime'
        }

        const requests = await LeaveRequest.find(query)
            .sort({ createdAt: -1 });

        res.json({
            success: true,
            count: requests.length,
            data: requests
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 4. GET STAFF NOTIFICATIONS (Connected to PoliceNotification Collection)
 * Endpoint: GET /policeStationStaff/staff/notifications
 */
const getStaffNotifications = async (req, res) => {
    try {
        const staffId = req.user.id;

        const list = await PoliceNotification.find({
            recipientId: staffId,
            recipientRole: 'Police-Staff'
        }).sort({ createdAt: -1 });

        const unreadCount = await PoliceNotification.countDocuments({
            recipientId: staffId,
            recipientRole: 'Police-Staff',
            isRead: false
        });

        res.json({
            success: true,
            message: "Notifications fetched successfully",
            unreadCount,
            count: list.length,
            data: list
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 5. MARK ALL STAFF NOTIFICATIONS AS READ
 * Endpoint: PUT /policeStationStaff/staff/notifications/mark-all-read
 */
const markAllStaffNotificationsRead = async (req, res) => {
    try {
        const result = await PoliceNotification.updateMany(
            {
                recipientId: req.user.id,
                recipientRole: 'Police-Staff',
                isRead: false
            },
            { $set: { isRead: true } }
        );

        res.json({
            success: true,
            message: "All notifications marked as read successfully",
            updatedCount: result.modifiedCount || 0
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 6. DELETE STAFF NOTIFICATION
 * Endpoint: DELETE /policeStationStaff/staff/notifications/:id
 */
const deleteStaffNotification = async (req, res) => {
    try {
        const deleted = await PoliceNotification.findOneAndDelete({
            _id: req.params.id,
            recipientId: req.user.id
        });

        if (!deleted) {
            return res.status(404).json({ success: false, message: "Notification not found" });
        }

        res.json({
            success: true,
            message: "Notification deleted successfully"
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


module.exports = {
    getStaffDashboard,
    getAssignedCases,
    acceptCase,
    updateProgressStep,
    uploadEvidence,
    closeCase,
    getDetailedProfile,
    updateProfile,
    changePassword,
    submitLeave,

    checkInShift,checkOutShift,
    submitRosterRequest,
    closeCaseWithReport,updateStaffCaseStatus ,addStaffCaseEvidence,getStaffCaseHistory,
    getMyRosterRequests,
    getStaffNotifications,
    markAllStaffNotificationsRead,
    deleteStaffNotification

};