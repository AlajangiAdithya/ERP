import { useState } from 'react';
import { pdf } from '@react-pdf/renderer';
import { FileDown, FileSpreadsheet } from 'lucide-react';
import api from '../../api/axios';
import Button from '../ui/Button';
import RegisterReportPdf from '../pdf/RegisterReportPdf';
import { saveBlobResponse, blobErrorMessage } from '../../utils/download';

// PDF + Excel download for a printable register. `endpoint` is a server route
// built on utils/registerReports.js: it returns the report as JSON (drawn here
// into the locked PDF) or, with format=xlsx, the print-ready workbook.
export default function RegisterDownload({ endpoint, params = {}, pdfLabel = 'PDF', excelLabel = 'Excel', size = 'sm' }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null));

  const downloadPdf = async () => {
    setBusy('pdf');
    setError('');
    try {
      const { data } = await api.get(endpoint, { params: clean });
      const blob = await pdf(<RegisterReportPdf report={data} />).toBlob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${data.fileBase || 'register'}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err.response?.data?.error || 'Could not make the PDF');
    } finally {
      setBusy('');
    }
  };

  const downloadExcel = async () => {
    setBusy('xlsx');
    setError('');
    try {
      const res = await api.get(endpoint, { params: { ...clean, format: 'xlsx' }, responseType: 'blob' });
      saveBlobResponse(res, 'register.xlsx');
    } catch (err) {
      setError(await blobErrorMessage(err, 'Could not make the Excel file'));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex gap-2">
        <Button variant="secondary" size={size} onClick={downloadPdf} disabled={!!busy}>
          <FileDown size={14} /> {busy === 'pdf' ? 'Preparing…' : pdfLabel}
        </Button>
        <Button variant="secondary" size={size} onClick={downloadExcel} disabled={!!busy}>
          <FileSpreadsheet size={14} /> {busy === 'xlsx' ? 'Preparing…' : excelLabel}
        </Button>
      </div>
      {error && <span className="text-xs text-brand-red">{error}</span>}
    </div>
  );
}
