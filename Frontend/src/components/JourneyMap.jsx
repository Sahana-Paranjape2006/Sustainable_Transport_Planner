import { useEffect } from "react";
import {
  CircleMarker,
  MapContainer,
  Marker,
  Polyline,
  Popup,
  TileLayer,
  useMap
} from "react-leaflet";
import L from "leaflet";

const colors = {
  BMTC: "#16875f",
  METRO: "#3c67a6",
  WALKING: "#e49a23"
};

function FitRoute({ route }) {
  const map = useMap();
  useEffect(() => {
    const points = (route?.geometry || [])
      .filter((point) => point?.lat != null && point?.lon != null)
      .map((point) => [point.lat, point.lon]);
    if (points.length) {
      map.fitBounds(points, { padding: [35, 35], maxZoom: 14 });
    }
  }, [map, route]);
  return null;
}

function modeIcon(mode, isTransfer = false) {
  const color = isTransfer ? "#d25c42" : colors[mode] || "#16875f";
  return L.divIcon({
    className: "ecotravel-marker",
    html: `<div style="background:${color};width:${isTransfer ? 16 : 12}px;height:${isTransfer ? 16 : 12}px;border:3px solid white;border-radius:50%;box-shadow:0 2px 8px rgba(20,49,38,.28)"></div>`,
    iconSize: isTransfer ? [16, 16] : [12, 12],
    iconAnchor: isTransfer ? [8, 8] : [6, 6]
  });
}

function endPointIcon(color, label) {
  return L.divIcon({
    className: "ecotravel-end-marker",
    html: `<div style="background:${color};width:28px;height:28px;border:4px solid white;border-radius:50% 50% 50% 4px;transform:rotate(-45deg);box-shadow:0 4px 12px rgba(20,49,38,.28);display:grid;place-items:center"><span style="transform:rotate(45deg);color:white;font-size:9px;font-weight:900">${label}</span></div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 28]
  });
}

export default function JourneyMap({ route }) {
  if (!route) {
    return (
      <div className="map-empty">
        Select a route to view the journey map.
      </div>
    );
  }

  const geometry = (route.geometry || []).filter(
    (point) => point?.lat != null && point?.lon != null
  );
  const center = geometry[0]
    ? [geometry[0].lat, geometry[0].lon]
    : [12.9716, 77.5946];
  const originPoint =
    route.origin?.coordinates ||
    geometry[0] ||
    null;
  const destinationPoint =
    route.destination?.coordinates ||
    geometry[geometry.length - 1] ||
    null;

  return (
    <div className="map-shell">
      <MapContainer
        center={center}
        zoom={12}
        scrollWheelZoom
        className="journey-map"
      >
        <TileLayer
          attribution="&copy; OpenStreetMap contributors"
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        <FitRoute route={route} />
        {originPoint && (
          <Marker
            position={[
              originPoint.lat,
              originPoint.lon
            ]}
            icon={endPointIcon("#16875f", "S")}
          >
            <Popup>
              Origin · {route.origin?.name || "Selected origin"}
            </Popup>
          </Marker>
        )}
        {destinationPoint && (
          <Marker
            position={[
              destinationPoint.lat,
              destinationPoint.lon
            ]}
            icon={endPointIcon("#d25c42", "D")}
          >
            <Popup>
              Destination · {route.destination?.name || "Selected destination"}
            </Popup>
          </Marker>
        )}
        {(route.segments || []).map((segment, segmentIndex) => {
          const segmentGeometry = (segment.geometry || [])
            .filter((point) => point?.lat != null && point?.lon != null)
            .map((point) => [point.lat, point.lon]);
          if (segmentGeometry.length < 2) return null;
          return (
            <Polyline
              key={`${segment.mode}-${segmentIndex}`}
              positions={segmentGeometry}
              pathOptions={{
                color: colors[segment.mode] || "#16875f",
                weight: segment.mode === "WALKING" ? 4 : 6,
                opacity: 0.9,
                dashArray: segment.geometryAvailable ? undefined : "8 8"
              }}
            >
              <Popup>
                {segment.mode} · {segment.routeName}
                {!segment.geometryAvailable &&
                  " · approximate connection"}
              </Popup>
            </Polyline>
          );
        })}
        {route.stops?.map((stop, index) =>
          stop.coordinateAvailable ? (
            <CircleMarker
              key={`${stop.name}-${index}`}
              center={[stop.latitude, stop.longitude]}
              radius={index === 0 || index === route.stops.length - 1 ? 7 : 4}
              pathOptions={{
                color: "#ffffff",
                weight: 2,
                fillColor: "#16875f",
                fillOpacity: 1
              }}
            >
              <Popup>{stop.name}</Popup>
            </CircleMarker>
          ) : null
        )}
        {(route.transferPoints || []).map((transfer, index) =>
          transfer.coordinate ? (
            <Marker
              key={`${transfer.name}-${index}`}
              position={[transfer.coordinate.lat, transfer.coordinate.lon]}
              icon={modeIcon("BMTC", true)}
            >
              <Popup>Transfer · {transfer.name}</Popup>
            </Marker>
          ) : null
        )}
      </MapContainer>
      {(
        route.geometryMode === "verified_network_sequence_approximate" ||
        route.geometryMode === "unavailable" ||
        route.geometryMode?.includes("approximate")
      ) && (
        <p className="map-note">
          Complete verified stop sequence is shown; detailed road or track
          geometry was unavailable.
        </p>
      )}
    </div>
  );
}
