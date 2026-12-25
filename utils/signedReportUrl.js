// utils/signedReportUrl.js
const crypto = require('crypto');

const getSigningSecret = () => {
    return process.env.REPORT_SIGNING_SECRET || process.env.JWT_SECRET || 'hk_report_secret_fallback';
};

// Generate an expiring signed URL path for confidential medical reports
const generateSignedReportPath = (storedPath, ttlSeconds = 900) => {
    if (!storedPath) return null;
    const cleanPath = '/' + String(storedPath).replace(/^\/+/, '').replace(/^public\//, '');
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

    const cleanSub = '/' + String(subPath).replace(/^\/+/, '');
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

module.exports = { generateSignedReportPath, verifySignedReportQuery };