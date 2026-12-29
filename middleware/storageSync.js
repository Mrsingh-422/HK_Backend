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

// =========================================================================
// 2. FIXED AUTO-SYNC & RESTORE (Localhost + Render Dono Par Kaam Karega)
// =========================================================================
const serveAndSyncFiles = async (req, res, next) => {
    try {
        const subPath = req.path;
        const normalizedSubPath = path.posix.normalize(subPath || '/');

        // =====================================================================
        // PRIVACY GUARD: Restrict confidential patient lab reports
        // =====================================================================
        if (normalizedSubPath.toLowerCase().includes('/user_reports')) {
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

        const localPath = path.join(__dirname, '..', 'public', 'uploads', subPath);
        const folderDir = path.dirname(localPath);
        const cleanDbPath = `/uploads${subPath}`.replace(/\\/g, '/');

        // 1. Serve from local disk if present
        if (fs.existsSync(localPath) && fs.lstatSync(localPath).isFile()) {
            return res.sendFile(localPath);
        }

        // 2. Restore from MongoDB FileBackup if missing on disk
        const backup = await FileBackup.findOne({
            $or: [
                { filePath: cleanDbPath },
                { fileName: path.basename(subPath) }
            ]
        }).lean();

        if (backup && backup.fileData) {
            if (!fs.existsSync(folderDir)) fs.mkdirSync(folderDir, { recursive: true });
            fs.writeFileSync(localPath, backup.fileData.buffer || backup.fileData);

            res.setHeader('Content-Type', backup.mimeType || 'application/pdf');
            return res.sendFile(localPath);
        }

        // 3. Fallback sync from live Render server in local dev
        if (process.env.NODE_ENV === 'development' || !process.env.RENDER) {
            try {
                const remoteUrl = `${LIVE_RENDER_URL}/public/uploads${subPath}`;
                const response = await axios.get(remoteUrl, { responseType: 'arraybuffer', timeout: 4000 });

                if (response.data) {
                    if (!fs.existsSync(folderDir)) fs.mkdirSync(folderDir, { recursive: true });
                    fs.writeFileSync(localPath, Buffer.from(response.data));
                    return res.sendFile(localPath);
                }
            } catch (netErr) {
                // Ignore remote fallback error
            }
        }

        next();
    } catch (err) {
        next();
    }
};
// =========================================================================

module.exports = { backupUploadedFilesToMongo, serveAndSyncFiles };