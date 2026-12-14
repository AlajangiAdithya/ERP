import { Document, Page, View, Text, StyleSheet } from '@react-pdf/renderer';
import { formatDate } from './shared';

// Locked, print-ready register (Material in Store, MIR register …). Takes the
// report shape the server builds (utils/registerReports.js):
//   { company, title, dateLine, columns: [{ key, header, type, flex }], rows, signatures }
// Every page repeats the company line, title, date and column headings, and is
// numbered "Page X of Y" at the bottom. The signature block follows the last row.

const s = StyleSheet.create({
  page: { paddingTop: 22, paddingBottom: 34, paddingHorizontal: 18, fontSize: 7, fontFamily: 'Helvetica', color: '#111' },
  company: { fontSize: 11, fontFamily: 'Helvetica-BoldOblique', textAlign: 'center', textDecoration: 'underline' },
  titleRow: { flexDirection: 'row', alignItems: 'flex-end', marginTop: 4, marginBottom: 5 },
  title: { flex: 1, fontSize: 9, fontFamily: 'Helvetica-Bold', textAlign: 'center' },
  date: { width: 110, fontSize: 8, fontFamily: 'Helvetica-Bold', textAlign: 'right' },
  row: { flexDirection: 'row', borderLeftWidth: 0.6, borderColor: '#000' },
  headRow: { backgroundColor: '#e8ecf1', borderTopWidth: 0.6 },
  cell: { borderRightWidth: 0.6, borderBottomWidth: 0.6, borderColor: '#000', paddingVertical: 2.5, paddingHorizontal: 2 },
  headCell: { fontFamily: 'Helvetica-Bold', fontSize: 6.5, textAlign: 'center' },
  empty: { padding: 10, textAlign: 'center', borderWidth: 0.6, borderColor: '#000' },
  sigWrap: { flexDirection: 'row', marginTop: 28, justifyContent: 'space-between', paddingHorizontal: 10 },
  sigBox: { width: '28%', alignItems: 'center' },
  sigLine: { borderTopWidth: 0.8, borderColor: '#000', width: '100%', marginBottom: 3 },
  sigLabel: { fontSize: 8, fontFamily: 'Helvetica-Bold' },
  sigHint: { fontSize: 6.5, color: '#666', marginTop: 1 },
  footer: { position: 'absolute', bottom: 14, left: 18, right: 18, flexDirection: 'row', justifyContent: 'space-between', fontSize: 7, color: '#444' },
  truncated: { marginTop: 4, fontSize: 7, color: '#a00' },
});

const show = (col, v) => {
  if (v === null || v === undefined || v === '') return '-';
  if (col.type === 'date') return v === '-' ? '-' : formatDate(v);
  if (col.type === 'qty') return typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v);
  return String(v);
};

export default function RegisterReportPdf({ report }) {
  const { company, title, dateLine, columns = [], rows = [], signatures = [], truncated } = report || {};
  const cellStyle = (col) => [s.cell, { flex: col.flex || 1, textAlign: col.type === 'text' ? 'left' : 'center' }];

  return (
    <Document title={title} author="RAPS ERP">
      <Page size="A4" orientation="landscape" style={s.page}>
        <View fixed>
          <Text style={s.company}>{company}</Text>
          <View style={s.titleRow}>
            <Text style={s.title}>{title}</Text>
            <Text style={s.date}>{dateLine}</Text>
          </View>
          <View style={[s.row, s.headRow]}>
            {columns.map((c) => (
              <Text key={c.key} style={[...cellStyle(c), s.headCell]}>{c.header}</Text>
            ))}
          </View>
        </View>

        {rows.length === 0 ? (
          <Text style={s.empty}>No records for this selection.</Text>
        ) : rows.map((r, i) => (
          <View key={i} style={s.row} wrap={false}>
            {columns.map((c) => <Text key={c.key} style={cellStyle(c)}>{show(c, r[c.key])}</Text>)}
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
