const API_BASE = (import.meta.env.VITE_API_BASE_URL || "http://localhost:5000").replace(/\/$/, "");

async function parseResponse(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || data.error || "The request could not be completed.");
  }
  return data;
}

export async function getBmtcStops() {
  const response = await fetch(`${API_BASE}/api/bmtc/stops`);
  return parseResponse(response);
}

export async function getMetroStations() {
  const response = await fetch(`${API_BASE}/api/metro/stations`);
  return parseResponse(response);
}

export async function geocodeLocation(query) {
  const response = await fetch(
    `${API_BASE}/api/planner/geocode?query=${encodeURIComponent(query)}`
  );
  return parseResponse(response);
}

export async function getNearestStop(latitude, longitude) {
  const response = await fetch(`${API_BASE}/api/planner/nearest-stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ latitude, longitude })
  });
  return parseResponse(response);
}

export async function findPlannerRoutes({
  from,
  to,
  originLat,
  originLon,
  destinationLat,
  destinationLon
}) {
  const params = new URLSearchParams({ from, to });
  if (originLat != null) params.set("originLat", String(originLat));
  if (originLon != null) params.set("originLon", String(originLon));
  if (destinationLat != null) params.set("destinationLat", String(destinationLat));
  if (destinationLon != null) params.set("destinationLon", String(destinationLon));
  const response = await fetch(
    `${API_BASE}/api/planner/routes?${params.toString()}`
  );
  return parseResponse(response);
}

export async function calculateCo2({
  vehicleType,
  distanceKm,
  passengers
}) {
  const response = await fetch(`${API_BASE}/api/co2/calculate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vehicleType, distanceKm, passengers })
  });
  return parseResponse(response);
}
