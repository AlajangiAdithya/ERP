import { useState } from 'react';
import { pdf } from '@react-pdf/renderer';
import { FileDown } from 'lucide-react';
import api from '../../api/axios';
import Button from '../ui/Button';
import RegisterReportPdf from '../pdf/RegisterReportPdf';

// "Download PDF" for a printable register. `endpoint` is a server route built
// on server/src/utils/registerReports.js; its JSON is drawn here into the locked
// PDF (date on top, page numbers, signature block) and saved straight away.
export default function RegisterDownload({ endpoint, params = {}, label = 'Download PDF', size = 'sm' }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const download = async () => {
    setBusy(true);
    setError('');
    try {
      const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null));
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
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-1">
      <Button variant="secondary" size={size} onClick={download} disabled={busy}>
        <FileDown size={14} /> {busy ? 'Preparing…' : label}
      </Button>
      {error && <span className="text-xs text-brand-red">{error}</span>}
    </div>
  );
}
