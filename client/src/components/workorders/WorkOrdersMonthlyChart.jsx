// Work orders sent out per month, per unit - Supply Chain / Admin only.
//
// A work order counts in the month it was SENT to the unit: when Admin accepted
// and released it (adminAcceptedAt). Orders still waiting for Admin, or rejected,
// never left, so they are not counted.
//
// Stacked bars: one bar per month (its height = total sent), one segment per
// unit. Colours follow the unit, not its rank, so a unit keeps its colour across
// ranges. Up to 8 units get their own colour; the rest fold into "Other". The
// exact counts are in the table under the chart (and in the hover tooltip).
import { useMemo, useState } from 'react';
import {
  ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from 'recharts';
import Card from '../ui/Card';

// Categorical order from the validated reference palette (dataviz skill) - fixed
// order, never cycled. "Other" is the neutral fold, not a ninth hue.
const UNIT_COLORS = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'];
const OTHER_COLOR = '#8a8a84';
const OTHER = 'Other';
const MAX_UNITS = UNIT_COLORS.length;

const unitOf = (w) => w.assignedUnit?.name || w.assignedUnit?.code || w.assignedUnitName || 'Unassigned';
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const monthLabel = (key) => new Date(`${key}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });

// Financial year (Apr-Mar) a date falls in, as "26-27".
const fyOf = (d) => {
  const y = d.getFullYear() % 100;
  return d.getMonth() >= 3 ? `${String(y).padStart(2, '0')}-${String((y + 1) % 100).padStart(2, '0')}`
    : `${String((y + 99) % 100).padStart(2, '0')}-${String(y).padStart(2, '0')}`;
};
const fyMonths = (fy) => {
  const start = 2000 + Number(fy.slice(0, 2));
  return Array.from({ length: 12 }, (_, i) => monthKey(new Date(start, 3 + i, 1)));
};
const lastTwelve = () => {
  const now = new Date();
  return Array.from({ length: 12 }, (_, i) => monthKey(new Date(now.getFullYear(), now.getMonth() - 11 + i, 1)));
};

// A stacked segment gets the rounded 4px top only when it is the highest
// non-empty segment of its month, so every bar ends rounded.
function SegmentShape({ x, y, width, height, fill, payload, dataKey, order }) {
  if (!height || height <= 0) return null;
  const above = order.slice(order.indexOf(dataKey) + 1);
  const isTop = above.every((k) => !payload[k]);
  const r = isTop ? Math.min(4, width / 2, height) : 0;
  const d = `M${x},${y + height} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + width - r},${y} Q${x + width},${y} ${x + width},${y + r} L${x + width},${y + height} Z`;
  // 2px surface-coloured edge separates stacked segments.
  return <path d={d} fill={fill} stroke="#ffffff" strokeWidth={2} />;
}

function ChartTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  const rows = payload.filter((p) => p.value > 0);
  const total = rows.reduce((s, p) => s + p.value, 0);
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm shadow-md">
      <div className="font-semibold text-gray-900 mb-1">{label} - {total} sent</div>
      {rows.length === 0 && <div className="text-gray-500">None</div>}
      {rows.slice().reverse().map((p) => (
        <div key={p.dataKey} className="flex items-center gap-2 text-gray-700">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: p.color }} aria-hidden="true" />
          <span className="flex-1">{p.dataKey}</span>
          <span className="font-semibold tabular-nums text-gray-900">{p.value}</span>
        </div>
      ))}
    </div>
  );
}

export default function WorkOrdersMonthlyChart({ workOrders = [] }) {
  const sent = useMemo(() => workOrders
    .filter((w) => w.adminAcceptedAt && w.status !== 'REJECTED')
    .map((w) => ({ unit: unitOf(w), at: new Date(w.adminAcceptedAt) })), [workOrders]);

  const fys = useMemo(() => [...new Set(sent.map((s) => fyOf(s.at)))].sort().reverse(), [sent]);
  const [range, setRange] = useState('LAST12');
  const months = range === 'LAST12' ? lastTwelve() : fyMonths(range);

  // Units ranked by total over ALL time, so a unit's colour doesn't change when
  // the range changes. Top 8 get colours, the rest are "Other".
  const units = useMemo(() => {
    const totals = new Map();
    sent.forEach((s) => totals.set(s.unit, (totals.get(s.unit) || 0) + 1));
    const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([u]) => u);
    const own = ranked.slice(0, MAX_UNITS).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return { own, folded: new Set(ranked.slice(MAX_UNITS)) };
  }, [sent]);
  const series = [...units.own, ...(units.folded.size ? [OTHER] : [])];
  const colorOf = (u) => (u === OTHER ? OTHER_COLOR : UNIT_COLORS[units.own.indexOf(u)]);

  const data = useMemo(() => months.map((key) => {
    const row = { key, month: monthLabel(key), total: 0 };
    series.forEach((u) => { row[u] = 0; });
    sent.forEach((s) => {
      if (monthKey(s.at) !== key) return;
      const u = units.folded.has(s.unit) ? OTHER : s.unit;
      row[u] = (row[u] || 0) + 1;
      row.total += 1;
    });
    return row;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [months.join(','), sent, units]);

  const grandTotal = data.reduce((s, r) => s + r.total, 0);
  const seriesInRange = series.filter((u) => data.some((r) => r[u] > 0));

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Work orders sent out per month, by unit</h2>
          <p className="text-sm text-gray-500">
            Counted in the month Admin released each order to its unit. {grandTotal} sent in this range.
          </p>
        </div>
        <label className="text-sm text-gray-700">
          <span className="sr-only">Range</span>
          <select
            value={range}
            onChange={(e) => setRange(e.target.value)}
            className="px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-navy-500"
          >
            <option value="LAST12">Last 12 months</option>
            {fys.map((fy) => <option key={fy} value={fy}>FY {fy} (Apr-Mar)</option>)}
          </select>
        </label>
      </div>

      {grandTotal === 0 ? (
        <p className="py-10 text-center text-sm text-gray-500">No work orders were sent out in this range.</p>
      ) : (
        <>
          <div className="h-[320px]" role="img" aria-label={`Bar chart of work orders sent out per month by unit, ${grandTotal} in total. Exact counts are in the table below.`}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 8, right: 8, left: -12, bottom: 0 }} barCategoryGap="28%">
                <CartesianGrid vertical={false} stroke="#ebebe8" />
                <XAxis dataKey="month" tickLine={false} axisLine={{ stroke: '#d6d6d1' }} tick={{ fill: '#52514e', fontSize: 12 }} />
                <YAxis allowDecimals={false} tickLine={false} axisLine={false} tick={{ fill: '#52514e', fontSize: 12 }} width={40} />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: 'rgba(15, 43, 70, 0.06)' }} />
                <Legend
                  wrapperStyle={{ fontSize: 12, paddingTop: 8 }}
                  iconType="square"
                  formatter={(value) => <span style={{ color: '#3d3d3a' }}>{value}</span>}
                />
                {seriesInRange.map((u) => (
                  <Bar
                    key={u}
                    dataKey={u}
                    stackId="units"
                    fill={colorOf(u)}
                    shape={(props) => <SegmentShape {...props} dataKey={u} order={seriesInRange} />}
                    maxBarSize={44}
                    isAnimationActive={false}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Exact counts - the chart's table view. */}
          <div className="mt-4 overflow-x-auto rounded-lg border border-gray-200">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Unit</th>
                  {data.map((r) => <th key={r.key} className="px-2 py-2 text-right font-medium whitespace-nowrap">{r.month}</th>)}
                  <th className="px-3 py-2 text-right font-semibold text-gray-800">Total</th>
                </tr>
              </thead>
              <tbody>
                {seriesInRange.map((u) => {
                  const total = data.reduce((s, r) => s + (r[u] || 0), 0);
                  return (
                    <tr key={u} className="border-t border-gray-100">
                      <td className="px-3 py-1.5 whitespace-nowrap text-gray-800">
                        <span className="mr-2 inline-block h-2.5 w-2.5 rounded-sm align-middle" style={{ background: colorOf(u) }} aria-hidden="true" />
                        {u}
                      </td>
                      {data.map((r) => (
                        <td key={r.key} className={`px-2 py-1.5 text-right tabular-nums ${r[u] ? 'text-gray-900' : 'text-gray-300'}`}>{r[u] || 0}</td>
                      ))}
                      <td className="px-3 py-1.5 text-right font-semibold tabular-nums text-gray-900">{total}</td>
                    </tr>
                  );
                })}
                <tr className="border-t border-gray-200 bg-gray-50 font-semibold text-gray-900">
                  <td className="px-3 py-1.5">All units</td>
                  {data.map((r) => <td key={r.key} className="px-2 py-1.5 text-right tabular-nums">{r.total}</td>)}
                  <td className="px-3 py-1.5 text-right tabular-nums">{grandTotal}</td>
                </tr>
              </tbody>
            </table>
          </div>
          {units.folded.size > 0 && (
            <p className="mt-2 text-xs text-gray-500">Other = {[...units.folded].join(', ')}.</p>
          )}
        </>
      )}
    </Card>
  );
}
