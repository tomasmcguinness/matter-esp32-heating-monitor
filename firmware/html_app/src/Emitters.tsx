import { useContext, useEffect, useState } from "react"
import { NavLink, useNavigate } from "react-router"
import Temperature from "./Temperature.tsx";
import { WebSocketContext } from './WSContext.jsx';
import Power from "./Power.tsx";
import RadiatorType from "./RadiatorType.tsx";
import PageHeader from "./PageHeader";
import { isUfhManifold, formatLpm } from "./emitter.ts";

// The Emitters tab: every radiator and UFH manifold. Both are radiator records on the device
// (GET /api/radiators); a manifold is the one with the reserved type, and its output is its
// calibrated flow times the drop across its probes rather than the dT50 formula.
//
function Emitters() {

  let navigate = useNavigate();

  let [emitterList, setEmitterList] = useState<any>([]);
  // Each room's temperature by room id, and the room each radiator is in, from GET /api/rooms --
  // GET /api/radiators does not carry the room. Room temperatures follow the "room" push.
  const [roomTemps, setRoomTemps] = useState<Map<number, number | null>>(new Map());
  const [roomOfRadiator, setRoomOfRadiator] = useState<Map<number, number>>(new Map());

  const {subscribe, unsubscribe} = useContext(WebSocketContext);

  useEffect(() => {

    subscribe("radiator", (message: any) => {

      setEmitterList((current: any[]) => current.map(emitter => {
        if (emitter.radiatorId !== message.radiatorId) {
          return emitter;
        }

        const updated = { ...emitter };

        // Either or both, and null when the reading has gone -- a sensor that loses its
        // subscription clears whichever of the two it supplied.
        if (message.hasOwnProperty("flowTemp")) {
          updated.flowTemp = message.flowTemp;
        }

        if (message.hasOwnProperty("returnTemp")) {
          updated.returnTemp = message.returnTemp;
        }

        if (message.hasOwnProperty("currentOutput")) {
          updated.currentOutput = message.currentOutput;
        }

        return updated;
      }));
    })

    subscribe("room", (message: { roomId: number; temperature?: number | null }) => {
      setRoomTemps((current) => new Map(current).set(message.roomId, message.temperature ?? null));
    })

    return () => {
      unsubscribe("radiator")
      unsubscribe("room")
    }
  }, [subscribe, unsubscribe])

  useEffect(() => {
    const fetchEmitters = async () => {
      var response = await fetch("/api/radiators");

      if (response.ok) {
        let data = await response.json();
        setEmitterList(data);
      }
    };

    const fetchRooms = async () => {
      const response = await fetch("/api/rooms");

      if (response.ok) {
        const rooms: { roomId: number; currentTemperature: number | null; radiators: { radiatorId: number }[] }[] = await response.json();
        setRoomTemps(new Map(rooms.map((r) => [r.roomId, r.currentTemperature])));
        setRoomOfRadiator(new Map(rooms.flatMap((r) => r.radiators.map((rad) => [rad.radiatorId, r.roomId] as [number, number]))));
      }
    };

    fetchEmitters();
    fetchRooms();
  }, []);

  // The temperature of the room a radiator is in, which its output is worked out against. A
  // manifold is in no room, so it shows a dash.
  const roomTemperature = (radiatorId: number) => {
    const roomId = roomOfRadiator.get(radiatorId);
    return roomId === undefined ? null : roomTemps.get(roomId) ?? null;
  };

  // A manifold's third column is its flow now, scaled from its calibration, where a radiator's is
  // its rating.
  const row = (n: any) => (
    <tr key={n.radiatorId} onClick={() => navigate(`/emitters/${n.radiatorId}`)} style={{ 'cursor': 'pointer' }}>
      <td>{n.name}</td>
      <td><RadiatorType>{n.type}</RadiatorType></td>
      <td>{isUfhManifold(n)
        ? (n.ufhCalibrated ? formatLpm(n.ufhFlowLph) : <span className="text-warning">Not calibrated</span>)
        : <Power>{n.output}</Power>}</td>
      <td><Temperature>{n.flowTemp}</Temperature></td>
      <td><Temperature>{n.returnTemp}</Temperature></td>
      <td><Temperature>{n.flowTemp == null || n.returnTemp == null ? null : Math.abs(n.flowTemp - n.returnTemp)}</Temperature></td>
      <td><Temperature>{n.meanWaterTemperature}</Temperature></td>
      <td><Temperature>{roomTemperature(n.radiatorId)}</Temperature></td>
      <td><Power>{n.currentOutput}</Power></td>
    </tr>
  );

  const sorted = [...emitterList].sort((a: any, b: any) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const radiators = sorted.filter(e => !isUfhManifold(e));
  const manifolds = sorted.filter(e => isUfhManifold(e));

  const header = (ratingTitle: string) => (
    <thead>
      <tr>
        <th>Name</th>
        <th>Type</th>
        <th>{ratingTitle}</th>
        <th>Flow</th>
        <th>Return</th>
        <th>ΔT</th>
        <th>MWT</th>
        <th>Room Temp</th>
        <th>Output</th>
      </tr>
    </thead>
  );

  return (
    <>
      <PageHeader title="Emitters">
        <NavLink className="btn btn-primary action-button" to="/emitters/add?kind=ufh">Add UFH Manifold</NavLink>
        <NavLink className="btn btn-primary action-button" to="/emitters/add" style={{ 'marginRight': '5px' }}>Add Radiator</NavLink>
      </PageHeader>

      <h2>Radiators</h2>
      {radiators.length === 0 && <div className="alert alert-info">There are no radiators. Add one, or add them with a room.</div>}
      {radiators.length > 0 && <table className="table table-striped table-bordered">
        {header("ΔT 50°")}
        <tbody>
          {radiators.map(row)}
        </tbody>
      </table>}

      <h2>Underfloor Heating</h2>
      {manifolds.length === 0 && <div className="alert alert-info">There are no UFH manifolds. Add one, then give each room it heats a share of it on the room's Edit page.</div>}
      {manifolds.length > 0 && <>
        <table className="table table-striped table-bordered">
          {header("Flow")}
          <tbody>
            {manifolds.map(row)}
          </tbody>
        </table>
        <p className="text-muted small">
          A manifold has no flow meter of its own. Its flow is the sum of its loops' gauges, read during a heating run on
          its Edit page, moved in proportion to the heat meter's flow since; its output is that flow times the drop between
          its flow and return. It is 0 while the heat pump is not space heating or is making hot water.
        </p>
      </>}
    </>
  )
}

export default Emitters
