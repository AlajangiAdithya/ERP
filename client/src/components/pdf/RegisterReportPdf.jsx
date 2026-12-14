import { Document, Page, View, Text, StyleSheet } from '@react-pdf/renderer';

// Locked, print-ready register (Material in Store, MIR register …). Takes the
// report shape the server builds (server/src/utils/registerReports.js):
//   { company, title, dateLine, columns: [{ key, header, type, flex, align }], rows, signatures }
// Every page repeats the company line, title, date and column headings, and is
// numbered "Page X of Y" at the bottom. The signature block follows the last row.
// A cell holding an array prints one entry per line (one line per lot).

const s = StyleSheet.create({
  page: { paddingTop: 20, paddingBottom: 34, paddingHorizontal: 16, fontSize: 7, fontFamily: 'Helvetica', color: '#111' },
  company: { fontSize: 12, fontFamily: 'Helvetica-BoldOblique', textAlign: 'center', textDecoration: 'underline' },
  titleRow: { flexDirection: 'row', alignItems: 'flex-end', marginTop: 5, marginBottom: 6 },
  titleSpacer: { width: 110 },
  title: { flex: 1, fontSize: 10, fontFamily: 'Helvetica-Bold', textAlign: 'center' },
  date: { width: 110, fontSize: 8.5, fontFamily: 'Helvetica-Bold', textAlign: 'right' },
  row: { flexDirection: 'row', borderLeftWidth: 0.7, borderColor: '#000' },
  headRow: { backgroundColor: '#e6eaf0', borderTopWidth: 0.7 },
  cell: { borderRightWidth: 0.7, borderBottomWidth: 0.7, borderColor: '#000', paddingVertical: 3, paddingHorizontal: 2.5, justifyContent: 'center' },
  headText: { fontFamily: 'Helvetica-Bold', fontSize: 6.6, textAlign: 'center' },
  line: { fontSize: 7, lineHeight: 1.25 },
  empty: { padding: 12, textAlign: 'center', borderWidth: 0.7, borderColor: '#000' },
  sigWrap: { flexDirection: 'row', marginTop: 34, justifyContent: 'space-between', paddingHorizontal: 30 },
  sigBox: { width: 200, alignItems: 'center' },
  sigLine: { borderTopWidth: 0.9, borderColor: '#000', width: '100%', marginBottom: 4 },
  sigLabel: { fontSize: 9, fontFamily: 'Helvetica-Bold' },
  sigHint: { fontSize: 7, color: '#555', marginTop: 2 },
  footer: { position: 'absolute', bottom: 14, left: 16, right: 16, flexDirection: 'row', justifyContent: 'space-between', fontSize: 7.5, color: '#333' },
  truncated: { marginTop: 4, fontSize: 7, color: '#a00' },
});

const DASH = '-';

const dayOf = (v) => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()}`;
};

// Usable row width on landscape A4 (841.9pt) minus the page padding, and a
// deliberately generous average glyph width for 7pt Helvetica (capitals and
// digits run wide), so a pre-wrapped line never reaches the cell edge.
const ROW_WIDTH = 841.9 - 32;
const CHAR_PT = 7 * 0.6;
const CELL_PAD = 5;

// Long codes ("RAPS/CNC/PO/07/25-26/129", "25/632/46,11,13,19") have no spaces,
// and the PDF engine only wraps at spaces - so they ran into the next column.
// Wrap them here instead: break after a space or / - , _ . where possible, and
// hard-split anything still longer than the column.
const wrapText = (text, maxChars) => {
  const pieces = String(text).match(/[^\s/\-,_.]*[\s/\-,_.]?/g).filter(Boolean);
  const out = [];
  let cur = '';
  const flush = () => { if (cur.trim()) out.push(cur.trimEnd()); cur = ''; };
  for (let piece of pieces) {
    if ((cur + piece).trimEnd().length <= maxChars) { cur += piece; continue; }
    flush();
    while (piece.trimEnd().length > maxChars) {
      out.push(piece.slice(0, maxChars));
      piece = piece.slice(maxChars);
    }
    cur = piece.trimStart();
  }
  flush();
  return out.join(String.fromCharCode(10)) || DASH;
};

const one = (col, v, maxChars) => {
  if (v === null || v === undefined || v === '' || v === DASH) return DASH;
  if (col.type === 'date') return dayOf(v);
  if (col.type === 'money') return Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (col.type === 'qty') return typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v);
  return wrapText(v, maxChars);
};

const textAlign = (col) => col.align || (col.type === 'text' ? 'left' : col.type === 'money' ? 'right' : 'center');

function Cell({ col, value, maxChars }) {
  const values = Array.isArray(value) ? value : [value];
  return (
    <View style={[s.cell, { flex: col.flex || 1 }]}>
      {values.map((v, i) => (
        <Text key={i} style={[s.line, { textAlign: textAlign(col) }]}>{one(col, v, maxChars)}</Text>
      ))}
    </View>
  );
}

export default function RegisterReportPdf({ report }) {
  const { company, title, dateLine, columns = [], rows = [], signatures = [], truncated } = report || {};
  const totalFlex = columns.reduce((a, c) => a + (c.flex || 1), 0) || 1;
  const maxChars = Object.fromEntries(columns.map((c) => [
    c.key, Math.max(3, Math.floor(((c.flex || 1) / totalFlex * ROW_WIDTH - CELL_PAD) / CHAR_PT)),
  ]));

  return (
    <Document title={title} author="RAPS ERP">
      <Page size="A4" orientation="landscape" style={s.page}>
        <View fixed>
          <Text style={s.company}>{company}</Text>
          <View style={s.titleRow}>
            <View style={s.titleSpacer} />
            <Text style={s.title}>{title}</Text>
            <Text style={s.date}>{dateLine}</Text>
          </View>
          <View style={[s.row, s.headRow]}>
            {columns.map((c) => (
              <View key={c.key} style={[s.cell, { flex: c.flex || 1 }]}>
                <Text style={s.headText}>{c.header}</Text>
              </View>
            ))}
          </View>
        </View>

        {rows.length === 0 ? (
          <Text style={s.empty}>No records for this selection.</Text>
        ) : rows.map((r, i) => (
          <View key={i} style={s.row} wrap={false}>
            {columns.map((c) => <Cell key={c.key} col={c} value={r[c.key]} maxChars={maxChars[c.key]} />)}
          </View>
        ))}
        {truncated && <Text style={s.truncated}>Only the first 5000 records are included - narrow the selection for the rest.</Text>}

        <View style={s.sigWrap} wrap={false}>
          {signatures.map((label) => (
            <View key={label} style={s.sigBox}>
              <View style={s.sigLine} />
              <Text style={s.sigLabel}>{label}</Text>
              <Text style={s.sigHint}>Name / Sign / Date</Text>
            </View>
          ))}
        </View>

        <View style={s.footer} fixed>
          <Text>{dateLine}</Text>
          <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
        </View>
      </Page>
    </Document>
  );
}
