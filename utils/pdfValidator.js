// utils/pdfValidator.js
const fs = require('fs');

// Minimum threshold: A genuine PDF with header, trailer & xref is always >= 256 bytes
const MIN_VALID_PDF_BYTES = 256;

/**
 * Validates in-memory Buffer to ensure it is a valid, readable PDF
 * Rejects truncated stubs (e.g. 95-byte dummy test files)
 * @param {Buffer} buffer - Raw file buffer
 * @returns {Boolean}
 */
const isValidPdfBuffer = (buffer) => {
    if (!buffer || !Buffer.isBuffer(buffer)) return false;
    if (buffer.length < MIN_VALID_PDF_BYTES) return false;

    // 1. Must start with standard PDF magic number header '%PDF-'
    const header = buffer.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') return false;

    // 2. Must contain '%%EOF' end-of-file marker in the last 2KB of the file
    const tailSlice = buffer.subarray(Math.max(0, buffer.length - 2048)).toString('ascii');
    if (!tailSlice.includes('%%EOF')) return false;

    // 3. Must contain PDF structural markers (objects/xref)
    const hasStructure = buffer.includes('endobj') || buffer.includes('/Type') || buffer.includes('xref');
    if (!hasStructure) return false;

    return true;
};

/**
 * Reads and validates a physical file from disk path
 * @param {String} filePath - Absolute or relative path to PDF file
 * @returns {{ valid: Boolean, reason: String|null, buffer: Buffer|null }}
 */
const readAndValidatePdfFile = (filePath) => {
    try {
        if (!filePath || !fs.existsSync(filePath) || !fs.lstatSync(filePath).isFile()) {
            return { valid: false, reason: 'missing', buffer: null };
        }
        const buffer = fs.readFileSync(filePath);
        if (!isValidPdfBuffer(buffer)) {
            return { valid: false, reason: 'corrupt', buffer: null };
        }
        return { valid: true, reason: null, buffer };
    } catch (err) {
        return { valid: false, reason: 'unreadable', buffer: null };
    }
};

module.exports = {
    MIN_VALID_PDF_BYTES,
    isValidPdfBuffer,
    readAndValidatePdfFile
};