import { useCallback, useEffect, useMemo, useState } from "react";
import { Chart, DateToolbar } from "./HistoryChart";
import {
  modeSpans,
  toPlotData,
  todayISO,
  type HistoryResponse,
  type ModeEnergy,
  type TotalsResponse,
  type DefrostEnergy,
} from "./historyData";
import PageHeader from "./PageHeader";
import HeatBalance from "./HeatBalance";

// GET /api/history returns one local day of the home's recorded values: fixed-cadence slots
// with nulls where no reading was recorded, plus the day's integrated energy.
//
// History records quantities, not sensors, so these columns stay continuous across a sensor
// being replaced or re-paired.
//
// Field order matches rec_home_t in firmware/main/storage/history_format.h. The firmware
// also sends the names in "fields", but the chart needs to know which is which, so the
// order is relied on here and asserted against that list below. The reserved columns are
// placeholders for quantities not yet recorded; they always read null.
const FIELDS = [
  "heatPowerW",
  "elecPowerW",
  "flowTempC100",
  "returnTempC100",
  "flowLph",
  "outdoorTempC100",
  "averageInternalTempC100",
  "copX100",
  "dhwRunning",
  "elecVoltageDv",
  "elecCurrentCa",
  "heatingRunning",
  "outdoorHumidityC100",
  "reserved2",
  "defrosting",
  "reserved3",
  "reserved4",
  "reserved5",
  "reserved6",
  "reserved7",
];

// Column index within a point row. Element 0 is the timestamp, so a field's index is its
// record position plus one.
const COL = {
  heatPower: 1,
  elecPower: 2,
  flowTemp: 3,
  returnTemp: 4,
  outdoorTemp: 6,
  averageInternalTemp: 7,
  cop: 8,
  outdoorHumidity: 13,
} as const;

const POWER_SERIES = [
  { label: "Heat out", stroke: "#d9534f" },
  { label: "Electricity in", stroke: "#0275d8" },
];

const TEMP_SERIES = [
  { label: "Flow", stroke: "#d9534f" },
  { label: "Return", stroke: "#5bc0de" },
  { label: "Outdoor", stroke: "#5cb85c" },
  { label: "Average Indoor", stroke: "#f0ad4e" },
];

const COP_SERIES = [{ label: "COP", stroke: "#9354d9" }];

// The temperatures with outdoor humidity on a right-hand axis, for days that recorded it. A
// separate constant rather than built on the fly, since Chart compares its series by identity.
const TEMP_HUMIDITY_SERIES = [
  ...TEMP_SERIES,
  { label: "Outdoor humidity", stroke: "#20c997", axis: "right" as const },
];

// How much heat defrosting took back out of the heating water, which is negative on the heat
// meter, shown as a positive "pulled out" figure. Below it, what the defrosts cost besides: the
// electricity, the time, and how many there were. `share` is that heat as a percentage of the
// heat delivered over the same days. A dash for days that never recorded the defrost flag.
function DefrostCard({ title, defrost, share, days }: {
  title: string;
  defrost: DefrostEnergy | null | undefined;
  share: number | null;
  days?: number;
}) {
  const out = defrost ? Math.max(-defrost.heatWh, 0) / 1000 : null;
  const minutes = defrost?.minutes ?? 0;
  const time = minutes >= 120 ? `${(minutes / 60).toFixed(1)} h` : `${Math.round(minutes)} min`;
  const parts = defrost
    ? [
        `${(defrost.electricalWh / 1000).toFixed(1)} kWh electricity`,
        time,
        ...(defrost.count !== undefined ? [`${defrost.count} ${defrost.count === 1 ? "defrost" : "defrosts"}`] : []),
        ...(share !== null ? [`${share.toFixed(1)}% of the heat`] : []),
        ...(days !== undefined ? [`${days} ${days === 1 ? "day" : "days"}`] : []),
      ]
    : [];

  return (
    <div className="card">
      <div className="card-header">{title}</div>
      <div className="card-body">
        <p className="card-title">
          <h3>{out !== null ? `${out.toFixed(1)} kWh` : "-"}</h3>
        </p>
        {defrost && <p className="card-text text-muted small mb-0">pulled out · {parts.join(" · ")}</p>}
      </div>
    </div>
  );
}

// The defrost heat as a share of the heat delivered, or null with nothing to compare against.
function defrostShare(defrost: DefrostEnergy | null | undefined, heatWh: number | undefined) {
  return defrost && heatWh && heatWh > 0 ? (Math.max(-defrost.heatWh, 0) / heatWh) * 100 : null;
}

// A COP is energy out over energy in for the slots it covers. A dash means there was no
// electricity to divide by -- a day with no hot water run, or one recorded before the heat pump's
// mode was.
function CopCard({ title, cop }: { title: string; cop: number | null | undefined }) {
  return (
    <div className="card">
      <div className="card-header">{title}</div>
      <div className="card-body">
        <p className="card-title">
          <h3>{cop != null ? cop.toFixed(2) : "-"}</h3>
        </p>
      </div>
    </div>
  );
}

// `note` is shown small and muted after the figure, in brackets, e.g. the defrost share.
function EnergyCard({ title, kwh, note }: { title: string; kwh: number | null; note?: string | null }) {
  return (
    <div className="card">
      <div className="card-header">{title}</div>
      <div className="card-body">
        <p className="card-title">
          <h3>
            {kwh != null ? `${kwh.toFixed(1)} kWh` : "-"}
            {kwh != null && note && <small className="text-muted fs-6 ms-2">({note})</small>}
          </h3>
        </p>
      </div>
    </div>
  );
}

// The heat a mode delivered, or null where its COP card shows a dash: no electricity was recorded
// in that mode, so there was no run to speak of or the day predates the mode being logged.
function modeHeatKwh(mode: ModeEnergy | undefined): number | null {
  return mode && mode.electricalWh > 0 ? mode.heatWh / 1000 : null;
}

function History() {
  const [date, setDate] = useState<string>(todayISO());
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [totals, setTotals] = useState<TotalsResponse | null>(null);

  const load = useCallback(async (forDate: string) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/history?date=${forDate}&points=800`);
      if (!response.ok) {
        setError(`Request failed: ${response.status}`);
        setData(null);
        return;
      }
      const body: HistoryResponse = await response.json();

      if (body.fields && body.fields.join(",") !== FIELDS.join(",")) {
        // The record layout changed under us; charting by position would silently plot the
        // wrong quantities, so say so rather than draw something plausible and wrong.
        setError(`Unexpected field order from the device: ${body.fields.join(", ")}`);
        setData(null);
        return;
      }
      setData(body);
    } catch (e) {
      setError(String(e));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(date);
  }, [date, load]);

  // Every recorded day summed, so independent of the date being viewed and fetched once. A
  // failure costs only those cards.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/history/totals")
      .then((r) => (r.ok ? r.json() : null))
      .then((body: TotalsResponse | null) => {
        if (!cancelled) {
          setTotals(body);
        }
      })
      .catch(() => {
        /* the all-days cards are simply absent */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const points = data?.points ?? [];
  const hasPoints = points.length > 0;

  // Watts stay as watts; the 0.01 fields become degrees and whole COP units.
  const powerData = hasPoints
    ? toPlotData(points, [COL.heatPower, COL.elecPower], [1, 1])
    : null;
  // Only on a day that recorded some: every day before the sensor was added reads null throughout,
  // and an empty humidity line and axis there would just be noise.
  const hasHumidity = hasPoints && points.some((p) => p[COL.outdoorHumidity] !== null && p[COL.outdoorHumidity] !== undefined);

  const tempData = hasPoints
    ? toPlotData(
        points,
        [COL.flowTemp, COL.returnTemp, COL.outdoorTemp, COL.averageInternalTemp, ...(hasHumidity ? [COL.outdoorHumidity] : [])],
        [0.01, 0.01, 0.01, 0.01, 0.01]
      )
    : null;
  const copData = hasPoints ? toPlotData(points, [COL.cop], [0.01]) : null;


  // Memoised because Chart rebuilds the plot whenever this array changes identity.
  const modes = useMemo(() => modeSpans(data), [data]);
  const defrosts = useMemo(() => modes.filter((span) => span.mode === "defrost"), [modes]);

  const elecKwh = (data?.energyWh?.electrical ?? 0) / 1000;

  // The part of that used while defrosting. No brackets on a day without the defrost flag, since
  // unknown is not zero.
  const defrostNote = data?.defrost ? `${(data.defrost.electricalWh / 1000).toFixed(1)} kWh defrost` : null;

  return (
    <>
      <PageHeader title="History" />

      <DateToolbar date={date} setDate={setDate} />

      {loading && <p>Loading&hellip;</p>}

      {error && <div className="alert alert-danger">{error}</div>}

      {!loading && !error && data?.storage === "unavailable" && (
        <div className="alert alert-warning">
          No SD card is fitted, so nothing is being recorded. Fit a FAT32-formatted card and
          restart the device.
        </div>
      )}

      {!loading && !error && data?.storage === "needsConversion" && (
        <div className="alert alert-warning">
          {date} was recorded in the old history format, so it can't be shown until the SD card
          has been converted. Nothing has been lost: the day is still on the card as it was.
        </div>
      )}

      {!loading && !error && data?.storage === "ok" && !hasPoints && (
        <div className="alert alert-info">No readings recorded on {date}.</div>
      )}

      {totals?.storage === "ok" && !!totals.days && (
        <>
          <div className="card-group" style={{ marginBottom: "5px" }}>
            <CopCard title="Heating COP, all days" cop={totals.heating?.cop} />
            <CopCard title="Hot water COP, all days" cop={totals.hotWater?.cop} />
            <CopCard title="SCOP" cop={totals.overall?.cop} />
            {totals.defrost && (
              <DefrostCard
                title="Defrost, all days"
                defrost={totals.defrost}
                share={defrostShare(totals.defrost, totals.overall?.heatWh)}
                days={totals.defrost.days}
              />
            )}
          </div>
          <p className="text-muted small" style={{ marginBottom: "20px" }}>
            {totals.days} {totals.days === 1 ? "day" : "days"} recorded since {totals.from}.
          </p>
        </>
      )}

      {!loading && !error && hasPoints && (
        <>
          {/* Heat delivered in each mode, and all the electricity the day used. Heat metered while
              neither mode was on is in neither card. */}
          <div className="card-group" style={{ marginBottom: "20px" }}>
            <EnergyCard title="Heating" kwh={modeHeatKwh(data?.modes?.heating)} />
            <EnergyCard title="Hot water" kwh={modeHeatKwh(data?.modes?.hotWater)} />
            <EnergyCard title="Electricity in" kwh={elecKwh} note={defrostNote} />
            {data?.defrost && (
              <DefrostCard title="Defrost" defrost={data.defrost} share={defrostShare(data.defrost, data.energyWh?.heat)} />
            )}
          </div>

          {/* The day's energy out over energy in: for the slots recorded as heating, for those
              recorded as hot water, and for every slot. Standby and anything else in neither mode
              counts toward the overall figure only. */}
          <div className="card-group" style={{ marginBottom: "20px" }}>
            <CopCard title="Heating COP" cop={data?.modes?.heating?.cop} />
            <CopCard title="Hot water COP" cop={data?.modes?.hotWater?.cop} />
            <CopCard title="Overall COP" cop={data?.cop} />
          </div>

          <Chart title="Power" data={powerData} series={POWER_SERIES} unit="W" modes={modes} />
          <Chart
            title={hasHumidity ? "Temperatures and humidity" : "Temperatures"}
            data={tempData}
            series={hasHumidity ? TEMP_HUMIDITY_SERIES : TEMP_SERIES}
            unit="&deg;C"
            rightUnit={hasHumidity ? "%" : undefined}
            rightDecimals={0}
            modes={modes}
          />
          {/* Instantaneous COP, unlike the card above, which is the day's integrated figure.
              Gaps are the heat source being off rather than missing data. */}
          <Chart title="COP" data={copData} series={COP_SERIES} unit="" decimals={2} modes={modes} />

          {/* Recorded by the device each hour (TASK-45), so it costs one small file, not a read of
              every radiator's and room's day. */}
          <HeatBalance key={date} date={date} defrosts={defrosts} home={data} />
        </>
      )}
    </>
  );
}

export default History;
