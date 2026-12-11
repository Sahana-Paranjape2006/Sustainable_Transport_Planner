
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");
const csv = require("csv-parser");
const {
  loadBmtcCrowdData,
  unavailableAssessment
} = require("./bmtc_crowd_analysis");
const {
  findMetroRoute,
  loadMetroNetwork
} = require("./metro_route_engine");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

const DATA_FILE = path.join(__dirname, "data", "routes.csv");
const STOPS_FILE = path.join(
  __dirname,
  "..",
  "data",
  "Processed",
  "BMTC",
  "bmtc_route_stops_validated.csv"
);

app.use(cors());
app.use(express.json());
const co2Routes = require("./co2_e_routes");
app.use("/api/co2", co2Routes);

let routeData = [];
let allStops = [];
let stopIndex = new Map();
let sharedStops = new Set();
let stopCoordinates = new Map();
let dataLoaded = false;
let crowdAnalyzer = null;
let crowdAnalyzerError = null;
const plannerCrowdCache = new Map();
const bmtcJourneyCache = new Map();

// --------------------------------------------------
// BASIC CSV HELPERS
// --------------------------------------------------

function getField(row, names) {
  for (const name of names) {
    const key = Object.keys(row).find(
      (item) => item.trim().toLowerCase() === name.toLowerCase()
    );

    if (key && row[key] != null && String(row[key]).trim() !== "") {
      return String(row[key]).trim();
    }
  }

  return "";
}

function parseStopList(value) {
  if (!value) return [];

  const text = String(value).trim();

  try {
    const parsed = JSON.parse(text);

    if (Array.isArray(parsed)) {
      return parsed.map(String).map((s) => s.trim()).filter(Boolean);
    }
  } catch (_) {
    // Also support Python-style lists with single quotes.
  }

  const quotedStops = [...text.matchAll(/'([^']*)'|"([^"]*)"/g)]
    .map((match) => match[1] !== undefined ? match[1] : match[2])
    .map((stop) => stop.trim())
    .filter(Boolean);

  if (quotedStops.length) return quotedStops;

  return text
    .replace(/^\[|\]$/g, "")
    .split(/[;|]/)
    .map((stop) => stop.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

// --------------------------------------------------
// STOP NAME MATCHING
// --------------------------------------------------

function normalizeStop(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/nildana|niladana|nilaya/g, "bus station")
    .replace(/bus\s+stand/g, "bus station")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function editDistance(a, b) {
  const previous = Array.from(
    { length: b.length + 1 },
    (_, index) => index
  );

  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;

    for (let j = 1; j <= b.length; j++) {
      const oldValue = previous[j];

      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1)
      );

      diagonal = oldValue;
    }
  }

  return previous[b.length];
}

function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;

  return 1 - editDistance(a, b) / Math.max(a.length, b.length);
}

function resolveStop(input) {
  const wanted = normalizeStop(input);

  if (!wanted) return null;

  const exact = allStops.find(
    (stop) => normalizeStop(stop) === wanted
  );

  if (exact) return exact;

  let bestStop = null;
  let bestScore = 0;

  for (const stop of allStops) {
    const score = similarity(wanted, normalizeStop(stop));

    if (score > bestScore) {
      bestScore = score;
      bestStop = stop;
    }
  }

  return bestScore >= 0.72 ? bestStop : null;
}

// --------------------------------------------------
// DISTANCE CALCULATION
// --------------------------------------------------

function haversineDistance(lat1, lon1, lat2, lon2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const earthRadiusKm = 6371;

  const dLat = radians(lat2 - lat1);
  const dLon = radians(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) *
      Math.cos(radians(lat2)) *
      Math.sin(dLon / 2) ** 2;

  return 2 * earthRadiusKm *
    Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}



function getCoordinatesForStop(stopName) {
  const wanted = normalizeStop(stopName);

  if (!wanted) return null;

  // First: exact normalized stop-name match.
  const exact = stopCoordinates.get(wanted);

  if (exact) return exact;

  // Second: try a similar stop name.
  let bestCoordinates = null;
  let bestScore = 0;

  for (const [coordinateStopName, coordinates] of stopCoordinates.entries()) {
    const score = similarity(wanted, coordinateStopName);

    if (score > bestScore) {
      bestScore = score;
      bestCoordinates = coordinates;
    }
  }

  // Avoid matching completely different stops.
  return bestScore >= 0.75 ? bestCoordinates : null;
}

function calculateJourneyDistance(stops) {
  if (!Array.isArray(stops) || stops.length < 2) {
    return null;
  }

  const coordinates = stops.map(getCoordinatesForStop);

  const validCoordinate = (point) =>
    point &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon) &&
    (point.lat !== 0 || point.lon !== 0);

  // Use every stop when all stops have coordinates.
  if (coordinates.every(validCoordinate)) {
    let totalKm = 0;

    for (let i = 0; i < coordinates.length - 1; i++) {
      totalKm += haversineDistance(
        coordinates[i].lat,
        coordinates[i].lon,
        coordinates[i + 1].lat,
        coordinates[i + 1].lon
      );
    }

    return {
      distanceKm: Number(totalKm.toFixed(2)),
      distanceType: "stop_to_stop_estimate"
    };
  }

  // If some stops are missing coordinates, try the journey endpoints.
  const firstCoordinate = coordinates.find(validCoordinate);
  const lastCoordinate = [...coordinates].reverse().find(validCoordinate);

  if (!firstCoordinate || !lastCoordinate) {
    return null;
  }

  if (
    firstCoordinate.lat === lastCoordinate.lat &&
    firstCoordinate.lon === lastCoordinate.lon
  ) {
    return null;
  }

  const distanceKm = haversineDistance(
    firstCoordinate.lat,
    firstCoordinate.lon,
    lastCoordinate.lat,
    lastCoordinate.lon
  );

  return {
    distanceKm: Number(distanceKm.toFixed(2)),
    distanceType: "straight_line_estimate"
  };
}


// --------------------------------------------------
// LOAD ROUTE DATA
// --------------------------------------------------

function addToStopIndex(stop, route, position) {
  const key = normalizeStop(stop);

  if (!stopIndex.has(key)) {
    stopIndex.set(key, []);
  }

  stopIndex.get(key).push({ route, position });
}

async function loadRouteData() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(DATA_FILE)) {
      reject(new Error(`Route dataset not found: ${DATA_FILE}`));
      return;
    }

    const rows = [];

    fs.createReadStream(DATA_FILE)
      .pipe(csv({
        mapHeaders: ({ header }) =>
          header.trim().replace(/^\uFEFF/, "").toLowerCase()
      }))
      .on("data", (row) => {
        const routeName = getField(row, [
          "name",
          "route_name",
          "route_id"
        ]);

        const fullName = getField(row, [
          "full_name",
          "fullname"
        ]);

        const rawStops = getField(row, [
          "stop_list",
          "stops",
          "stop_names"
        ]);

        const stops = parseStopList(rawStops);

        if (stops.length >= 2) {
          rows.push({
            id: rows.length,
            routeName: routeName || `BMTC-${rows.length + 1}`,
            fullName,
            tripCount: Number(getField(row, ["trip_count"]) || 0),
            stops
          });
        }
      })
      .on("end", () => {
        routeData = rows;

        allStops = [
          ...new Set(routeData.flatMap((route) => route.stops))
        ].sort((a, b) => a.localeCompare(b));

        stopIndex = new Map();
        sharedStops = new Set();

        for (const route of routeData) {
          route.stops.forEach((stop, position) => {
            addToStopIndex(stop, route, position);
          });
        }

        for (const [stopKey, occurrences] of stopIndex.entries()) {
          const routeNames = new Set(
            occurrences.map(({ route }) => route.routeName)
          );

          if (routeNames.size > 1) {
            sharedStops.add(stopKey);
          }
        }

        dataLoaded = true;

        console.log(`BMTC dataset loaded: ${routeData.length} routes`);
        console.log(`Unique stop names loaded: ${allStops.length}`);

        resolve();
      })
      .on("error", reject);
  });
}

// --------------------------------------------------
// LOAD STOP COORDINATES
// --------------------------------------------------

async function loadStopCoordinates() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(STOPS_FILE)) {
      console.warn(`Coordinate file not found: ${STOPS_FILE}`);
      stopCoordinates = new Map();
      resolve();
      return;
    }

    const coordinates = new Map();
    let rowsRead = 0;

    fs.createReadStream(STOPS_FILE)
      .pipe(csv({
        mapHeaders: ({ header }) =>
          header.trim().replace(/^\uFEFF/, "").toLowerCase()
      }))
      .on("data", (row) => {
        rowsRead++;

        const name = getField(row, [
          "stop_name",
          "stopname",
          "name"
        ]);

        const latValue = getField(row, ["stop_lat"]);
        const lonValue = getField(row, ["stop_lon"]);

        const lat = Number(latValue);
        const lon = Number(lonValue);

        if (
          name &&
          latValue !== "" &&
          lonValue !== "" &&
          Number.isFinite(lat) &&
          Number.isFinite(lon) &&
          (lat !== 0 || lon !== 0) &&
          lat >= -90 &&
          lat <= 90 &&
          lon >= -180 &&
          lon <= 180
        ) {
          const key = normalizeStop(name);

          if (!coordinates.has(key)) {
            coordinates.set(key, { lat, lon });
          }
        }
      })
      .on("end", () => {
        stopCoordinates = coordinates;

        console.log("BMTC coordinate-file rows read:", rowsRead);
        console.log("Valid unique stop coordinates:", coordinates.size);

        resolve();
      })
      .on("error", reject);
  });
}

// --------------------------------------------------
// BUILD A JOURNEY
// --------------------------------------------------



function buildJourney(legs, from, to) {
  const combinedStops = [];

  for (const leg of legs) {
    if (combinedStops.length === 0) {
      combinedStops.push(...leg.stops);
    } else {
      combinedStops.push(...leg.stops.slice(1));
    }
  }

  const transferStops = legs
    .slice(0, -1)
    .map((leg) => leg.to);

  // Calculate distance using the available stop coordinates.
  const distanceResult = calculateJourneyDistance(combinedStops);

  // These are estimates, not live BMTC timings.
  const averageBusSpeedKmph = 18;
  const roadDistanceFactor = 1.3;
  const transferWaitingMinutes = 10;

  let estimatedTravelTimeMinutes = null;

  if (
    distanceResult &&
    Number.isFinite(distanceResult.distanceKm) &&
    distanceResult.distanceKm >= 0
  ) {
    const estimatedRoadDistanceKm =
      distanceResult.distanceKm * roadDistanceFactor;

    estimatedTravelTimeMinutes = Math.ceil(
      (estimatedRoadDistanceKm / averageBusSpeedKmph) * 60 +
      (legs.length - 1) * transferWaitingMinutes
    );
  }

  return {
    routeName: legs.map((leg) => leg.routeName).join(" + "),

    fullName:
      legs.length === 1
        ? `${from} → ${to}`
        : `${from} → ${to} (${legs.length - 1} transfer(s) via ${transferStops.join(", ")})`,

    from,
    to,
    transfers: legs.length - 1,
    stopCount: combinedStops.length,

    ...(distanceResult || {
      distanceKm: null,
      distanceType: "unavailable"
    }),

    estimatedTravelTimeMinutes,

    tripCount:
      legs.length === 1 ? legs[0].tripCount : null,

    stops: combinedStops,

    legs: legs.map((leg) => ({
      routeName: leg.routeName,
      from: leg.from,
      to: leg.to,
      stops: leg.stops
    }))
  };
}

function getStopCoordinate(stopName) {
  return stopCoordinates.get(normalizeStop(stopName)) || null;
}

function enrichJourney(journey, originCoordinates = null, destinationCoordinates = null) {
  const busSegments = journey.legs.map((leg) => {
    const legStops = leg.stops.map((stopName) => ({
      name: stopName,
      coordinate: getStopCoordinate(stopName)
    }));
    const legDistance = calculateJourneyDistance(leg.stops);
    const distanceKm =
      legDistance && Number.isFinite(legDistance.distanceKm)
        ? legDistance.distanceKm
        : null;
    const durationMinutes =
      distanceKm !== null
        ? Math.max(1, Math.ceil((distanceKm / 18) * 60))
        : null;

    return {
      mode: "BMTC",
      routeName: leg.routeName,
      boarding: leg.from,
      alighting: leg.to,
      stops: legStops,
      orderedStops: leg.stops,
      distanceKm,
      estimatedDurationMinutes: durationMinutes,
      fare: null,
      co2Kg:
        distanceKm !== null
          ? Number((distanceKm * 0.089).toFixed(3))
          : null,
      crowd_assessment: null,
      geometryAvailable: false,
      geometry: legStops
        .filter((stop) => stop.coordinate)
        .map((stop) => stop.coordinate),
      instructions: `Board BMTC route ${leg.routeName} at ${leg.from}, remain on the route, and alight at ${leg.to}.`
    };
  });

  const allStops = [];
  for (const segment of busSegments) {
    if (allStops.length === 0) {
      allStops.push(...segment.stops);
    } else {
      allStops.push(...segment.stops.slice(1));
    }
  }

  let walkingSegments = [];
  if (originCoordinates) {
    const firstCoordinate = getStopCoordinate(journey.from);
    if (firstCoordinate) {
      const walkingDistanceKm = haversineDistance(
        originCoordinates.lat,
        originCoordinates.lon,
        firstCoordinate.lat,
        firstCoordinate.lon
      );
      walkingSegments.push({
        mode: "WALKING",
        routeName: "Walking connection",
        boarding: "Origin",
        alighting: journey.from,
        stops: [
          { name: "Origin", coordinate: originCoordinates },
          { name: journey.from, coordinate: firstCoordinate }
        ],
        orderedStops: ["Origin", journey.from],
        distanceKm: Number(walkingDistanceKm.toFixed(2)),
        estimatedDurationMinutes: Math.max(
          1,
          Math.ceil((walkingDistanceKm / 5) * 60)
        ),
        fare: 0,
        co2Kg: 0,
        crowd_assessment: null,
        geometryAvailable: false,
        geometry: [originCoordinates, firstCoordinate],
        instructions: `Walk approximately ${walkingDistanceKm.toFixed(2)} km to ${journey.from} for BMTC boarding. This walking path is approximate.`
      });
    }
  }

  if (destinationCoordinates) {
    const lastCoordinate = getStopCoordinate(journey.to);
    if (lastCoordinate) {
      const walkingDistanceKm = haversineDistance(
        lastCoordinate.lat,
        lastCoordinate.lon,
        destinationCoordinates.lat,
        destinationCoordinates.lon
      );
      walkingSegments.push({
        mode: "WALKING",
        routeName: "Walking connection",
        boarding: journey.to,
        alighting: "Destination",
        stops: [
          { name: journey.to, coordinate: lastCoordinate },
          { name: "Destination", coordinate: destinationCoordinates }
        ],
        orderedStops: [journey.to, "Destination"],
        distanceKm: Number(walkingDistanceKm.toFixed(2)),
        estimatedDurationMinutes: Math.max(
          1,
          Math.ceil((walkingDistanceKm / 5) * 60)
        ),
        fare: 0,
        co2Kg: 0,
        crowd_assessment: null,
        geometryAvailable: false,
        geometry: [lastCoordinate, destinationCoordinates],
        instructions: `Alight at ${journey.to}, then walk approximately ${walkingDistanceKm.toFixed(2)} km to the destination. This walking path is approximate.`
      });
    }
  }

  const segments = originCoordinates
    ? [walkingSegments[0], ...busSegments, ...walkingSegments.slice(1)].filter(Boolean)
    : destinationCoordinates
      ? [...busSegments, ...walkingSegments].filter(Boolean)
      : busSegments;

  const distanceKm = segments.reduce(
    (total, segment) =>
      total + (Number.isFinite(segment.distanceKm) ? segment.distanceKm : 0),
    0
  );
  const estimatedDurationMinutes = segments.reduce(
    (total, segment) =>
      total + (Number.isFinite(segment.estimatedDurationMinutes)
        ? segment.estimatedDurationMinutes
        : 0),
    0
  );
  const fareSegments = segments
    .map((segment) => segment.fare)
    .filter((fare) => Number.isFinite(fare));
  const fare = fareSegments.length
    ? Number(fareSegments.reduce((total, fare) => total + fare, 0).toFixed(2))
    : null;
  const co2Kg = Number(
    segments
      .reduce(
        (total, segment) =>
          total + (Number.isFinite(segment.co2Kg) ? segment.co2Kg : 0),
        0
      )
      .toFixed(3)
  );

  const geometry = [];
  for (const segment of segments) {
    for (const coordinate of segment.geometry || []) {
      const previous = geometry[geometry.length - 1];
      if (
        !previous ||
        previous.lat !== coordinate.lat ||
        previous.lon !== coordinate.lon
      ) {
        geometry.push(coordinate);
      }
    }
  }

  return {
    ...journey,
    category: null,
    origin: {
      name: journey.from,
      coordinates: originCoordinates
    },
    destination: {
      name: journey.to,
      coordinates: destinationCoordinates
    },
    totalDistanceKm: Number(distanceKm.toFixed(2)),
    totalEstimatedDurationMinutes: estimatedDurationMinutes,
    fare,
    co2Kg,
    orderedStops: allStops.map((stop) => stop.name),
    stops: allStops.map((stop) => ({
      name: stop.name,
      latitude: stop.coordinate ? stop.coordinate.lat : null,
      longitude: stop.coordinate ? stop.coordinate.lon : null,
      coordinateAvailable: Boolean(stop.coordinate)
    })),
    segments,
    transferPoints: journey.legs.slice(0, -1).map((leg) => ({
      name: leg.to,
      fromMode: "BMTC",
      toMode: "BMTC",
      coordinate: getStopCoordinate(leg.to)
    })),
    geometry,
    geometryAvailable: geometry.length > 1,
    geometryMode:
      geometry.length > 1
        ? "verified_network_sequence_approximate"
        : "unavailable",
    clearInstructions: segments.map((segment) => segment.instructions)
  };
}



// --------------------------------------------------
// FIND DIRECT AND TRANSFER JOURNEYS
// --------------------------------------------------

function findJourneys(from, to) {
  const fromKey = normalizeStop(from);
  const toKey = normalizeStop(to);

  if (fromKey === toKey) return [];

  const journeys = [];
  const journeyKeys = new Set();

  const MAX_LEGS = 3;
  const MAX_STATES = 1200;
  const MAX_RESULTS = 40;
  const MAX_TRANSFER_CHOICES_PER_ROUTE = 12;

  let visitedStates = 0;

  function saveJourney(legs) {
    if (!legs.length || legs.some(
      (leg) => !leg.stops || leg.stops.length < 2
    )) {
      return;
    }

    for (let i = 0; i < legs.length - 1; i++) {
      if (
        normalizeStop(legs[i].to) !==
        normalizeStop(legs[i + 1].from)
      ) {
        return;
      }
    }

    const journey = buildJourney(legs, from, to);

    const key = journey.stops.map(normalizeStop).join("|");

    if (journeyKeys.has(key)) return;

    journeyKeys.add(key);
    journeys.push(journey);
  }

  function search(currentStop, legs, usedRoutes, visitedTransfers) {
    visitedStates++;

    if (
      visitedStates > MAX_STATES ||
      journeys.length >= MAX_RESULTS
    ) {
      return;
    }

    const currentKey = normalizeStop(currentStop);
    const occurrences = stopIndex.get(currentKey) || [];

    for (const occurrence of occurrences) {
      if (
        visitedStates > MAX_STATES ||
        journeys.length >= MAX_RESULTS
      ) {
        return;
      }

      const { route, position } = occurrence;

      if (usedRoutes.has(route.routeName)) continue;

      const laterStops = route.stops
        .map((stop, index) => ({ stop, index }))
        .filter(({ index }) => index > position);

      const destinationOccurrence = laterStops.find(
        ({ stop }) => normalizeStop(stop) === toKey
      );

      if (destinationOccurrence) {
        saveJourney([
          ...legs,
          {
            routeName: route.routeName,
            from: currentStop,
            to: destinationOccurrence.stop,
            stops: route.stops.slice(
              position,
              destinationOccurrence.index + 1
            ),
            tripCount: route.tripCount
          }
        ]);
      }

      const transferCandidates = laterStops
        .filter(({ stop, index }) => {
          const key = normalizeStop(stop);

          if (
            destinationOccurrence &&
            index >= destinationOccurrence.index
          ) {
            return false;
          }

          return (
            sharedStops.has(key) &&
            key !== currentKey &&
            !visitedTransfers.has(key)
          );
        })
        .slice(0, MAX_TRANSFER_CHOICES_PER_ROUTE);

      if (legs.length + 1 >= MAX_LEGS) continue;

      for (const candidate of transferCandidates) {
        const transferKey = normalizeStop(candidate.stop);

        const nextUsedRoutes = new Set(usedRoutes);
        nextUsedRoutes.add(route.routeName);

        const nextVisitedTransfers = new Set(visitedTransfers);
        nextVisitedTransfers.add(transferKey);

        search(
          candidate.stop,
          [
            ...legs,
            {
              routeName: route.routeName,
              from: currentStop,
              to: candidate.stop,
              stops: route.stops.slice(
                position,
                candidate.index + 1
              ),
              tripCount: route.tripCount
            }
          ],
          nextUsedRoutes,
          nextVisitedTransfers
        );
      }
    }
  }

  // Direct BMTC routes are the fastest safe path and avoid exploring the
  // full transfer graph when an ordered direct journey already exists.
  const directOccurrences = stopIndex.get(fromKey) || [];
  for (const { route, position } of directOccurrences) {
    if (journeys.length >= 5) break;
    const toPosition = route.stops.findIndex(
      (stop, index) =>
        index > position && normalizeStop(stop) === toKey
    );
    if (toPosition < 0) continue;
    saveJourney([
      {
        routeName: route.routeName,
        from,
        to,
        stops: route.stops.slice(position, toPosition + 1),
        tripCount: route.tripCount
      }
    ]);
  }

  if (journeys.length) {
    journeys.sort((a, b) => {
      if (a.distanceKm != null && b.distanceKm == null) return -1;
      if (a.distanceKm == null && b.distanceKm != null) return 1;
      if (a.distanceKm != null && b.distanceKm != null &&
        a.distanceKm !== b.distanceKm) {
        return a.distanceKm - b.distanceKm;
      }
      if (a.transfers !== b.transfers) return a.transfers - b.transfers;
      if (a.stopCount !== b.stopCount) return a.stopCount - b.stopCount;
      return a.routeName.localeCompare(b.routeName);
    });
    return journeys;
  }

  // This call MUST stay inside findJourneys().
  search(from, [], new Set(), new Set());

  // Prefer shortest estimated distance. If distance is unavailable,
  // prefer fewer transfers and then fewer stops.
  journeys.sort((a, b) => {
    if (a.distanceKm != null && b.distanceKm == null) return -1;
    if (a.distanceKm == null && b.distanceKm != null) return 1;

    if (
      a.distanceKm != null &&
      b.distanceKm != null &&
      a.distanceKm !== b.distanceKm
    ) {
      return a.distanceKm - b.distanceKm;
    }

    if (a.transfers !== b.transfers) {
      return a.transfers - b.transfers;
    }

    if (a.stopCount !== b.stopCount) {
      return a.stopCount - b.stopCount;
    }

    return a.routeName.localeCompare(b.routeName);
  });

  return journeys;
}



// --------------------------------------------------
// API ENDPOINTS
// All endpoints are outside findJourneys().
// --------------------------------------------------

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Sustainable Traveller BMTC API is running"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "OK",
    service: "BMTC Route Generation",
    datasetExists: fs.existsSync(DATA_FILE),
    coordinateFileExists: fs.existsSync(STOPS_FILE),
    datasetLoaded: dataLoaded,
    routeCount: routeData.length,
    stopCount: allStops.length,
    coordinateCount: stopCoordinates.size
  });
});

app.get("/api/metro/stations", (req, res) => {
  try {
    const rows = loadMetroNetwork();
    const stations = Array.from(
      new Map(
        rows
          .filter((row) => row.station_code && row.station_name)
          .map((row) => [
            `${row.station_code}__${row.line}`,
            {
              stationCode: row.station_code,
              stationName: row.station_name,
              line: row.line,
              latitude: Number(row.latitude),
              longitude: Number(row.longitude),
              isInterchange: row.is_interchange === "1"
            }
          ])
      ).values()
    ).sort((a, b) =>
      a.stationName.localeCompare(b.stationName) ||
      a.line.localeCompare(b.line)
    );
    res.json({
      success: true,
      stations
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
      stations: []
    });
  }
});

app.get("/api/bmtc/stops", (req, res) => {
  if (!dataLoaded) {
    return res.status(503).json({
      success: false,
      message: "BMTC dataset is still loading.",
      stops: []
    });
  }

  res.json({
    success: true,
    count: allStops.length,
    stops: allStops
  });
});

app.get("/api/bmtc/routes", (req, res) => {
  if (!dataLoaded) {
    return res.status(503).json({
      success: false,
      message: "BMTC dataset is not loaded.",
      routes: []
    });
  }

  const requestedFrom = String(req.query.from || "").trim();
  const requestedTo = String(req.query.to || "").trim();

  if (!requestedFrom || !requestedTo) {
    return res.status(400).json({
      success: false,
      message: "Please provide both from and to stop names.",
      routes: []
    });
  }

  const from = resolveStop(requestedFrom);
  const to = resolveStop(requestedTo);

  if (!from || !to) {
    return res.status(404).json({
      success: false,
      message: "One or both stops could not be matched. Select stops from the dropdown list.",
      requestedFrom,
      requestedTo,
      matchedFrom: from,
      matchedTo: to,
      routes: []
    });
  }

  if (normalizeStop(from) === normalizeStop(to)) {
    return res.status(400).json({
      success: false,
      message: "Choose two different stops.",
      routes: []
    });
  }

  const journeys = findJourneys(from, to);
  const returnedJourneys = journeys.slice(0, 5).map((journey) => {
    let crowdAssessment;

    if (!crowdAnalyzer) {
      crowdAssessment = unavailableAssessment(
        journey,
        crowdAnalyzerError
          ? `BMTC crowd data could not be loaded: ${crowdAnalyzerError}`
          : "BMTC crowd data is not available."
      );
    } else {
      try {
        crowdAssessment = crowdAnalyzer.assessRoute(journey);
      } catch (error) {
        console.error("BMTC crowd assessment error:", error);
        crowdAssessment = unavailableAssessment(
          journey,
          "The BMTC crowd assessment could not be completed."
        );
      }
    }

    return {
      ...journey,
      crowd_assessment: crowdAssessment
    };
  });
  const bestJourney = returnedJourneys[0] || null;
  const recommendations = returnedJourneys.slice(1);

  res.json({
    success: true,
    from,
    to,
    count: journeys.length,
    totalFound: journeys.length,
    bestRoute: bestJourney,
    recommendations,
    routes: returnedJourneys,
    sortOrder: "Shortest estimated geographic distance first; then fewer transfers and stops",
    distanceNote: "Distance is estimated from stop coordinates using straight-line segments, not actual road distance.",
    message: journeys.length
      ? "Journeys sorted by estimated distance. The first journey is the preferred option; the rest are recommendations."
      : "No journey was found in the current dataset for these stops."
  });
});

app.get("/api/planner/geocode", async (req, res) => {
  const query = String(req.query.query || "").trim();
  if (!query) {
    return res.status(400).json({
      success: false,
      message: "Provide a location query."
    });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=in&viewbox=77.35,13.25,77.85,12.75&bounded=1&q=${encodeURIComponent(query + ", Bengaluru")}`,
      {
        headers: {
          "User-Agent": "ECOTRAVEL-Sustainable-Transport-Planner/1.0"
        },
        signal: controller.signal
      }
    );
    clearTimeout(timeout);
    if (!response.ok) {
      throw new Error("Location search service is unavailable.");
    }
    const places = await response.json();
    res.json({
      success: true,
      places: places.map((place) => ({
        name: place.display_name,
        latitude: Number(place.lat),
        longitude: Number(place.lon)
      }))
    });
  } catch (error) {
    res.status(502).json({
      success: false,
      message: error.message
    });
  }
});

app.post("/api/planner/nearest-stop", (req, res) => {
  const latitude = Number(req.body.latitude);
  const longitude = Number(req.body.longitude);
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude)
  ) {
    return res.status(400).json({
      success: false,
      message: "A valid latitude and longitude are required."
    });
  }

  let nearest = null;
  let nearestDistance = Infinity;
  for (const [key, coordinate] of stopCoordinates.entries()) {
    const distance = haversineDistance(
      latitude,
      longitude,
      coordinate.lat,
      coordinate.lon
    );
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = {
        name: allStops.find(
          (stop) =>
            normalizeStop(stop) === key
        ) || key,
        latitude: coordinate.lat,
        longitude: coordinate.lon,
        walkingDistanceKm: Number(distance.toFixed(2))
      };
    }
  }

  if (!nearest) {
    return res.status(404).json({
      success: false,
      message: "No mapped BMTC stop is available."
    });
  }

  res.json({
    success: true,
    stop: nearest
  });
});

function findNearestMetroStation(latitude, longitude) {
  let nearest = null;
  let nearestDistance = Infinity;
  for (const row of loadMetroNetwork()) {
    const stationLatitude = Number(row.latitude);
    const stationLongitude = Number(row.longitude);
    if (
      !Number.isFinite(stationLatitude) ||
      !Number.isFinite(stationLongitude)
    ) {
      continue;
    }
    const distance = haversineDistance(
      latitude,
      longitude,
      stationLatitude,
      stationLongitude
    );
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = {
        stationCode: row.station_code,
        stationName: row.station_name,
        line: row.line,
        latitude: stationLatitude,
        longitude: stationLongitude,
        isInterchange: row.is_interchange === "1",
        distanceKm: Number(distance.toFixed(2))
      };
    }
  }
  return nearest;
}

function findNearestBmtcStop(latitude, longitude) {
  let nearest = null;
  let nearestDistance = Infinity;
  for (const [key, coordinate] of stopCoordinates.entries()) {
    const distance = haversineDistance(
      latitude,
      longitude,
      coordinate.lat,
      coordinate.lon
    );
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = {
        name:
          allStops.find((stop) => normalizeStop(stop) === key) ||
          key,
        latitude: coordinate.lat,
        longitude: coordinate.lon,
        distanceKm: Number(distance.toFixed(2))
      };
    }
  }
  return nearest;
}

app.get("/api/planner/routes", async (req, res) => {
  const requestedFrom = String(req.query.from || "").trim();
  const requestedTo = String(req.query.to || "").trim();

  let metroRows = [];
  try {
    metroRows = loadMetroNetwork();
  } catch (_) {
    metroRows = [];
  }

  const normalizeMetroName = (value) =>
    normalizeStop(value)
      .replace(/\bstation\b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const findMetroStations = (value) =>
    metroRows.filter(
      (row) =>
        row.station_name &&
        (
          normalizeMetroName(row.station_name) ===
            normalizeMetroName(value) ||
          normalizeStop(row.station_code) === normalizeStop(value)
        )
    );
  const startMetroCandidates = findMetroStations(requestedFrom);
  const destinationMetroCandidates = findMetroStations(requestedTo);

  if (startMetroCandidates.length && destinationMetroCandidates.length) {
    const startLine =
      startMetroCandidates.length === 1
        ? startMetroCandidates[0].line
        : null;
    const destinationLine =
      destinationMetroCandidates.length === 1
        ? destinationMetroCandidates[0].line
        : null;

    try {
      const metroResult = findMetroRoute(
        startMetroCandidates[0].station_code,
        destinationMetroCandidates[0].station_code,
        startLine,
        destinationLine
      );

      if (metroResult.found) {
        const orderedStations = metroResult.route.map((station) => ({
          name: station.station_name,
          latitude: Number(station.latitude),
          longitude: Number(station.longitude),
          line: station.line,
          coordinateAvailable:
            Number.isFinite(Number(station.latitude)) &&
            Number.isFinite(Number(station.longitude))
        }));
        const geometry = orderedStations
          .filter((station) => station.coordinateAvailable)
          .map((station) => ({
            lat: station.latitude,
            lon: station.longitude
          }));
        const metroLineNames = [
          ...new Set(metroResult.route.map((station) => station.line))
        ].join(" + ");
        const metroSegment = {
          mode: "METRO",
          routeName: metroLineNames,
          boarding: orderedStations[0].name,
          alighting: orderedStations[orderedStations.length - 1].name,
          stops: orderedStations,
          orderedStops: orderedStations.map((station) => station.name),
          distanceKm: metroResult.total_distance_km,
          estimatedDurationMinutes:
            Math.ceil(metroResult.estimated_travel_time_min),
          fare: null,
          co2Kg: Number(
            (metroResult.total_distance_km * 0.035).toFixed(3)
          ),
          crowd_assessment: null,
          geometryAvailable: geometry.length > 1,
          geometry,
          instructions: `Board the Metro at ${orderedStations[0].name} and follow ${metroLineNames} to ${orderedStations[orderedStations.length - 1].name}.`
        };
        const metroRoute = {
          category: "Best Balanced Route",
          criterion: "balanced",
          recommendationLabel: "Recommended",
          routeName: `Metro: ${orderedStations[0].name} → ${orderedStations[orderedStations.length - 1].name}`,
          fullName: metroSegment.instructions,
          from: orderedStations[0].name,
          to: orderedStations[orderedStations.length - 1].name,
          transfers: metroResult.transfers,
          stopCount: orderedStations.length,
          totalDistanceKm: metroResult.total_distance_km,
          totalEstimatedDurationMinutes:
            Math.ceil(metroResult.estimated_travel_time_min),
          fare: null,
          co2Kg: metroSegment.co2Kg,
          crowd_assessment: null,
          orderedStops: orderedStations.map((station) => station.name),
          stops: orderedStations.map((station) => ({
            name: station.name,
            latitude: station.latitude,
            longitude: station.longitude,
            coordinateAvailable: station.coordinateAvailable
          })),
          segments: [metroSegment],
          transferPoints: metroResult.route
            .filter((station) => station.connection_from_previous === "transfer")
            .map((station) => ({
              name: station.station_name,
              fromMode: "METRO",
              toMode: "METRO",
              coordinate: {
                lat: Number(station.latitude),
                lon: Number(station.longitude)
              }
            })),
          geometry,
          geometryAvailable: geometry.length > 1,
          geometryMode: "verified_metro_network",
          clearInstructions: [metroSegment.instructions],
          explanation:
            "Recommended because this is the verified Metro network route between the requested stations."
        };

        return res.json({
          success: true,
          from: requestedFrom,
          to: requestedTo,
          count: 1,
          routes: [metroRoute],
          categoriesAvailable: ["Best Balanced Route"],
          geometryDisclaimer:
            "Metro geometry uses the validated metro network connection coordinates.",
          liveDataDisclaimer:
            "Travel times and emissions are estimates; fares may be unavailable.",
          message:
            "One feasible verified Metro route is available from the current network dataset."
        });
      }
    } catch (error) {
      return res.status(404).json({
        success: false,
        message: error.message,
        routes: []
      });
    }
  }

  const from = resolveStop(requestedFrom);
  const to = resolveStop(requestedTo);
  if (!from || !to) {
    return res.status(404).json({
      success: false,
      message: "Please select two valid BMTC stops.",
      routes: []
    });
  }

  const originCoordinates =
    Number.isFinite(Number(req.query.originLat)) &&
    Number.isFinite(Number(req.query.originLon))
      ? {
          lat: Number(req.query.originLat),
          lon: Number(req.query.originLon)
        }
      : null;
  const destinationCoordinates =
    Number.isFinite(Number(req.query.destinationLat)) &&
    Number.isFinite(Number(req.query.destinationLon))
      ? {
          lat: Number(req.query.destinationLat),
          lon: Number(req.query.destinationLon)
        }
      : null;

  if (originCoordinates && destinationCoordinates) {
    try {
      const originMetro = findNearestMetroStation(
        originCoordinates.lat,
        originCoordinates.lon
      );
      const destinationMetro = findNearestMetroStation(
        destinationCoordinates.lat,
        destinationCoordinates.lon
      );

      if (
        originMetro &&
        destinationMetro &&
        originMetro.stationCode !== destinationMetro.stationCode
      ) {
        const metroResult = findMetroRoute(
          originMetro.stationCode,
          destinationMetro.stationCode,
          originMetro.line,
          destinationMetro.line
        );

        if (metroResult.found) {
          const originMetroBmtcStop =
            findNearestBmtcStop(
              originMetro.latitude,
              originMetro.longitude
            );
          let directBus = null;

          if (
            originMetroBmtcStop &&
            normalizeStop(from) !==
              normalizeStop(originMetroBmtcStop.name)
          ) {
            const occurrences =
              stopIndex.get(normalizeStop(from)) || [];
            for (const { route, position } of occurrences) {
              const transferIndex = route.stops.findIndex(
                (stopName, index) =>
                  index > position &&
                  normalizeStop(stopName) ===
                    normalizeStop(originMetroBmtcStop.name)
              );
              if (transferIndex >= 0) {
                directBus = {
                  routeName: route.routeName,
                  from,
                  to: route.stops[transferIndex],
                  stops: route.stops.slice(
                    position,
                    transferIndex + 1
                  ),
                  tripCount: route.tripCount
                };
                break;
              }
            }
          }

          const originStopCoordinate =
            getStopCoordinate(from);
          const segments = [];
          const orderedStops = [];
          const geometry = [];

          if (originStopCoordinate) {
            const walkingDistance = haversineDistance(
              originCoordinates.lat,
              originCoordinates.lon,
              originStopCoordinate.lat,
              originStopCoordinate.lon
            );
            segments.push({
              mode: "WALKING",
              routeName: "Walking to public transport",
              boarding: "Origin",
              alighting: from,
              stops: [
                { name: "Origin", coordinate: originCoordinates },
                { name: from, coordinate: originStopCoordinate }
              ],
              orderedStops: ["Origin", from],
              distanceKm: Number(walkingDistance.toFixed(2)),
              estimatedDurationMinutes: Math.max(
                1,
                Math.ceil((walkingDistance / 5) * 60)
              ),
              fare: 0,
              co2Kg: 0,
              crowd_assessment: null,
              geometryAvailable: false,
              geometry: [
                originCoordinates,
                originStopCoordinate
              ],
              instructions:
                `Walk approximately ${walkingDistance.toFixed(2)} km to BMTC stop ${from}. The walking line is approximate.`
            });
            orderedStops.push("Origin", from);
            geometry.push(originCoordinates, originStopCoordinate);
          }

          if (directBus) {
            const busDistance =
              calculateJourneyDistance(directBus.stops);
            const busDistanceKm =
              busDistance?.distanceKm ?? null;
            segments.push({
              mode: "BMTC",
              routeName: directBus.routeName,
              boarding: directBus.from,
              alighting: directBus.to,
              stops: directBus.stops.map((stopName) => ({
                name: stopName,
                coordinate: getStopCoordinate(stopName)
              })),
              orderedStops: directBus.stops,
              distanceKm: busDistanceKm,
              estimatedDurationMinutes:
                busDistanceKm != null
                  ? Math.max(
                      1,
                      Math.ceil(
                        ((busDistanceKm * 1.3) / 18) * 60
                      )
                    )
                  : null,
              fare: null,
              co2Kg:
                busDistanceKm != null
                  ? Number((busDistanceKm * 0.089).toFixed(3))
                  : null,
              crowd_assessment: null,
              geometryAvailable: false,
              geometry: directBus.stops
                .map((stopName) => getStopCoordinate(stopName))
                .filter(Boolean),
              instructions:
                `Board BMTC route ${directBus.routeName} at ${directBus.from}, remain on the ordered route, and alight at ${directBus.to}.`
            });
            orderedStops.push(...directBus.stops.slice(1));
            geometry.push(
              ...directBus.stops
                .map((stopName) => getStopCoordinate(stopName))
                .filter(Boolean)
            );
          }

          if (originMetroBmtcStop) {
            const transferCoordinate = {
              lat: originMetroBmtcStop.latitude,
              lon: originMetroBmtcStop.longitude
            };
            const metroCoordinate = {
              lat: originMetro.latitude,
              lon: originMetro.longitude
            };
            const transferWalkingDistance =
              haversineDistance(
                transferCoordinate.lat,
                transferCoordinate.lon,
                metroCoordinate.lat,
                metroCoordinate.lon
              );
            segments.push({
              mode: "WALKING",
              routeName: "Walking transfer to Metro",
              boarding: originMetroBmtcStop.name,
              alighting: originMetro.stationName,
              stops: [
                {
                  name: originMetroBmtcStop.name,
                  coordinate: transferCoordinate
                },
                {
                  name: originMetro.stationName,
                  coordinate: metroCoordinate
                }
              ],
              orderedStops: [
                originMetroBmtcStop.name,
                originMetro.stationName
              ],
              distanceKm: Number(transferWalkingDistance.toFixed(2)),
              estimatedDurationMinutes: Math.max(
                1,
                Math.ceil((transferWalkingDistance / 5) * 60)
              ),
              fare: 0,
              co2Kg: 0,
              crowd_assessment: null,
              geometryAvailable: false,
              geometry: [transferCoordinate, metroCoordinate],
              instructions:
                `Walk approximately ${transferWalkingDistance.toFixed(2)} km from BMTC stop ${originMetroBmtcStop.name} to Metro station ${originMetro.stationName}. The walking line is approximate.`
            });
            orderedStops.push(originMetro.stationName);
            geometry.push(transferCoordinate, metroCoordinate);
          }

          const metroStops = metroResult.route.map((station) => ({
            name: station.station_name,
            latitude: Number(station.latitude),
            longitude: Number(station.longitude),
            line: station.line,
            coordinateAvailable: true
          }));
          const metroGeometry = metroStops.map((station) => ({
            lat: station.latitude,
            lon: station.longitude
          }));
          const metroLineNames = [
            ...new Set(metroStops.map((station) => station.line))
          ].join(" + ");
          segments.push({
            mode: "METRO",
            routeName: metroLineNames,
            boarding: originMetro.stationName,
            alighting: destinationMetro.stationName,
            stops: metroStops,
            orderedStops: metroStops.map((station) => station.name),
            distanceKm: metroResult.total_distance_km,
            estimatedDurationMinutes: Math.ceil(
              metroResult.estimated_travel_time_min
            ),
            fare: null,
            co2Kg: Number(
              (metroResult.total_distance_km * 0.035).toFixed(3)
            ),
            crowd_assessment: null,
            geometryAvailable: true,
            geometry: metroGeometry,
            instructions:
              `Board the ${metroLineNames} at ${originMetro.stationName} and remain on it until ${destinationMetro.stationName}.`
          });
          orderedStops.push(...metroStops.map((station) => station.name));
          geometry.push(...metroGeometry);

          const destinationWalkingDistance =
            haversineDistance(
              destinationMetro.latitude,
              destinationMetro.longitude,
              destinationCoordinates.lat,
              destinationCoordinates.lon
            );
          segments.push({
            mode: "WALKING",
            routeName: "Walking to destination",
            boarding: destinationMetro.stationName,
            alighting: "Destination",
            stops: [
              {
                name: destinationMetro.stationName,
                coordinate: {
                  lat: destinationMetro.latitude,
                  lon: destinationMetro.longitude
                }
              },
              {
                name: "Destination",
                coordinate: destinationCoordinates
              }
            ],
            orderedStops: [
              destinationMetro.stationName,
              "Destination"
            ],
            distanceKm: Number(destinationWalkingDistance.toFixed(2)),
            estimatedDurationMinutes: Math.max(
              1,
              Math.ceil((destinationWalkingDistance / 5) * 60)
            ),
            fare: 0,
            co2Kg: 0,
            crowd_assessment: null,
            geometryAvailable: false,
            geometry: [
              {
                lat: destinationMetro.latitude,
                lon: destinationMetro.longitude
              },
              destinationCoordinates
            ],
            instructions:
              `Exit ${destinationMetro.stationName} and walk approximately ${destinationWalkingDistance.toFixed(2)} km to the destination. The walking line is approximate.`
          });
          orderedStops.push("Destination");
          geometry.push(destinationCoordinates);

          const totalDistanceKm = segments.reduce(
            (total, segment) =>
              total +
              (Number.isFinite(segment.distanceKm)
                ? segment.distanceKm
                : 0),
            0
          );
          const totalDurationMinutes = segments.reduce(
            (total, segment) =>
              total +
              (Number.isFinite(segment.estimatedDurationMinutes)
                ? segment.estimatedDurationMinutes
                : 0),
            0
          );
          const totalCo2Kg = Number(
            segments
              .reduce(
                (total, segment) =>
                  total +
                  (Number.isFinite(segment.co2Kg)
                    ? segment.co2Kg
                    : 0),
                0
              )
              .toFixed(3)
          );

          const combinedRoute = {
            category: "Best Balanced Route",
            criterion: "balanced",
            recommendationLabel: directBus
              ? "BMTC + Metro combination"
              : "Metro + walking combination",
            routeName: directBus
              ? `BMTC + Metro: ${from} → ${originMetro.stationName} → ${destinationMetro.stationName}`
              : `Metro + walking: ${originMetro.stationName} → ${destinationMetro.stationName}`,
            fullName: directBus
              ? `Combined BMTC, walking and Metro journey to ${to}`
              : `Combined walking and Metro journey to ${to}`,
            from,
            to,
            transfers: segments.filter(
              (segment) => segment.mode === "METRO" ||
                segment.mode === "WALKING"
            ).length - 1,
            stopCount: orderedStops.length,
            totalDistanceKm: Number(totalDistanceKm.toFixed(2)),
            totalEstimatedDurationMinutes: totalDurationMinutes,
            fare: null,
            co2Kg: totalCo2Kg,
            crowd_assessment: null,
            origin: {
              name: from,
              coordinates: originCoordinates
            },
            destination: {
              name: to,
              coordinates: destinationCoordinates
            },
            orderedStops,
            stops: orderedStops.map((stopName) => {
              if (stopName === "Origin") {
                return {
                  name: stopName,
                  latitude: originCoordinates.lat,
                  longitude: originCoordinates.lon,
                  coordinateAvailable: true
                };
              }
              if (stopName === "Destination") {
                return {
                  name: stopName,
                  latitude: destinationCoordinates.lat,
                  longitude: destinationCoordinates.lon,
                  coordinateAvailable: true
                };
              }
              const coordinate =
                getStopCoordinate(stopName) ||
                metroStops.find(
                  (station) => station.name === stopName
                );
              return {
                name: stopName,
                latitude:
                  coordinate?.lat ?? coordinate?.latitude ?? null,
                longitude:
                  coordinate?.lon ?? coordinate?.longitude ?? null,
                coordinateAvailable:
                  Number.isFinite(
                    coordinate?.lat ?? coordinate?.latitude
                  ) &&
                  Number.isFinite(
                    coordinate?.lon ?? coordinate?.longitude
                  )
              };
            }),
            segments,
            transferPoints: [
              {
                name: originMetro.stationName,
                fromMode: directBus ? "BMTC" : "WALKING",
                toMode: "METRO",
                coordinate: {
                  lat: originMetro.latitude,
                  lon: originMetro.longitude
                }
              }
            ],
            geometry,
            geometryAvailable: geometry.length > 1,
            geometryMode: directBus
              ? "verified_metro_and_bmtc_connections_with_approximate_walking"
              : "verified_metro_connections_with_approximate_walking",
            clearInstructions: segments.map(
              (segment) => segment.instructions
            ),
            explanation: directBus
              ? "This combination uses a verified BMTC connection, the verified Metro network, and clearly marked approximate walking connections."
              : "This combination uses the verified Metro network and clearly marked approximate walking connections."
          };

          return res.json({
            success: true,
            from,
            to,
            count: 1,
            routes: [combinedRoute],
            categoriesAvailable: [
              "Best Balanced Route"
            ],
            geometryDisclaimer:
              "BMTC and Metro stop sequences use validated network coordinates. Walking connections are approximate and dashed.",
            liveDataDisclaimer:
              "Travel times and emissions are estimates; live arrival times and fares may be unavailable.",
            message:
              "One feasible combined public-transport route is available from the current datasets."
          });
        }
      }
    } catch (error) {
      console.error(
        "Fast combined route generation error:",
        error.message
      );
    }
  }

  const journeyCacheKey = `${normalizeStop(from)}|${normalizeStop(to)}`;
  let journeys;
  if (bmtcJourneyCache.has(journeyCacheKey)) {
    journeys = bmtcJourneyCache.get(journeyCacheKey);
  } else {
    journeys = findJourneys(from, to).slice(0, 25);
    bmtcJourneyCache.set(
      journeyCacheKey,
      journeys
    );
  }
  if (!journeys.length) {
    return res.json({
      success: true,
      from,
      to,
      routes: [],
      message: "No verified BMTC journey was found between these stops."
    });
  }

  const enriched = journeys.map((journey) =>
    enrichJourney(journey, originCoordinates, destinationCoordinates)
  );

  if (originCoordinates && destinationCoordinates) {
    try {
      const originMetro = findNearestMetroStation(
        originCoordinates.lat,
        originCoordinates.lon
      );
      const destinationMetro = findNearestMetroStation(
        destinationCoordinates.lat,
        destinationCoordinates.lon
      );
      if (
        originMetro &&
        destinationMetro &&
        originMetro.stationCode !== destinationMetro.stationCode
      ) {
        const metroResult = findMetroRoute(
          originMetro.stationCode,
          destinationMetro.stationCode,
          originMetro.line,
          destinationMetro.line
        );

        if (metroResult.found) {
          const originMetroBmtcStop = findNearestBmtcStop(
            originMetro.latitude,
            originMetro.longitude
          );
          const transferStopName =
            originMetroBmtcStop?.name || from;

          let transferBusJourney = null;
          if (
            normalizeStop(from) !==
            normalizeStop(transferStopName)
          ) {
            const transferJourneys =
              findJourneys(from, transferStopName).slice(0, 1);
            transferBusJourney = transferJourneys[0] || null;
          }

          const metroStops = metroResult.route.map((station) => ({
            name: station.station_name,
            latitude: Number(station.latitude),
            longitude: Number(station.longitude),
            line: station.line,
            coordinateAvailable:
              Number.isFinite(Number(station.latitude)) &&
              Number.isFinite(Number(station.longitude))
          }));
          const metroGeometry = metroStops
            .filter((station) => station.coordinateAvailable)
            .map((station) => ({
              lat: station.latitude,
              lon: station.longitude
            }));
          const metroLineNames = [
            ...new Set(metroStops.map((station) => station.line))
          ].join(" + ");

          const segments = [];
          const orderedStops = [];
          const geometry = [];

          const firstBusStopCoordinate =
            getStopCoordinate(from);
          if (firstBusStopCoordinate) {
            const walkingDistanceKm = haversineDistance(
              originCoordinates.lat,
              originCoordinates.lon,
              firstBusStopCoordinate.lat,
              firstBusStopCoordinate.lon
            );
            segments.push({
              mode: "WALKING",
              routeName: "Walking to BMTC",
              boarding: "Origin",
              alighting: from,
              stops: [
                { name: "Origin", coordinate: originCoordinates },
                { name: from, coordinate: firstBusStopCoordinate }
              ],
              orderedStops: ["Origin", from],
              distanceKm: Number(walkingDistanceKm.toFixed(2)),
              estimatedDurationMinutes: Math.max(
                1,
                Math.ceil((walkingDistanceKm / 5) * 60)
              ),
              fare: 0,
              co2Kg: 0,
              crowd_assessment: null,
              geometryAvailable: false,
              geometry: [originCoordinates, firstBusStopCoordinate],
              instructions: `Walk approximately ${walkingDistanceKm.toFixed(2)} km from the origin to BMTC stop ${from}. Walking geometry is approximate.`
            });
            orderedStops.push("Origin", from);
            geometry.push(originCoordinates, firstBusStopCoordinate);
          }

          if (transferBusJourney) {
            segments.push({
              mode: "BMTC",
              routeName: transferBusJourney.routeName,
              boarding: transferBusJourney.from,
              alighting: transferBusJourney.to,
              stops: transferBusJourney.stops.map((stopName) => ({
                name: stopName,
                coordinate: getStopCoordinate(stopName)
              })),
              orderedStops: transferBusJourney.stops,
              distanceKm: transferBusJourney.distanceKm,
              estimatedDurationMinutes:
                transferBusJourney.estimatedTravelTimeMinutes,
              fare: null,
              co2Kg:
                transferBusJourney.distanceKm != null
                  ? Number(
                      (transferBusJourney.distanceKm * 0.089).toFixed(3)
                    )
                  : null,
              crowd_assessment: null,
              geometryAvailable: false,
              geometry: transferBusJourney.stops
                .map((stopName) => getStopCoordinate(stopName))
                .filter(Boolean),
              instructions: `Board BMTC route ${transferBusJourney.routeName} at ${transferBusJourney.from}, remain on the ordered route, and alight at ${transferBusJourney.to}.`
            });
            orderedStops.push(...transferBusJourney.stops.slice(1));
            geometry.push(
              ...transferBusJourney.stops
                .map((stopName) => getStopCoordinate(stopName))
                .filter(Boolean)
            );
          }

          if (originMetroBmtcStop) {
            const transferBmtcCoordinate = {
              lat: originMetroBmtcStop.latitude,
              lon: originMetroBmtcStop.longitude
            };
            const originMetroCoordinate = {
              lat: originMetro.latitude,
              lon: originMetro.longitude
            };
            const transferWalkingDistanceKm = haversineDistance(
              transferBmtcCoordinate.lat,
              transferBmtcCoordinate.lon,
              originMetroCoordinate.lat,
              originMetroCoordinate.lon
            );
            segments.push({
              mode: "WALKING",
              routeName: "Walking transfer",
              boarding: originMetroBmtcStop.name,
              alighting: originMetro.stationName,
              stops: [
                {
                  name: originMetroBmtcStop.name,
                  coordinate: transferBmtcCoordinate
                },
                {
                  name: originMetro.stationName,
                  coordinate: originMetroCoordinate
                }
              ],
              orderedStops: [
                originMetroBmtcStop.name,
                originMetro.stationName
              ],
              distanceKm: Number(transferWalkingDistanceKm.toFixed(2)),
              estimatedDurationMinutes: Math.max(
                1,
                Math.ceil((transferWalkingDistanceKm / 5) * 60)
              ),
              fare: 0,
              co2Kg: 0,
              crowd_assessment: null,
              geometryAvailable: false,
              geometry: [transferBmtcCoordinate, originMetroCoordinate],
              instructions: `Transfer at ${originMetro.stationName}: walk approximately ${transferWalkingDistanceKm.toFixed(2)} km from BMTC stop ${originMetroBmtcStop.name} to the Metro entrance. This walking connection is approximate.`
            });
            orderedStops.push(originMetro.stationName);
            geometry.push(transferBmtcCoordinate, originMetroCoordinate);
          }

          const metroLineNamesLabel =
            metroLineNames || "Metro";
          segments.push({
            mode: "METRO",
            routeName: metroLineNamesLabel,
            boarding: originMetro.stationName,
            alighting: destinationMetro.stationName,
            stops: metroStops,
            orderedStops: metroStops.map((station) => station.name),
            distanceKm: metroResult.total_distance_km,
            estimatedDurationMinutes: Math.ceil(
              metroResult.estimated_travel_time_min
            ),
            fare: null,
            co2Kg: Number(
              (metroResult.total_distance_km * 0.035).toFixed(3)
            ),
            crowd_assessment: null,
            geometryAvailable: metroGeometry.length > 1,
            geometry: metroGeometry,
            instructions: `Board the ${metroLineNamesLabel} at ${originMetro.stationName} and remain on the verified Metro route until ${destinationMetro.stationName}.`
          });
          orderedStops.push(...metroStops.map((station) => station.name));
          geometry.push(...metroGeometry);

          const destinationWalkingDistanceKm =
            destinationMetro.distanceKm;
          segments.push({
            mode: "WALKING",
            routeName: "Walking to destination",
            boarding: destinationMetro.stationName,
            alighting: "Destination",
            stops: [
              {
                name: destinationMetro.stationName,
                coordinate: {
                  lat: destinationMetro.latitude,
                  lon: destinationMetro.longitude
                }
              },
              { name: "Destination", coordinate: destinationCoordinates }
            ],
            orderedStops: [
              destinationMetro.stationName,
              "Destination"
            ],
            distanceKm: Number(destinationWalkingDistanceKm.toFixed(2)),
            estimatedDurationMinutes: Math.max(
              1,
              Math.ceil((destinationWalkingDistanceKm / 5) * 60)
            ),
            fare: 0,
            co2Kg: 0,
            crowd_assessment: null,
            geometryAvailable: false,
            geometry: [
              {
                lat: destinationMetro.latitude,
                lon: destinationMetro.longitude
              },
              destinationCoordinates
            ],
            instructions: `Exit ${destinationMetro.stationName} and walk approximately ${destinationWalkingDistanceKm.toFixed(2)} km to the destination. Walking geometry is approximate.`
          });
          orderedStops.push("Destination");
          geometry.push(destinationCoordinates);

          const totalDistanceKm = segments.reduce(
            (total, segment) =>
              total +
              (Number.isFinite(segment.distanceKm)
                ? segment.distanceKm
                : 0),
            0
          );
          const totalDurationMinutes = segments.reduce(
            (total, segment) =>
              total +
              (Number.isFinite(segment.estimatedDurationMinutes)
                ? segment.estimatedDurationMinutes
                : 0),
            0
          );
          const totalCo2Kg = Number(
            segments
              .reduce(
                (total, segment) =>
                  total +
                  (Number.isFinite(segment.co2Kg)
                    ? segment.co2Kg
                    : 0),
                0
              )
              .toFixed(3)
          );

          enriched.push({
            category: null,
            criterion: "balanced",
            recommendationLabel: "BMTC + Metro combination",
            routeName:
              `BMTC + Metro: ${from} → ${originMetro.stationName} → ${destinationMetro.stationName} → Destination`,
            fullName:
              `BMTC, walking and Metro route from ${from} to the destination`,
            from,
            to,
            transfers: segments.filter(
              (segment) => segment.mode === "BMTC"
            ).length +
              segments.filter(
                (segment) => segment.mode === "METRO"
              ).length,
            stopCount: orderedStops.length,
            totalDistanceKm: Number(totalDistanceKm.toFixed(2)),
            totalEstimatedDurationMinutes: totalDurationMinutes,
            fare: null,
            co2Kg: totalCo2Kg,
            crowd_assessment: null,
            origin: {
              name: "Origin",
              coordinates: originCoordinates
            },
            destination: {
              name: "Destination",
              coordinates: destinationCoordinates
            },
            orderedStops,
            stops: orderedStops.map((stopName) => {
              const coordinate =
                stopName === "Origin"
                  ? originCoordinates
                  : stopName === "Destination"
                    ? destinationCoordinates
                    : getStopCoordinate(stopName) ||
                      metroStops.find(
                        (station) => station.name === stopName
                      );
              return {
                name: stopName,
                latitude: coordinate?.lat ?? coordinate?.latitude ?? null,
                longitude: coordinate?.lon ?? coordinate?.longitude ?? null,
                coordinateAvailable:
                  Number.isFinite(
                    coordinate?.lat ?? coordinate?.latitude
                  ) &&
                  Number.isFinite(
                    coordinate?.lon ?? coordinate?.longitude
                  )
              };
            }),
            segments,
            transferPoints: [
              {
                name: originMetro.stationName,
                fromMode: "BMTC",
                toMode: "METRO",
                coordinate: {
                  lat: originMetro.latitude,
                  lon: originMetro.longitude
                }
              }
            ],
            geometry,
            geometryAvailable: geometry.length > 1,
            geometryMode: "verified_metro_and_bmtc_connections",
            clearInstructions: segments.map(
              (segment) => segment.instructions
            ),
            explanation:
              "This route combines verified BMTC and Metro network connections with clearly marked approximate walking connections."
          });
        }
      }
    } catch (error) {
      console.error("Combined route generation error:", error.message);
    }
  }

  const categories = [
    {
      title: "Best Balanced Route",
      criterion: "balanced",
      label: "Recommended",
      getIndex: (route) => {
        const distance =
          route.totalDistanceKm != null
            ? route.totalDistanceKm
            : Number.MAX_SAFE_INTEGER;
        const duration =
          route.totalEstimatedDurationMinutes != null
            ? route.totalEstimatedDurationMinutes
            : Number.MAX_SAFE_INTEGER;
        const emissions =
          Number.isFinite(route.co2Kg)
            ? route.co2Kg
            : Number.MAX_SAFE_INTEGER;
        const crowdPenalty =
          route.crowd_assessment &&
          route.crowd_assessment.crowd_level === "HIGH"
            ? 20
            : route.crowd_assessment &&
              route.crowd_assessment.crowd_level === "MEDIUM"
              ? 10
              : 0;
        return distance * 0.25 + duration * 0.35 +
          emissions * 0.25 + route.transfers * 10 + crowdPenalty * 0.15;
      }
    },
    {
      title: "Shortest Route",
      criterion: "shortest",
      label: "Lowest distance",
      getIndex: (route) => route.totalDistanceKm ?? Number.MAX_SAFE_INTEGER
    },
    {
      title: "Fastest Route",
      criterion: "fastest",
      label: "Lowest travel time",
      getIndex: (route) =>
        route.totalEstimatedDurationMinutes ??
        Number.MAX_SAFE_INTEGER
    },
    {
      title: "Cheapest Route",
      criterion: "cheapest",
      label: "Lowest estimated fare",
      getIndex: (route) =>
        route.fare != null
          ? route.fare
          : route.transfers
    },
    {
      title: "Greenest Route",
      criterion: "greenest",
      label: "Lowest emissions",
      getIndex: (route) => route.co2Kg ?? Number.MAX_SAFE_INTEGER
    }
  ];

  const uniqueRouteCount = new Set(
    enriched.map((route) => route.orderedStops.join("|"))
  ).size;
  const recommendations = [];
  for (const category of categories) {
    if (recommendations.length >= uniqueRouteCount) break;
    const sorted = [...enriched]
      .filter(
        (route) =>
          !recommendations.some(
            (item) =>
              item.orderedStops.join("|") ===
              route.orderedStops.join("|")
          )
      )
      .sort((a, b) => category.getIndex(a) - category.getIndex(b));
    const selected = sorted[0];
    if (!selected) continue;
    recommendations.push({
      ...selected,
      category: category.title,
      criterion: category.criterion,
      recommendationLabel: category.label,
      explanation: category.criterion === "balanced"
        ? "Recommended for a practical trade-off between distance, estimated travel time, transfers and CO2 emissions."
        : `${category.label} based on the calculated route metrics.`
    });
  }

  const crowdAssessmentCache = new Map();
  for (const route of recommendations) {
    const crowdKey = route.orderedStops.join("|");
    if (plannerCrowdCache.has(crowdKey)) {
      route.crowd_assessment = plannerCrowdCache.get(crowdKey);
    } else if (crowdAssessmentCache.has(crowdKey)) {
      route.crowd_assessment = crowdAssessmentCache.get(crowdKey);
    } else {
    if (crowdAnalyzer) {
      try {
        route.crowd_assessment = crowdAnalyzer.assessRoute(route);
      } catch (error) {
        route.crowd_assessment =
          unavailableAssessment(route, error.message);
      }
    } else {
      route.crowd_assessment = {
        status: "unavailable",
        crowd_level: null,
        coverage_percentage: 0,
        matched_demand_stops: 0,
        total_route_stops: route.orderedStops.length,
        reason:
          crowdAnalyzerError ||
          "BMTC crowd data is not available."
      };
    }
      crowdAssessmentCache.set(crowdKey, route.crowd_assessment);
      plannerCrowdCache.set(crowdKey, route.crowd_assessment);
    }
    for (const segment of route.segments || []) {
      if (segment.mode === "BMTC") {
        segment.crowd_assessment = route.crowd_assessment;
      }
    }
  }

  res.json({
    success: true,
    from,
    to,
    count: recommendations.length,
    routes: recommendations,
    categoriesAvailable: recommendations.map((route) => route.category),
    geometryDisclaimer:
      "Bus and Metro geometry is shown only from validated network coordinates. Walking and unavailable road/track geometry are approximate and are never represented as verified road routing.",
    liveDataDisclaimer:
      "Distances and times are estimates; fares and live crowd measurements may be unavailable.",
    message:
      recommendations.length === 5
        ? "Five feasible route recommendations are available."
        : `${recommendations.length} feasible route recommendation(s) are available from the current dataset.`
  });
});

// --------------------------------------------------
// START SERVER AFTER BOTH FILES ARE LOADED
// --------------------------------------------------

async function startServer() {
  try {
    await loadStopCoordinates();
    await loadRouteData();

    try {
      crowdAnalyzer = await loadBmtcCrowdData();
      console.log(
        "BMTC crowd analysis loaded:",
        crowdAnalyzer.getStats()
      );
    } catch (error) {
      crowdAnalyzerError = error.message;
      console.error(
        "BMTC crowd analysis unavailable; route planning will continue:",
        error.message
      );
    }

    app.listen(PORT, () => {
      console.log(`Backend running at http://localhost:${PORT}`);
      console.log(`Route dataset: ${DATA_FILE}`);
      console.log(`Coordinate dataset: ${STOPS_FILE}`);
    });
  } catch (error) {
    console.error("Failed to load BMTC data:", error.message);
    process.exit(1);
  }
}

startServer();
