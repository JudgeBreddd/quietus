// Recharts is the heaviest part of the Overview and nothing above the fold needs it: OverviewView loads this file on demand (X15).
import { Area, AreaChart, Bar, BarChart, Legend, ResponsiveContainer, Tooltip as RechartsTooltip, XAxis, YAxis } from 'recharts';
import type { OverviewMetrics } from '@shared/types';

type Series = OverviewMetrics['dailySeries'];

export function HealthChart({ data }: { data: Series }) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data}>
        <XAxis dataKey="day" stroke="var(--muted-foreground)" fontSize={11} tickLine={false} axisLine={false} />
        <YAxis domain={[0, 100]} stroke="var(--muted-foreground)" fontSize={11} tickLine={false} axisLine={false} width={32} />
        <RechartsTooltip
          contentStyle={{ background: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }}
        />
        <Area type="monotone" dataKey="healthyPct" stroke="var(--primary)" fill="var(--primary)" fillOpacity={0.18} strokeWidth={2} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function InterventionsChart({ data }: { data: Series }) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={data}>
        <XAxis dataKey="day" stroke="var(--muted-foreground)" fontSize={11} tickLine={false} axisLine={false} />
        <YAxis allowDecimals={false} stroke="var(--muted-foreground)" fontSize={11} tickLine={false} axisLine={false} width={28} />
        <RechartsTooltip
          contentStyle={{ background: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }}
        />
        {/* X09: the legend names each series, so colour is not the only cue */}
        <Legend iconType="square" wrapperStyle={{ fontSize: 12 }} />
        <Bar dataKey="autoUpdates" name="Auto updates" fill="var(--ok)" radius={[4, 4, 0, 0]} />
        <Bar dataKey="agentFixes" name="Agent fixes" fill="var(--primary)" radius={[4, 4, 0, 0]} />
        <Bar dataKey="escalations" name="Escalations" fill="var(--danger)" radius={[4, 4, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}
