const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FileBackup = require('../models/FileBackup');

const jwt = require('jsonwebtoken');
const LabBooking = require('../models/LabBooking');
const Admin = require('../models/Admin');
const { verifySignedReportQuery } = require('../utils/signedReportUrl');

const LIVE_RENDER_URL = "https://hk-backend-9jm8.onrender.com";
const { isValidPdfBuffer } = require('../utils/pdfValidator');

// =========================================================================
// 1. COMPRESSED BACKUP TO MONGODB (Max ~50KB per image to save 512MB space)
// =========================================================================
const backupUploadedFilesToMongo = async (req) => {
    // Agar future me disable karna ho toh .env me ENABLE_MONGO_BACKUP=false kar sakte hain
    if (process.env.ENABLE_MONGO_BACKUP === 'false') return;

    try {
        const filesToBackup = [];

        if (req.file) filesToBackup.push(req.file);
        else if (req.files) {
            if (Array.isArray(req.files)) filesToBackup.push(...req.files);
            else if (typeof req.files === 'object') {
                Object.values(req.files).forEach(arr => {
                    if (Array.isArray(arr)) filesToBackup.push(...arr);
                });
            }
        }

        for (const file of filesToBackup) {
            if (file.path && fs.existsSync(file.path)) {
                const relativePath = file.path.replace(/^public[\\/]/, '/').replace(/\\/g, '/');
                const cleanRelativePath = relativePath.startsWith('/') ? relativePath : `/${relativePath}`;

                let fileBuffer = fs.readFileSync(file.path);

                // ⚡ Compression: Agar image file hai toh Sharp se compress karein
                if (file.mimetype && file.mimetype.startsWith('image/')) {
                    try {
                        const sharp = require('sharp');
                        fileBuffer = await sharp(fileBuffer)
                            .resize({ width: 1200, withoutEnlargement: true }) // Max 1200px
                            .jpeg({ quality: 65, progressive: true })          // 65% quality (~50KB size)
                            .toBuffer();
                    } catch (e) {
                        // Sharp na hone par raw buffer save hoga
                    }
                }

                await FileBackup.findOneAndUpdate(
                    { filePath: cleanRelativePath },
                    {
                        $set: {
                            filePath: cleanRelativePath,
                            fileName: file.filename,
                            mimeType: file.mimetype || 'image/jpeg',
                            fileData: fileBuffer,
                            size: fileBuffer.length
                        }
                    },
                    { upsert: true, new: true }
                );
            }
        }
    } catch (err) {
        console.error("Mongo Backup Error:", err.message);
    }
};

// @desc    Static & Auto-Sync middleware (Validates PDF integrity on confidential /user_reports requests)
const serveAndSyncFiles = async (req, res, next) => {
    try {
        const subPath = req.path;
        const normalizedSubPath = path.posix.normalize((subPath || '/').replace(/\\/g, '/'));
        const isConfidentialReport = normalizedSubPath.toLowerCase().includes('/user_reports');

        // Privacy Guard for /user_reports
        if (isConfidentialReport) {
            const hasValidSignature = verifySignedReportQuery(
                normalizedSubPath,
                req.query?.exp,
                req.query?.sig
            );

            if (!hasValidSignature) {
                const authHeader = req.headers.authorization;
                if (!authHeader || !authHeader.startsWith('Bearer ')) {
                    return res.status(401).json({
                        success: false,
                        message: "Access Denied: Authentication or valid signed report link is required."
                    });
                }

                const token = authHeader.split(' ')[1];
                let decoded;
                try {
                    const verifyOptions = process.env.NODE_ENV === 'development' ? { ignoreExpiration: true } : {};
                    decoded = jwt.verify(token, process.env.JWT_SECRET, verifyOptions);
                } catch (jwtErr) {
                    return res.status(401).json({
                        success: false,
                        message: "Access Denied: Invalid or expired authorization token."
                    });
                }

                const roleLower = String(decoded.role || '').toLowerCase();
                const isAdminRole = ['admin', 'superadmin', 'subadmin'].includes(roleLower);

                if (isAdminRole) {
                    const adminExists = await Admin.exists({ _id: decoded.id, isActive: true });
                    if (!adminExists) {
                        return res.status(403).json({ success: false, message: "Access Denied: Inactive admin." });
                    }
                } else {
                    const fileName = path.posix.basename(normalizedSubPath);
                    const escapedFile = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const pathRegex = new RegExp(`user_reports[\\\\/]${escapedFile}$`);

                    const booking = await LabBooking.findOne({
                        $or: [
                            { reportFile: pathRegex },
                            { 'patientReports.reportFile': pathRegex }
                        ]
                    }).select('userId labId').lean();

                    if (!booking) {
                        return res.status(404).json({ success: false, message: "Medical report record not found." });
                    }

                    const requesterId = String(decoded.id);
                    const isOwnerOrLab = String(booking.userId) === requesterId || String(booking.labId) === requesterId;

                    if (!isOwnerOrLab) {
                        return res.status(403).json({
                            success: false,
                            message: "Access Denied: You are not authorized to view another patient's medical report."
                        });
                    }
                }
            }
        }

        const localPath = path.join(__dirname, '..', 'public', 'uploads', normalizedSubPath);
        const folderDir = path.dirname(localPath);
        const cleanDbPath = `/uploads${normalizedSubPath}`.replace(/\\/g, '/');

        // 1. Serve from local disk if present & valid
        if (fs.existsSync(localPath) && fs.lstatSync(localPath).isFile()) {
            if (isConfidentialReport && normalizedSubPath.toLowerCase().endsWith('.pdf')) {
                const diskBuf = fs.readFileSync(localPath);
                if (isValidPdfBuffer(diskBuf)) {
                    res.setHeader('Content-Type', 'application/pdf');
                    return res.sendFile(localPath);
                }
                // Corrupt 95-byte file on disk -> try restoring from FileBackup before returning 422
            } else {
                return res.sendFile(localPath);
            }
        }

        // 2. Restore from MongoDB FileBackup
        const backup = await FileBackup.findOne({
            $or: [
                { filePath: cleanDbPath },
                { fileName: path.posix.basename(normalizedSubPath) }
            ]
        }).lean();

        if (backup && backup.fileData) {
            const rawBuf = backup.fileData.buffer ? Buffer.from(backup.fileData.buffer) : Buffer.from(backup.fileData);
            if (isConfidentialReport && normalizedSubPath.toLowerCase().endsWith('.pdf')) {
                if (!isValidPdfBuffer(rawBuf)) {
                    return res.status(422).json({
                        success: false,
                        errorType: 'INVALID_PDF',
                        message: "Stored report PDF is corrupted or invalid."
                    });
                }
            }

            if (!fs.existsSync(folderDir)) fs.mkdirSync(folderDir, { recursive: true });
            fs.writeFileSync(localPath, rawBuf);

            res.setHeader('Content-Type', backup.mimeType || 'application/pdf');
            return res.sendFile(localPath);
        }

        // 3. Fallback sync from live Render server in local dev
        if (process.env.NODE_ENV === 'development' || !process.env.RENDER) {
            try {
                const remoteUrl = `${LIVE_RENDER_URL}/public/uploads${normalizedSubPath}`;
                const response = await axios.get(remoteUrl, { responseType: 'arraybuffer', timeout: 4000 });
                if (response.data) {
                    const remoteBuf = Buffer.from(response.data);
                    if (!isConfidentialReport || isValidPdfBuffer(remoteBuf)) {
                        if (!fs.existsSync(folderDir)) fs.mkdirSync(folderDir, { recursive: true });
                        fs.writeFileSync(localPath, remoteBuf);
                        return res.sendFile(localPath);
                    }
                }
            } catch (netErr) {}
        }

        // BE-LAB-02: If file is still corrupt on disk, return 422 instead of 200 or 404
        if (isConfidentialReport) {
            if (fs.existsSync(localPath) && fs.lstatSync(localPath).isFile()) {
                const checkBuf = fs.readFileSync(localPath);
                if (!isValidPdfBuffer(checkBuf)) {
                    return res.status(422).json({
                        success: false,
                        errorType: 'INVALID_PDF',
                        message: "Stored report PDF is invalid or corrupted."
                    });
                }
            }
            return res.status(404).json({
                success: false,
                message: "Report PDF file not found on storage."
            });
        }

        next();
    } catch (err) {
        next();
    }
};
// =========================================================================

module.exports = { backupUploadedFilesToMongo, serveAndSyncFiles };