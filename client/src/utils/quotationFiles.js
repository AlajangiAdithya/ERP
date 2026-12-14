// What a supplier quotation attachment may be: PDF, a photo / scan, or a Word
// file. Mirrors quotationFileFilter in server/src/middleware/upload.js.
export const QUOTATION_FILE_ACCEPT = '.pdf,.png,.jpg,.jpeg,.doc,.docx,application/pdf,image/png,image/jpeg,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export const isQuotationFile = (file) => !!file && /\.(pdf|png|jpe?g|docx?)$/i.test(file.name || '');

export const QUOTATION_FILE_HINT = 'PDF, image (PNG / JPG) or Word (DOC / DOCX)';
