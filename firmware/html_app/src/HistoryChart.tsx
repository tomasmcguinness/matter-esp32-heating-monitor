import { useEffect, useRef } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { shiftDate, todayISO, type ModeSpan } from "./historyData";

export type ChartSeries = {
  label: string;
  stroke: string;
  // Series on the right-hand axis, for a quantity that cannot share the left one's scale --
  // watts against degrees, say. Everything else shares the left axis.
  axis?: "right";
  // A dashed line, e.g. a target to read the measured line against: uPlot's dash pattern in px.
  dash?: number[];
};

// Every chart joins this group, so hovering one draws the cursor at the same time on the others
// and they can be read against each other. Only one page is mounted at a time, so a single
// app-wide key is enough. uPlot syncs on the x value rather than the pixel, so charts whose data
// starts at different times still line up.
const CURSOR_SYNC_KEY = "history";

export type ChartProps = {
  title: string;
  data: uPlot.AlignedData | null;
  // Compared by identity in the effect below, so keep this a module-level constant or memoise it.
  series: ChartSeries[];
  unit: string;
  decimals?: number;
  // Supply these only when some series sets axis: "right".
  rightUnit?: string;
  rightDecimals?: number;
  // Draws each line through a moving average of its points, as a curve. For slow quantities like
  // water and air temperature, where a probe's last-digit jitter otherwise hides the trend.
  smooth?: boolean;
  // When the heat pump was heating and when it was making hot water, drawn as a strip along the
  // bottom of the plot. Compared by identity like `data`, so memoise it.
  modes?: ModeSpan[];
};

// The width of each y axis, values and label together. Fixed rather than left to uPlot, so that
// a chart reading "10000" lines up with one reading "2.5" -- see the axes below.
const Y_AXIS_PX = 56;
const Y_LABEL_PX = 20;

// The strip's colours, and its height in CSS pixels. Idle time is left blank; time with no recorded
// mode is grey, so an outage reads differently from the heat pump being off.
const MODE_COLOURS = { heating: "#fd7e14", hotWater: "#6f42c1", noData: "#adb5bd", defrost: "#0dcaf0" } as const;
const MODE_LABELS = { heating: "Heating", hotWater: "Hot water", noData: "No data", defrost: "Defrost" } as const;
const MODE_BAR_PX = 8;
// Clear space above and below the strip, between the plot's bottom edge and the time labels.
const MODE_BAR_MARGIN_PX = 3;
// Defrost has a thinner row of its own, just under the mode strip. It overlaps a heating or hot
// water run rather than replacing it, so sharing the strip would hide whichever was drawn first --
// on its own row a defrost in the middle of a hot water run shows as both.
const DEFROST_BAR_PX = 4;
const DEFROST_GAP_PX = 1;

// Whether the spans include a heating or hot water run, rather than only defrosts. A chart given
// defrosts alone (the heat balance charts) draws just the defrost row, with no empty strip above it.
const hasRunModes = (modes: ModeSpan[] | undefined) => !!modes?.some((span) => span.mode !== "defrost");

// The axis height the strip takes: the mode strip, plus a defrost row under it when the day has one.
function stripHeightPx(modes: ModeSpan[] | undefined) {
  const hasDefrost = !!modes?.some((span) => span.mode === "defrost");

  if (!hasRunModes(modes)) {
    return hasDefrost ? DEFROST_BAR_PX + 2 * MODE_BAR_MARGIN_PX : 0;
  }

  return MODE_BAR_PX + 2 * MODE_BAR_MARGIN_PX + (hasDefrost ? DEFROST_GAP_PX + DEFROST_BAR_PX : 0);
}

// Fills each span just under the plot area, in the x axis's tick zone, so the strip never covers a
// line running along the bottom of the plot. Positions come from the x scale, so the strip stays
// aligned with the lines and the synced cursor whatever the chart's own points are.
function drawModes(u: uPlot, modes: ModeSpan[]) {
  const { ctx, bbox } = u;
  const barHeight = MODE_BAR_PX * devicePixelRatio;
  const top = bbox.top + bbox.height + MODE_BAR_MARGIN_PX * devicePixelRatio;
  const defrostTop = hasRunModes(modes) ? top + barHeight + DEFROST_GAP_PX * devicePixelRatio : top;
  const defrostHeight = DEFROST_BAR_PX * devicePixelRatio;
  const right = bbox.left + bbox.width;

  ctx.save();

  for (const span of modes) {
    const x0 = Math.max(bbox.left, u.valToPos(span.from, "x", true));
    const x1 = Math.min(right, u.valToPos(span.to, "x", true));

    if (x1 > x0) {
      ctx.fillStyle = MODE_COLOURS[span.mode];

      if (span.mode === "defrost") {
        ctx.fillRect(x0, defrostTop, x1 - x0, defrostHeight);
      } else {
        ctx.fillRect(x0, top, x1 - x0, barHeight);
      }
    }
  }

  ctx.restore();
}

// Points either side of each one in the moving average. At the 200 points a day the today charts
// ask for, that is about half an hour of readings per point.
const SMOOTH_RADIUS = 2;

// Each value is replaced by the mean of the non-null values within SMOOTH_RADIUS of it. A null
// stays null, so an outage is still drawn as a gap rather than bridged by its neighbours.
function smoothData(data: uPlot.AlignedData): uPlot.AlignedData {
  const [xs, ...ys] = data;

  const smoothed = ys.map((column) =>
    Array.from(column, (value, i) => {
      if (value === null || value === undefined) {
        return null;
      }

      let sum = 0;
      let count = 0;

      for (let j = Math.max(0, i - SMOOTH_RADIUS); j <= Math.min(column.length - 1, i + SMOOTH_RADIUS); j++) {
        const neighbour = column[j];

        if (neighbour !== null && neighbour !== undefined) {
          sum += neighbour;
          count++;
        }
      }

      return sum / count;
    })
  );

  return [xs, ...smoothed] as uPlot.AlignedData;
}

// Every chart sits in a card with its title as the header, so a page of charts reads as a stack of
// panels rather than a run of loose plots. Exported because a chart's empty and error states need
// the same box -- a radiator with no readings should still occupy its panel rather than collapsing
// the page around it.
export function ChartCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card" style={{ marginBottom: "20px" }}>
      <div className="card-header">{title}</div>
      <div className="card-body">{children}</div>
    </div>
  );
}

export function Chart({
  title,
  data,
  series,
  unit,
  decimals = 1,
  rightUnit,
  rightDecimals = 0,
  smooth = false,
  modes,
}: ChartProps) {
  const holder = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);

  useEffect(() => {
    if (!holder.current || !data) {
      return;
    }

    const drawn = smooth ? smoothData(data) : data;
    const hasModes = !!modes && modes.length > 0;
    const stripPx = stripHeightPx(modes);

    // uPlot sizes itself once, so it is rebuilt on data change and on resize rather than
    // being asked to reflow.
    const build = () => {
      plot.current?.destroy();
      plot.current = new uPlot(
        {
          // No `title` here: ChartCard's header carries it, and uPlot would draw a second one.
          width: holder.current!.clientWidth,
          height: 260,
          // setSeries is off because the charts on a page carry different series: toggling one in
          // a legend must not hide whatever happens to sit at the same index in the others.
          cursor: { sync: { key: CURSOR_SYNC_KEY, setSeries: false } },
          // Gaps: the API sends null for slots with no reading, and this keeps uPlot from
          // drawing a line across an outage.
          series: [
            { label: "Time" },
            ...series.map((s) => {
              const right = s.axis === "right";
              const seriesUnit = right ? rightUnit ?? "" : unit;
              const seriesDecimals = right ? rightDecimals : decimals;

              return {
                label: s.label,
                stroke: s.stroke,
                width: 1.5,
                ...(s.dash ? { dash: s.dash } : {}),
                spanGaps: false,
                scale: right ? "y2" : "y",
                ...(smooth ? { paths: uPlot.paths.spline!() } : {}),
                // The legend reads from the unsmoothed data, so hovering shows what was recorded
                // rather than an average of it.
                value: (_u: uPlot, _v: number | null, seriesIdx: number, idx: number | null) => {
                  const v = idx === null ? null : data[seriesIdx][idx];
                  return v === null || v === undefined ? "--" : `${v.toFixed(seriesDecimals)} ${seriesUnit}`;
                },
              };
            }),
          ],
          // uPlot creates a scale on demand from a series or axis that names one, but declaring it
          // keeps that an explicit part of the config rather than a behaviour to rely on.
          scales: rightUnit ? { y2: {} } : undefined,
          hooks: hasModes ? { draw: [(u) => drawModes(u, modes!)] } : undefined,
          axes: [
            // With a mode strip, the ticks are lengthened to span it and the axis is made taller
            // by the same amount, so the time labels move down to clear it.
            hasModes
              ? {
                  ticks: { size: stripPx },
                  size: 50 + stripPx - 10,
                }
              : {},
            // Every chart gets the same fixed space on both sides, so their plot areas -- and the
            // hour marks under them -- line up down the page. Without a right-hand axis a chart
            // would otherwise be wider than one with, and its hours would drift out of step.
            { label: unit || " ", size: Y_AXIS_PX, labelSize: Y_LABEL_PX },
            // The right-hand axis when something is on it, with its grid off so the two axes'
            // gridlines don't overlay each other at unrelated values. Otherwise an empty one that
            // only takes up the same room.
            rightUnit
              ? { label: rightUnit, scale: "y2", side: 1, grid: { show: false }, size: Y_AXIS_PX, labelSize: Y_LABEL_PX }
              : { label: " ", scale: "y", side: 1, grid: { show: false }, ticks: { show: false }, values: () => [], size: Y_AXIS_PX, labelSize: Y_LABEL_PX },
          ],
        },
        drawn,
        holder.current!
      );
    };

    build();
    window.addEventListener("resize", build);
    return () => {
      window.removeEventListener("resize", build);
      plot.current?.destroy();
      plot.current = null;
    };
  }, [data, series, unit, decimals, rightUnit, rightDecimals, smooth, modes]);

  return (
    <ChartCard title={title}>
      <div ref={holder} />
      {modes && modes.length > 0 && (
        <div className="text-muted small" style={{ textAlign: "center" }}>
          {(["heating", "hotWater", "noData", "defrost"] as const)
            .filter((mode) => (mode !== "noData" && mode !== "defrost" && hasRunModes(modes)) || modes.some((span) => span.mode === mode))
            .map((mode) => (
            <span key={mode} style={{ margin: "0 8px" }}>
              <span
                style={{
                  display: "inline-block",
                  width: "12px",
                  height: `${mode === "defrost" ? DEFROST_BAR_PX : MODE_BAR_PX}px`,
                  marginRight: "4px",
                  background: MODE_COLOURS[mode],
                }}
              />
              {MODE_LABELS[mode]}
            </span>
          ))}
        </div>
      )}
    </ChartCard>
  );
}

type DateToolbarProps = {
  date: string;
  setDate: (iso: string) => void;
};

// Previous / picker / Next / Today. Next is disabled on today: the device cannot have recorded
// tomorrow, and ISO dates compare correctly as strings.
export function DateToolbar({ date, setDate }: DateToolbarProps) {
  return (
    <div className="btn-toolbar" style={{ marginBottom: "20px", gap: "10px" }}>
      <button className="btn btn-outline-secondary" onClick={() => setDate(shiftDate(date, -1))}>
        &larr; Previous
      </button>
      <input
        type="date"
        className="form-control"
        style={{ maxWidth: "200px" }}
        value={date}
        onChange={(e) => setDate(e.target.value)}
      />
      <button
        className="btn btn-outline-secondary"
        onClick={() => setDate(shiftDate(date, 1))}
        disabled={date >= todayISO()}
      >
        Next &rarr;
      </button>
      <button className="btn btn-outline-secondary" onClick={() => setDate(todayISO())}>
        Today
      </button>
    </div>
  );
}
