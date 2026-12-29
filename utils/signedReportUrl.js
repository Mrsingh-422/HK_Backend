// utils/signedReportUrl.js
const crypto = require('crypto');

const getSigningSecret = () => {
    return process.env.REPORT_SIGNING_SECRET || process.env.JWT_SECRET || 'hk_report_secret_fallback';
};

// Normalize any stored path (Full URL, Windows/POSIX, /public/uploads, /uploads) -> "/uploads/..."
const normalizeReportStoredPath = (storedPath) => {
    if (!storedPath) return null;
    let normalized = String(storedPath).trim();

    // If stored as a full URL (e.g., https://.../uploads/user_reports/...), extract pathname
    if (normalized.startsWith('http://') || normalized.startsWith('https://')) {
        try {
            const urlObj = new URL(normalized);
            normalized = urlObj.pathname;
        } catch (e) {
            // Fallback: split by /uploads/
            const idx = normalized.indexOf('/uploads/');
            if (idx !== -1) {
                normalized = normalized.slice(idx);
            }
        }
    }

    normalized = normalized.replace(/\\/g, '/');
    normalized = normalized.replace(/^\/+/, '');
    if (normalized.startsWith('public/')) {
        normalized = normalized.slice('public/'.length);
    }
    if (!normalized.startsWith('uploads/')) {
        normalized = `uploads/${normalized}`;
    }
    return `/${normalized}`;
};

// Generate an expiring signed URL path for confidential medical reports
const generateSignedReportPath = (storedPath, ttlSeconds = 900) => {
    const cleanPath = normalizeReportStoredPath(storedPath);
    if (!cleanPath) return null;

    const subPath = cleanPath.replace(/^\/uploads/, '');
    const exp = Date.now() + (ttlSeconds * 1000);
    const payload = `${subPath}:${exp}`;
    const sig = crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('hex');
    return `${cleanPath}?exp=${exp}&sig=${sig}`;
};

// Verify HMAC signature and expiry timestamp in constant time
const verifySignedReportQuery = (subPath, exp, sig) => {
    if (!subPath || !exp || !sig) return false;
    const expNum = Number(exp);
    if (isNaN(expNum) || Date.now() > expNum) return false;

    const cleanSub = '/' + String(subPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const expectedSig = crypto
        .createHmac('sha256', getSigningSecret())
        .update(`${cleanSub}:${expNum}`)
        .digest('hex');

    try {
        return crypto.timingSafeEqual(Buffer.from(String(sig)), Buffer.from(expectedSig));
    } catch (e) {
        return false;
    }
};

module.exports = {
    normalizeReportStoredPath,
    generateSignedReportPath,
    verifySignedReportQuery
};