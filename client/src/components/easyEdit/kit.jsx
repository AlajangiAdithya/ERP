// Shared pieces for the "easy edit" screens of the hidden editing login:
// a searchable list that looks like the real page, a popup editor shell, and
// plain labelled inputs. Kept deliberately simple - the people using it are not
// technical, so every field has a clear label and one big Save button.
import { useCallback, useEffect, useState } from 'react';
import api from '../../api/axios';
import Card from '../ui/Card';
import Table from '../ui/Table';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import SearchBar from '../shared/SearchBar';
import Pagination from '../shared/Pagination';

export const EASY_API = '/data-editor/easy';

// ISO timestamp → value for <input type="date">.
export const toDateInput = (v) => (v ? String(v).slice(0, 10) : '');
// Text input → number, or null when left blank.
export const toNum = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
export const numOrZero = (v) => (v === '' || v === null || v === undefined ? 0 : Number(v));

const inputCls = 'w-full px-3 py-2 bg-white border border-navy-200 rounded-lg text-sm text-navy-800 focus:outline-none focus:ring-2 focus:ring-blue-500/25 focus:border-blue-600 disabled:bg-gray-50 disabled:text-gray-400';
const cellCls = 'w-full min-w-[80px] px-2 py-1.5 bg-white border border-navy-200 rounded text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/25 focus:border-blue-600 disabled:bg-gray-50 disabled:text-gray-400';

export function Field({ label, hint, type = 'text', value, onChange, disabled, multiline, className = '', ...rest }) {
  return (
    <label className={`block ${className}`}>
      <span className="block text-[13px] font-semibold text-navy-700 mb-1">{label}</span>
      {multiline ? (
        <textarea rows={2} className={inputCls} value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value)} {...rest} />
      ) : (
        <input
          type={type}
          step={type === 'number' ? 'any' : undefined}
          min={type === 'number' ? 0 : undefined}
          className={inputCls}
          value={value ?? ''}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          {...rest}
        />
      )}
      {hint && <span className="block text-[11px] text-gray-500 mt-1">{hint}</span>}
    </label>
  );
}

// Compact input for use inside a lines table.
export function Cell({ type = 'text', value, onChange, disabled, ...rest }) {
  return (
    <input
      type={type}
      step={type === 'number' ? 'any' : undefined}
      min={type === 'number' ? 0 : undefined}
      className={`${cellCls} ${type === 'number' ? 'text-right' : ''}`}
      value={value ?? ''}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      {...rest}
    />
  );
}

export function LinesTable({ headers, children }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-gray-200">
      <table className="w-full text-sm">
        <thead className="bg-gray-50 text-xs text-gray-500">
          <tr>{headers.map((h) => <th key={h} className="text-left px-2 py-2 font-medium whitespace-nowrap">{h}</th>)}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export const Td = ({ children, className = '' }) => (
  <td className={`px-2 py-1.5 border-t border-gray-100 align-top ${className}`}>{children}</td>
);

export function Section({ title, hint, children }) {
  return (
    <section className="space-y-2">
      <div>
        <h4 className="text-sm font-semibold text-navy-700">{title}</h4>
        {hint && <p className="text-[11px] text-gray-500">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

// Loads one record into a popup, lets the form edit it, and saves it with PUT.
// `children(record)` renders the form; `buildPayload()` returns what to send.
export function EditorShell({ title, path, id, onClose, onSaved, onLoaded, buildPayload, validate, children, note }) {
  const [record, setRecord] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api.get(`${EASY_API}/${path}/${id}`)
      .then(({ data }) => { if (!alive) return; setRecord(data); onLoaded?.(data); })
      .catch((err) => alive && setLoadError(err.response?.data?.error || 'Could not open this record'));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, id]);

  const save = async () => {
    const problem = validate?.();
    if (problem) { setError(problem); return; }
    setSaving(true);
    setError('');
    try {
      await api.put(`${EASY_API}/${path}/${id}`, buildPayload());
      onSaved?.();
    } catch (err) {
      setError(err.response?.data?.error || 'Could not save. Please check the values and try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={title} size="xl">
      {loadError ? (
        <p className="text-sm text-brand-red">{loadError}</p>
      ) : !record ? (
        <div className="flex justify-center py-10">
          <div className="w-8 h-8 border-4 border-navy-700 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : (
        <div className="space-y-5">
          {note && <p className="text-xs text-gray-600 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2">{note}</p>}
          {children(record)}
          {error && <p className="text-sm font-medium text-brand-red">{error}</p>}
          <div className="flex justify-end gap-3 pt-3 border-t border-gray-200 sticky bottom-0 bg-white">
            <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
            <Button type="button" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// The list half of every screen: search box, the same columns the real page
// shows, paging, and "tap a row to edit". `renderEditor(row, close)` draws the popup.
export function EasyList({ path, columns, searchPlaceholder, renderEditor, intro }) {
  const [rows, setRows] = useState([]);
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [saved, setSaved] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    api.get(`${EASY_API}/${path}`, { params: { q: q || undefined, page, limit: 25 } })
      .then(({ data }) => { setRows(data?.rows ?? []); setTotalPages(data?.totalPages ?? 1); setError(''); })
      .catch((err) => { setRows([]); setError(err.response?.data?.error || 'Could not load the list'); })
      .finally(() => setLoading(false));
  }, [path, q, page]);

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  const close = () => setEditing(null);
  const done = () => {
    setEditing(null);
    setSaved('Saved. The change now shows everywhere in the system.');
    load();
  };

  return (
    <Card>
      {intro && <p className="text-xs text-gray-600 mb-3">{intro}</p>}
      {saved && (
        <div className="mb-3 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900 flex items-center justify-between gap-2">
          <span>{saved}</span>
          <button type="button" className="text-xs text-green-700 hover:underline" onClick={() => setSaved('')}>Dismiss</button>
        </div>
      )}
      <div className="mb-4">
        <SearchBar value={q} onChange={(v) => { setQ(v); setPage(1); }} placeholder={searchPlaceholder} />
      </div>
      {error && <p className="text-sm text-brand-red mb-3">{error}</p>}
      {loading ? (
        <div className="flex justify-center py-8">
          <div className="w-8 h-8 border-4 border-navy-700 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : (
        <>
          <Table
            columns={[...columns, {
              key: '_edit', label: '', width: 70,
              render: () => <span className="text-xs font-semibold text-navy-700">Edit ›</span>,
            }]}
            data={rows}
            onRowClick={(row) => { setSaved(''); setEditing(row); }}
            emptyMessage="Nothing found"
          />
          <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
        </>
      )}
      {editing && renderEditor(editing, close, done)}
    </Card>
  );
}
