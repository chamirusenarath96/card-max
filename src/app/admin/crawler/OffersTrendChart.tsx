"use client";

import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  Legend,
  CartesianGrid,
} from "recharts";
import { BANK_CHART_COLORS, BANK_SHORT_LABELS } from "../bankLabels";

export interface DailyPoint {
  date: string; // "Jun 07"
  [bank: string]: number | string;
}

interface Props {
  data: DailyPoint[];
  banks: string[];
}

const BANK_COLORS: Record<string, string> = BANK_CHART_COLORS;

const BANK_SHORT: Record<string, string> = BANK_SHORT_LABELS;

export function OffersTrendChart({ data, banks }: Props) {
  if (data.length === 0) {
    return (
      <div className="flex h-48 items-center justify-center text-sm text-muted-foreground">
        No scrape data found for the last 30 days.
      </div>
    );
  }

  return (
    <ResponsiveContainer width="100%" height={280}>
      <LineChart data={data} margin={{ top: 4, right: 8, left: -16, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
        <XAxis
          dataKey="date"
          tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }}
          tickLine={false}
          axisLine={false}
        />
        <YAxis
          tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }}
          tickLine={false}
          axisLine={false}
        />
        <Tooltip
          contentStyle={{
            background: "hsl(var(--card))",
            border: "1px solid hsl(var(--border))",
            borderRadius: "8px",
            fontSize: 12,
          }}
          labelStyle={{ color: "hsl(var(--foreground))", fontWeight: 600 }}
          itemStyle={{ color: "hsl(var(--muted-foreground))" }}
        />
        <Legend
          formatter={(value: string) => (
            <span style={{ fontSize: 11, color: "hsl(var(--muted-foreground))" }}>
              {BANK_SHORT[value] ?? value}
            </span>
          )}
        />
        {banks.map((bank) => (
          <Line
            key={bank}
            dataKey={bank}
            stroke={BANK_COLORS[bank] ?? "#94a3b8"}
            strokeWidth={2}
            dot={false}
            name={bank}
            connectNulls
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}
