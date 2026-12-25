// controllers/user/Lab/ReportAccess.js
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const LabBooking = require('../../../models/LabBooking');
const FileBackup = require('../../../models/FileBackup');
const { generateSignedReportPath } = require('../../../utils/signedReportUrl');

// Helper: Resolve booking by MongoDB _id or readable bookingId with ownership filter
const findAuthorizedBooking = async (bookingParam, ownerField, ownerId) => {
    const isObjId = mongoose.isValidObjectId(bookingParam);
    const query = {
        [ownerField]: ownerId,
        ...(isObjId ? { _id: bookingParam } : { bookingId: String(bookingParam).trim() })
    };
    return LabBooking.findOne(query).select('bookingId userId labId status reportFile patientReports patients').lean();
};

// Helper: Match requested patientId ('Self' or familyMember _id) against patientReports
const resolvePatientReportFile = (booking, requestedPatientId = null) => {
    const reports = Array.isArray(booking.patientReports) ? booking.patientReports : [];
    if (requestedPatientId) {
        const target = String(requestedPatientId).trim();
        const exactMatch = reports.find(r => String(r.patientId) === target);
        if (exactMatch?.reportFile) return exactMatch.reportFile;
        return null;
    }
    if (reports.length > 0 && reports[0].reportFile) {
        return reports[0].reportFile;
    }
    return booking.reportFile || null;
};

// Helper: Stream physical file or Mongo FileBackup directly in authenticated download
const streamReportFile = async (res, rawPath) => {
    const cleanRel = String(rawPath).replace(/^\/+/, '').replace(/^public\//, '');
    const filePath = path.join(__dirname, '..', '..', '..', 'public', cleanRel);

    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isFile()) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${path.basename(filePath)}"`);
        return res.sendFile(filePath);
    }

    const cleanDbPath = '/' + cleanRel.replace(/\\/g, '/');
    const backup = await FileBackup.findOne({
        $or: [{ filePath: cleanDbPath }, { fileName: path.basename(cleanRel) }]
    }).lean();

    if (backup && backup.fileData) {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, backup.fileData.buffer || backup.fileData);
        res.setHeader('Content-Type', backup.mimeType || 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${path.basename(filePath)}"`);
        return res.sendFile(filePath);
    }

    return res.status(404).json({ success: false, message: "PDF file not found on storage." });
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

        const ttlSeconds = 900; // 15 minutes
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

        const patientReports = (booking.patientReports || []).map(pr => ({
            patientId: pr.patientId,
            patientName: pr.patientName || "Patient",
            signedUrl: generateSignedReportPath(pr.reportFile, ttlSeconds)
        }));

        const targetPath = resolvePatientReportFile(booking, patientId);
        if (!targetPath) {
            return res.status(404).json({ success: false, message: "No report uploaded for the requested patient yet." });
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

        const ttlSeconds = 900;
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

        const patientReports = (booking.patientReports || []).map(pr => ({
            patientId: pr.patientId,
            patientName: pr.patientName || "Patient",
            signedUrl: generateSignedReportPath(pr.reportFile, ttlSeconds)
        }));

        const targetPath = resolvePatientReportFile(booking, patientId);
        if (!targetPath) {
            return res.status(404).json({ success: false, message: "No report uploaded for the requested patient yet." });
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