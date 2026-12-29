// controllers/user/Lab/ReportAccess.js
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const LabBooking = require('../../../models/LabBooking');
const FileBackup = require('../../../models/FileBackup');
const { generateSignedReportPath, normalizeReportStoredPath } = require('../../../utils/signedReportUrl');
const { isValidPdfBuffer } = require('../../../utils/pdfValidator');


// Helper: Resolve booking by MongoDB _id or readable bookingId with ownership filter
const findAuthorizedBooking = async (bookingParam, ownerField, ownerId) => {
    const isObjId = mongoose.isValidObjectId(bookingParam);
    const query = {
        [ownerField]: ownerId,
        ...(isObjId ? { _id: bookingParam } : { bookingId: String(bookingParam).trim() })
    };
    return LabBooking.findOne(query)
        .select('bookingId userId labId status reportFile patientReports patients')
        .lean();
};

// BE-LAB-01 Helper: Match requested patientId strictly while supporting legacy records
const matchesPatientTarget = (patientDoc, requestedId) => {
    if (!requestedId) return false;
    const req = String(requestedId).trim().toLowerCase();
    
    // Check by patientId string
    if (patientDoc.patientId && String(patientDoc.patientId).trim().toLowerCase() === req) {
        return true;
    }
    // Check by MongoDB subdocument _id
    if (patientDoc._id && String(patientDoc._id).trim().toLowerCase() === req) {
        return true;
    }
    // Check by relation 'Self'
    if (req === 'self' && (patientDoc.relation?.toLowerCase() === 'self' || patientDoc.isMainUser === true)) {
        return true;
    }
    return false;
};


// Helper: Match requested patientId ('Self' or familyMember _id) against patientReports
// BE-LAB-01 Fix: Resolves Self correctly for legacy single-patient bookings without dropping filter
const resolvePatientReportFile = (booking, requestedPatientId = null) => {
    const reports = Array.isArray(booking.patientReports) ? booking.patientReports : [];
    const patients = Array.isArray(booking.patients) ? booking.patients : [];

    const hasExplicitPatient =
        requestedPatientId !== null &&
        requestedPatientId !== undefined &&
        String(requestedPatientId).trim() !== '';

    if (hasExplicitPatient) {
        const target = String(requestedPatientId).trim();
        const targetLower = target.toLowerCase();

        // 1. Direct match in patientReports[] by patientId
        const exactReportMatch = reports.find(r => 
            String(r.patientId).trim().toLowerCase() === targetLower
        );
        if (exactReportMatch?.reportFile) return exactReportMatch.reportFile;

        // 2. Map requested target to patient in patients[] array
        const matchedPatient = patients.find(p => matchesPatientTarget(p, target));
        if (matchedPatient) {
            // Find report mapped to this matched patient
            const mappedReport = reports.find(r => 
                matchesPatientTarget(matchedPatient, r.patientId) ||
                (matchedPatient._id && String(r.patientId) === String(matchedPatient._id))
            );
            if (mappedReport?.reportFile) return mappedReport.reportFile;
        }

        // 3. BE-LAB-01: Legacy Single-Patient Ownership Resolution
        // If booking has exactly 1 patient, and that patient is 'Self' (or single unambiguous owner),
        // and patientReports[] is empty, safely return booking.reportFile
        if (reports.length === 0 && booking.reportFile) {
            const isSinglePatient = patients.length <= 1;
            const isSelfRequest = targetLower === 'self';
            const matchesSingle = patients.length === 1 && matchesPatientTarget(patients[0], target);

            if (isSinglePatient && (isSelfRequest || matchesSingle)) {
                return booking.reportFile;
            }
        }

        // Multi-patient booking where requested patient has no report yet -> strict null (NEVER substitute)
        return null;
    }

    // No patientId query param passed (general booking report request)
    if (booking.reportFile) return booking.reportFile;
    if (reports.length > 0 && reports[0].reportFile) return reports[0].reportFile;
    return null;
};

// BE-LAB-02 Helper: Check physical disk and Mongo FileBackup; reject corrupt / 95-byte stubs
const resolveAndValidateStoredPdf = async (rawPath) => {
    const normalizedDbPath = normalizeReportStoredPath(rawPath);
    if (!normalizedDbPath) return { valid: false, reason: 'missing', filePath: null };

    const cleanRel = normalizedDbPath.replace(/^\/+/, '');
    const filePath = path.join(__dirname, '..', '..', '..', 'public', cleanRel);

    // 1. Check disk file
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isFile()) {
        const diskBuf = fs.readFileSync(filePath);
        if (isValidPdfBuffer(diskBuf)) {
            return { valid: true, reason: null, filePath, mimeType: 'application/pdf' };
        }
        // Disk has a corrupt/95-byte file -> check if Mongo FileBackup has a healthy copy
    }

    // 2. Check durable Mongo FileBackup
    const backup = await FileBackup.findOne({
        $or: [
            { filePath: normalizedDbPath },
            { fileName: path.posix.basename(cleanRel) }
        ]
    }).lean();

    if (backup && backup.fileData) {
        const buf = backup.fileData.buffer ? Buffer.from(backup.fileData.buffer) : Buffer.from(backup.fileData);
        if (isValidPdfBuffer(buf)) {
            const dir = path.dirname(filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(filePath, buf);
            return { valid: true, reason: null, filePath, mimeType: backup.mimeType || 'application/pdf' };
        }
        return { valid: false, reason: 'corrupt', filePath: null };
    }

    // Corrupt on disk and no backup exists
    if (fs.existsSync(filePath)) {
        return { valid: false, reason: 'corrupt', filePath: null };
    }

    return { valid: false, reason: 'missing', filePath: null };
};

// BE-LAB-02 Helper: Stream verified PDF file directly; returns 422 for corrupt, 404 for missing
const streamReportFile = async (res, rawPath) => {
    const check = await resolveAndValidateStoredPdf(rawPath);
    if (!check.valid) {
        if (check.reason === 'corrupt') {
            return res.status(422).json({
                success: false,
                errorType: 'INVALID_PDF',
                message: 'Stored report PDF is corrupted or unreadable (less than 256 bytes or missing PDF structure). Please ask the lab to re-upload.'
            });
        }
        return res.status(404).json({ success: false, message: 'Report PDF file not found on storage.' });
    }

    res.setHeader('Content-Type', check.mimeType || 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(check.filePath)}"`);
    return res.sendFile(check.filePath);
};

// @desc    User gets scoped, 15-min expiring signed URLs for their lab report(s)
// @route   GET /user/labs/reports/signed-url/:bookingId
// @access  Private (User)
const getUserReportSignedUrl = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { patientId } = req.query;

        const booking = await findAuthorizedBooking(bookingId, 'userId', req.user.id);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found or unauthorized." });
        }

        const targetPath = resolvePatientReportFile(booking, patientId);
        if (!targetPath) {
            return res.status(404).json({ success: false, message: "No report uploaded for the requested patient yet." });
        }

        // BE-LAB-02: Validate target report before issuing signed URL
        const fileCheck = await resolveAndValidateStoredPdf(targetPath);
        if (!fileCheck.valid) {
            return res.status(fileCheck.reason === 'corrupt' ? 422 : 404).json({
                success: false,
                errorType: fileCheck.reason === 'corrupt' ? 'INVALID_PDF' : 'FILE_MISSING',
                message: fileCheck.reason === 'corrupt'
                    ? "Stored report PDF is invalid or corrupted."
                    : "Report PDF file is missing from storage."
            });
        }

        const ttlSeconds = 900; // 15 minutes
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

        const patientReports = [];
        for (const pr of (booking.patientReports || [])) {
            const prCheck = await resolveAndValidateStoredPdf(pr.reportFile);
            if (prCheck.valid) {
                patientReports.push({
                    patientId: pr.patientId,
                    patientName: pr.patientName || "Patient",
                    signedUrl: generateSignedReportPath(pr.reportFile, ttlSeconds)
                });
            }
        }

        return res.status(200).json({
            success: true,
            bookingId: booking.bookingId,
            expiresInSeconds: ttlSeconds,
            expiresAt,
            signedUrl: generateSignedReportPath(targetPath, ttlSeconds),
            patientReports
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Authenticated direct PDF stream for User
// @route   GET /user/labs/reports/download/:bookingId
// @access  Private (User)
const downloadUserLabReport = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { patientId } = req.query;

        const booking = await findAuthorizedBooking(bookingId, 'userId', req.user.id);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found or unauthorized." });
        }

        const targetPath = resolvePatientReportFile(booking, patientId);
        if (!targetPath) {
            return res.status(404).json({ success: false, message: "Report PDF not available for this patient." });
        }

        return await streamReportFile(res, targetPath);
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Lab Vendor gets scoped, 15-min expiring signed URLs for their booking report(s)
// @route   GET /provider/labs/reports/signed-url/:bookingId
// @access  Private (Provider - Lab)
const getLabVendorReportSignedUrl = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { patientId } = req.query;

        const booking = await findAuthorizedBooking(bookingId, 'labId', req.user.id);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found or unauthorized." });
        }

        const targetPath = resolvePatientReportFile(booking, patientId);
        if (!targetPath) {
            return res.status(404).json({ success: false, message: "No report uploaded for the requested patient yet." });
        }

        const fileCheck = await resolveAndValidateStoredPdf(targetPath);
        if (!fileCheck.valid) {
            return res.status(fileCheck.reason === 'corrupt' ? 422 : 404).json({
                success: false,
                errorType: fileCheck.reason === 'corrupt' ? 'INVALID_PDF' : 'FILE_MISSING',
                message: fileCheck.reason === 'corrupt'
                    ? "Stored report PDF is invalid or corrupted."
                    : "Report PDF file is missing from storage."
            });
        }

        const ttlSeconds = 900;
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

        const patientReports = [];
        for (const pr of (booking.patientReports || [])) {
            const prCheck = await resolveAndValidateStoredPdf(pr.reportFile);
            if (prCheck.valid) {
                patientReports.push({
                    patientId: pr.patientId,
                    patientName: pr.patientName || "Patient",
                    signedUrl: generateSignedReportPath(pr.reportFile, ttlSeconds)
                });
            }
        }

        return res.status(200).json({
            success: true,
            bookingId: booking.bookingId,
            expiresInSeconds: ttlSeconds,
            expiresAt,
            signedUrl: generateSignedReportPath(targetPath, ttlSeconds),
            patientReports
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Authenticated direct PDF stream for Lab Vendor
// @route   GET /provider/labs/reports/download/:bookingId
// @access  Private (Provider - Lab)
const downloadLabVendorReport = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { patientId } = req.query;

        const booking = await findAuthorizedBooking(bookingId, 'labId', req.user.id);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found or unauthorized." });
        }

        const targetPath = resolvePatientReportFile(booking, patientId);
        if (!targetPath) {
            return res.status(404).json({ success: false, message: "Report PDF not available for this patient." });
        }

        return await streamReportFile(res, targetPath);
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};


module.exports = {
    getUserReportSignedUrl,
    downloadUserLabReport,
    getLabVendorReportSignedUrl,
    downloadLabVendorReport
};