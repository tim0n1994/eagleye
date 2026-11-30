const { execFile } = require('node:child_process');

const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_ENCODED_BYTES = Math.ceil(MAX_PDF_BYTES / 3) * 4;

function decodePdf(value) {
  if (typeof value !== 'string' || !value.length || value.length > MAX_ENCODED_BYTES || value.length % 4) return null;
  const pdf = Buffer.from(value, 'base64');
  if (pdf.length > MAX_PDF_BYTES || pdf.toString('base64') !== value) return null;
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(pdf.subarray(0, 12).toString('latin1'))) return null;
  if (!/[\r\n]%%EOF[ \t\r\n]*$/.test(pdf.subarray(-2048).toString('latin1'))) return null;
  return pdf;
}

async function validatePdf(pdf) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.EAGLEYE_PRIVATE_RADAR_PDFINFO || 'pdfinfo', ['-'], {
      env: { PATH: process.env.PATH, LC_ALL: 'C' }, timeout: 5000, maxBuffer: 64 * 1024,
    }, (error, stdout, stderr) => {
      if (['ENOENT', 'EACCES'].includes(error?.code)) {
        reject(new Error('PDF validator unavailable'));
        return;
      }
      resolve(!error && !stderr.trim() && /^Pages:\s+[1-9][0-9]*\s*$/m.test(stdout) &&
        /^Encrypted:\s+no\s*$/m.test(stdout) && /^JavaScript:\s+no\s*$/m.test(stdout) && /^Form:\s+none\s*$/m.test(stdout));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(pdf);
  });
}

module.exports = { MAX_ENCODED_BYTES, decodePdf, validatePdf };
