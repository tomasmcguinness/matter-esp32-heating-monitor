import { useEffect, useState } from "react";
import type { HistoryResponse } from "./historyData";

// The house's predicted heat loss over a past day, rebuilt from history for the Heat balance chart.
//
// It is the Heat tab's figure (update_home() in calculations_manager.cpp) replayed: for each room,
// its predicted W/°C times (its temperature - the outdoor temperature), summed over the rooms that
// have a temperature. Room temperatures come from each room's day file and the outdoor temperature
// from the home day, both recorded since September 2026. The W/°C figures are the rooms' settings
// now, which are not versioned, so correcting a room's survey figure redraws every past day.
//
// Like the balance itself, only time spent space heating counts: the outdoor temperature and the
// heat meter are averaged over the home slots that were heating (not hot water, not defrosting)
// in each bucket, so the three lines compare like for like.

export type HomeBucket = {
  start: number;
  // Seconds of the bucket that were space heating, and the heat meter's energy over them.
  heatingSeconds: number;
  meterWh: number;
  // Mean outdoor temperature over those seconds, 0.01 degC, or null with no reading.
  outdoorC100: number | null;
};

type RoomSetting = { roomId: number; predictedHeatLoss: number };

const col = (body: HistoryResponse, name: string) => (body.fields?.indexOf(name) ?? -1) + 1;

// The home day cut into buckets of `bucketS` from local midnight (baseTs).
export function homeBuckets(home: HistoryResponse | null, bucketS: number): Map<number, HomeBucket> {
  const out = new Map<number, HomeBucket>();
  const points = home?.points ?? [];

  if (!home || points.length === 0 || home.baseTs === undefined) {
    return out;
  }

  const base = home.baseTs;
  const width = (home.interval ?? 0) * (home.stride ?? 1);
  const heatCol = col(home, "heatPowerW");
  const outdoorCol = col(home, "outdoorTempC100");
  const heatingCol = col(home, "heatingRunning");
  const dhwCol = col(home, "dhwRunning");
  const defrostCol = col(home, "defrosting");
  const outdoorSum = new Map<number, [number, number]>();

  for (const p of points) {
    const ts = p[0] as number;
    const heating = heatingCol > 0 && (p[heatingCol] ?? 0) >= 1;
    const dhw = dhwCol > 0 && (p[dhwCol] ?? 0) > 0;
    const defrost = defrostCol > 0 && (p[defrostCol] ?? 0) > 0;
    const start = ts - ((ts - base) % bucketS);

    const b = out.get(start) ?? { start, heatingSeconds: 0, meterWh: 0, outdoorC100: null };
    out.set(start, b);

    // A point is a bucket of slots averaged together, so one that is wholly heating is required:
    // a partly heating point's average flags are below 1.
    if (!heating || dhw || defrost) {
      continue;
    }

    b.heatingSeconds += width;

    const heat = p[heatCol];
    if (heat !== null && heat !== undefined) {
      b.meterWh += (heat * width) / 3600;
    }

    const outdoor = p[outdoorCol];
    if (outdoor !== null && outdoor !== undefined) {
      const [s, w] = outdoorSum.get(start) ?? [0, 0];
      outdoorSum.set(start, [s + outdoor * width, w + width]);
    }
  }

  for (const [start, [s, w]] of outdoorSum) {
    out.get(start)!.outdoorC100 = w > 0 ? s / w : null;
  }

  return out;
}

// Each room's mean temperature per bucket, 0.01 degC.
function roomBuckets(body: HistoryResponse, bucketS: number): Map<number, number> {
  const sums = new Map<number, [number, number]>();
  const base = body.baseTs ?? 0;

  for (const p of body.points ?? []) {
    const v = p[1];
    if (v === null || v === undefined) {
      continue;
    }
    const ts = p[0] as number;
    const start = ts - ((ts - base) % bucketS);
    const [s, n] = sums.get(start) ?? [0, 0];
    sums.set(start, [s + v, n + 1]);
  }

  return new Map([...sums].map(([start, [s, n]]) => [start, s / n]));
}

export type RoomTemps = { perDegree: number; temps: Map<number, number> }[];

// The rooms' settings and their temperatures on `date`, per bucket. Fetched one room at a time:
// the board's web server has a single task, and the rest of the History page is loading too.
export function useRoomTemps(date: string, bucketS: number) {
  const [rooms, setRooms] = useState<RoomTemps | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const r = await fetch("/api/rooms");
        if (!r.ok) {
          return;
        }
        const settings: RoomSetting[] = (await r.json()).filter((s: RoomSetting) => s.predictedHeatLoss > 0);
        const out: RoomTemps = [];

        for (const s of settings) {
          // 144 points is ten minutes each, the balance's own bucket, so no averaging is lost.
          const response = await fetch(`/api/history/room?id=${s.roomId}&date=${date}&points=144`);
          if (cancelled) {
            return;
          }
          if (response.ok) {
            const body: HistoryResponse = await response.json();
            out.push({ perDegree: s.predictedHeatLoss, temps: roomBuckets(body, bucketS) });
          }
        }

        if (!cancelled) {
          setRooms(out);
        }
      } catch {
        // No predicted line, rather than an error over a chart that is otherwise fine.
      }
    };

    load();

    return () => {
      cancelled = true;
    };
  }, [date, bucketS]);

  return rooms;
}

// Predicted heat loss in watts for the bucket starting at `start`, or null without an outdoor
// temperature or any room temperature.
export function predictedWatts(rooms: RoomTemps, outdoorC100: number | null, start: number): number | null {
  if (outdoorC100 === null) {
    return null;
  }

  let total = 0;
  let any = false;

  for (const room of rooms) {
    const t = room.temps.get(start);
    if (t !== undefined) {
      total += (room.perDegree * (t - outdoorC100)) / 100;
      any = true;
    }
  }

  return any ? total : null;
}
