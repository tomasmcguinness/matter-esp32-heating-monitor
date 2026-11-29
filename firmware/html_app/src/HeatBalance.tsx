import { useEffect, useMemo, useState } from "react";
import type uPlot from "uplot";
import { Chart, ChartCard } from "./HistoryChart";
import type { HistoryResponse, ModeSpan } from "./historyData";
import { homeBuckets, predictedWatts, useRoomTemps } from "./predictedLoss";

// The heat balance (TASK-45): for each 10 minutes of local clock time, the heat meter's average
// output while space heating against the live model's -- radiators by their dT50 rating plus UFH by
// calibrated loop flow -- and the gap between them. "Hourly" adds the buckets up by clock hour.
//
// GET /api/history/balance records what the model said at the time, with the calibration points
// and radiator ratings then in force; it is never recalculated. Only space heating counts (not hot
// water, not defrosting), and only while all three figures were known: `countedSeconds`.
//
type BalanceBucket = {
  start: number;
  countedSeconds: number;
  unknownSeconds: number;
  heatMeterWh: number;
  radiatorsWh: number;
  ufhWh: number;
  // Added here, not by the device: the predicted heat loss over the counted seconds, and how many
  // of those seconds it is known for (see predictedLoss.ts).
  predictedWh?: number;
  predictedSeconds?: number;
};

type BalanceResponse = {
  storage: "ok" | "unavailable";
  date?: string;
  bucketSeconds?: number;
  buckets?: BalanceBucket[];
  current?: BalanceBucket | null;
};

type View = "buckets" | "hourly";

// The model as one line (radiators + UFH) or as its two parts. The gap chart always uses the sum.
type Split = "total" | "separate";

// A bucket with less space heating than this is too little to compare, and is left as a gap: 3
// minutes of a 10-minute bucket, 10 of an hour.
const minCountedS = (bucketS: number) => Math.max(180, bucketS / 6);

// Module-level, because Chart compares its series prop by identity.
// The predicted heat loss is dashed: it is what the survey says the house needs, not a measurement.
const PREDICTED = { label: "Predicted heat loss", stroke: "#6c757d", dash: [6, 4] };

const BALANCE_SERIES = [
  { label: "Heat meter", stroke: "#d9534f" },
  { label: "Radiators + UFH", stroke: "#0275d8" },
  PREDICTED,
];

// Days before the balance was recorded: the heat meter, from the home history, against predicted.
const METER_SERIES = [
  { label: "Heat meter", stroke: "#d9534f" },
  PREDICTED,
];

// The model split into its two parts, both in the model's blue family, so the pair still reads as
// "the model" against the meter.
const SPLIT_SERIES = [
  { label: "Heat meter", stroke: "#d9534f" },
  { label: "Radiators", stroke: "#0275d8" },
  { label: "UFH", stroke: "#5bc0de" },
  PREDICTED,
];

const GAP_SERIES = [
  { label: "Gap", stroke: "#9354d9" },
  { label: "Gap %", stroke: "#f0ad4e", axis: "right" as const },
];

// The start of the local clock hour containing a Unix time.
function localHourStart(ts: number): number {
  const d = new Date(ts * 1000);
  d.setMinutes(0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

// Buckets added up by local clock hour.
function byHour(buckets: BalanceBucket[]): BalanceBucket[] {
  const hours = new Map<number, BalanceBucket>();

  for (const b of buckets) {
    const start = localHourStart(b.start);
    const h = hours.get(start) ?? { start, countedSeconds: 0, unknownSeconds: 0, heatMeterWh: 0, radiatorsWh: 0, ufhWh: 0 };
    h.countedSeconds += b.countedSeconds;
    h.unknownSeconds += b.unknownSeconds;
    h.heatMeterWh += b.heatMeterWh;
    h.radiatorsWh += b.radiatorsWh;
    h.ufhWh += b.ufhWh;
    h.predictedWh = (h.predictedWh ?? 0) + (b.predictedWh ?? 0);
    h.predictedSeconds = (h.predictedSeconds ?? 0) + (b.predictedSeconds ?? 0);
    hours.set(start, h);
  }

  return [...hours.values()].sort((a, b) => a.start - b.start);
}

// `defrosts` are the day's defrost spans, drawn under both charts. Defrosts are left out of the
// balance, so they explain a bucket that is blank or thin. They come from the History page's own
// fetch, memoised there, since Chart rebuilds whenever the array changes identity.
//
// `home` is the History page's own fetch of the day. It gives the outdoor temperature and heating
// flags for the predicted heat loss, and on a day from before the balance was recorded, the heat
// meter line too.
function HeatBalance({ date, defrosts, home }: { date: string; defrosts?: ModeSpan[]; home: HistoryResponse | null }) {
  const [body, setBody] = useState<BalanceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>("buckets");
  const [split, setSplit] = useState<Split>("total");

  // History renders this keyed by date, so a new day is a fresh component with fresh state.
  useEffect(() => {
    let cancelled = false;

    fetch(`/api/history/balance?date=${date}`)
      .then(async (r) => {
        if (!r.ok) {
          throw new Error(`Request failed: ${r.status}`);
        }
        return (await r.json()) as BalanceResponse;
      })
      .then((b) => !cancelled && setBody(b))
      .catch((e) => !cancelled && setError(String(e)));

    return () => {
      cancelled = true;
    };
  }, [date]);

  const fileBucketS = body?.bucketSeconds ?? 600;
  const rooms = useRoomTemps(date, fileBucketS);

  const { balanceData, splitData, meterData, gapData, dayGapPct, dayPredictedPct, countedHours, bucketCount, hasModel } = useMemo(() => {
    // The day's buckets, plus the one in progress today.
    const recorded: BalanceBucket[] =
      body && body.storage === "ok" ? [...(body.buckets ?? []), ...(body.current ? [body.current] : [])] : [];
    const hasModel = recorded.length > 0;
    const homeByBucket = homeBuckets(home, fileBucketS);

    // Before the balance was recorded there is no model, but the home history still has the heat
    // meter for every heating slot, so the day is rebuilt from that.
    const base: BalanceBucket[] = hasModel
      ? recorded
      : [...homeByBucket.values()]
        .sort((a, b) => a.start - b.start)
        .map((h) => ({ start: h.start, countedSeconds: h.heatingSeconds, unknownSeconds: 0, heatMeterWh: h.meterWh, radiatorsWh: 0, ufhWh: 0 }));

    const raw = base.map((b) => {
      const w = rooms ? predictedWatts(rooms, homeByBucket.get(b.start)?.outdoorC100 ?? null, b.start) : null;
      return w === null ? b : { ...b, predictedWh: (w * b.countedSeconds) / 3600, predictedSeconds: b.countedSeconds };
    });
    const hourly = view === "hourly" && fileBucketS < 3600;
    const buckets = hourly ? byHour(raw) : raw;
    const bucketS = hourly ? 3600 : fileBucketS;
    const minS = minCountedS(bucketS);

    const xs: number[] = [];
    const meter: (number | null)[] = [];
    const model: (number | null)[] = [];
    const radiators: (number | null)[] = [];
    const ufh: (number | null)[] = [];
    const gapW: (number | null)[] = [];
    const gapPct: (number | null)[] = [];
    const predicted: (number | null)[] = [];
    let meterWhPredicted = 0;
    let predictedWh = 0;
    let meterWh = 0;
    let modelWh = 0;
    let counted = 0;

    for (const b of buckets) {
      // Plotted at the middle of the time it covers.
      xs.push(b.start + bucketS / 2);

      if (b.countedSeconds < minS) {
        meter.push(null);
        model.push(null);
        radiators.push(null);
        ufh.push(null);
        gapW.push(null);
        gapPct.push(null);
        predicted.push(null);
        continue;
      }

      // Over the same counted seconds as the meter, so a bucket only partly known still compares.
      if (b.predictedSeconds && b.predictedWh !== undefined) {
        predicted.push(Math.round((b.predictedWh * 3600) / b.predictedSeconds));
        predictedWh += b.predictedWh;
        meterWhPredicted += b.heatMeterWh;
      } else {
        predicted.push(null);
      }

      // Average watts over the counted seconds.
      const m = (b.heatMeterWh * 3600) / b.countedSeconds;
      const e = ((b.radiatorsWh + b.ufhWh) * 3600) / b.countedSeconds;
      meter.push(Math.round(m));
      model.push(Math.round(e));
      radiators.push(Math.round((b.radiatorsWh * 3600) / b.countedSeconds));
      ufh.push(Math.round((b.ufhWh * 3600) / b.countedSeconds));
      gapW.push(Math.round(m - e));
      gapPct.push(m === 0 ? null : ((m - e) / m) * 100);

      meterWh += b.heatMeterWh;
      modelWh += b.radiatorsWh + b.ufhWh;
      counted += b.countedSeconds;
    }

    return {
      balanceData: xs.length ? ([xs, meter, model, predicted] as unknown as uPlot.AlignedData) : null,
      splitData: xs.length ? ([xs, meter, radiators, ufh, predicted] as unknown as uPlot.AlignedData) : null,
      meterData: xs.length ? ([xs, meter, predicted] as unknown as uPlot.AlignedData) : null,
      gapData: xs.length ? ([xs, gapW, gapPct] as unknown as uPlot.AlignedData) : null,
      dayGapPct: hasModel && meterWh !== 0 ? ((meterWh - modelWh) / meterWh) * 100 : null,
      dayPredictedPct: predictedWh > 0 ? ((meterWhPredicted - predictedWh) / predictedWh) * 100 : null,
      countedHours: counted / 3600,
      bucketCount: raw.length,
      hasModel,
    };
  }, [body, view, fileBucketS, home, rooms]);

  if (error) {
    return <ChartCard title="Heat balance">{error}</ChartCard>;
  }

  if (!body) {
    return <ChartCard title="Heat balance"><span className="text-muted">Loading&hellip;</span></ChartCard>;
  }

  if (body.storage !== "ok" || bucketCount === 0) {
    return (
      <ChartCard title="Heat balance">
        <span className="text-muted">No heat balance or heat meter readings recorded on {date}.</span>
      </ChartCard>
    );
  }

  const bucketLabel = fileBucketS >= 3600 ? "Hourly" : `${fileBucketS / 60} min`;

  return (
    <>
      <div className="d-flex justify-content-end gap-2 mb-2">
        {hasModel && <div className="btn-group btn-group-sm" role="group" aria-label="Heat balance model lines">
          <button type="button" className={`btn btn-outline-secondary${split === "total" ? " active" : ""}`} onClick={() => setSplit("total")}>
            Total
          </button>
          <button type="button" className={`btn btn-outline-secondary${split === "separate" ? " active" : ""}`} onClick={() => setSplit("separate")}>
            Radiators / UFH
          </button>
        </div>}
        <div className="btn-group btn-group-sm" role="group" aria-label="Heat balance resolution">
          <button type="button" className={`btn btn-outline-secondary${view === "buckets" ? " active" : ""}`} onClick={() => setView("buckets")}>
            {bucketLabel}
          </button>
          {fileBucketS < 3600 &&
            <button type="button" className={`btn btn-outline-secondary${view === "hourly" ? " active" : ""}`} onClick={() => setView("hourly")}>
              Hourly
            </button>}
        </div>
      </div>
      {hasModel
        ? <>
          <Chart title="Heat balance (average while space heating)" data={split === "total" ? balanceData : splitData} series={split === "total" ? BALANCE_SERIES : SPLIT_SERIES} unit="W" decimals={0} modes={defrosts} />
          <Chart title="Gap: heat meter − (radiators + UFH)" data={gapData} series={GAP_SERIES} unit="W" decimals={0} rightUnit="%" rightDecimals={1} modes={defrosts} />
        </>
        : <Chart title="Heat meter and predicted heat loss (average while space heating)" data={meterData} series={METER_SERIES} unit="W" decimals={0} modes={defrosts} />}
      <p className="text-muted small" style={{ marginBottom: "20px" }}>
        {countedHours === 0 || (dayGapPct === null && dayPredictedPct === null)
          ? "No period had enough space heating to compare. "
          : <>
            Over {countedHours.toFixed(1)} h of space heating the heat meter was{" "}
            {dayGapPct !== null && <>{Math.abs(dayGapPct).toFixed(1)}% {dayGapPct >= 0 ? "above" : "below"} radiators + UFH{dayPredictedPct !== null ? " and " : ". "}</>}
            {dayPredictedPct !== null && <>{Math.abs(dayPredictedPct).toFixed(1)}% {dayPredictedPct >= 0 ? "above" : "below"} the predicted heat loss. </>}
          </>}
        {rooms === null && "Working out the predicted heat loss\u2026 "}
        {hasModel
          ? <>Radiators + UFH were recorded live, with the calibration points and radiator ratings in force at the time, and are not
            recalculated. </>
          : <>The heat balance is recorded from 24 November 2026 on; before that, only the heat meter and the predicted heat loss can be shown. </>}
        The <strong>predicted heat loss</strong> is each room's survey W/°C times its temperature above outdoors, from the recorded
        temperatures and today's W/°C figures. It is steady-state: the meter runs above it while the house warms up and below it
        while it coasts, and sun, cooking and people make up some of it, so compare the day's figure rather than the hours. Only
        space heating counts: hot water and defrosts are left out, and a period with too little of it is left blank.
      </p>
    </>
  );
}

export default HeatBalance;
