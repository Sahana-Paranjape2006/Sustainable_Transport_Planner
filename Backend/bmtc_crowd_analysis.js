
const fs = require("fs");
const path = require("path");
const csv = require("csv-parser");

const PROJECT_ROOT = path.resolve(__dirname, "..");

const DATA_ROOT = path.join(
  PROJECT_ROOT,
  "data",
  "Processed",
  "crowd",
  "bmtc"
);

const GTFS_ROOT = path.join(
  DATA_ROOT,
  "raw",
  "bmtc-gtfs-main",
  "gtfs",
  "bmtc"
);

const PLATFORM_ROOT = path.join(
  DATA_ROOT,
  "raw",
  "bmtc-gtfs-main",
  "raw",
  "platforms"
);

const DEMAND_FILE = path.join(
  DATA_ROOT,
  "processed",
  "bmtc_terminal_passenger_demand.csv"
);

const MAPPING_FILE = path.join(
  DATA_ROOT,
  "processed",
  "bmtc_terminal_gtfs_mapping.csv"
);

const SYNTHETIC_DEMAND_FILE = path.join(
  DATA_ROOT,
  "processed",
  "bmtc_synthetic_passenger_demand_50000.csv"
);

const METRIC = "normalized_historical_passenger_demand_index";
const SYNTHETIC_METRIC = "synthetic_average_occupancy_percentage";

const SOURCE_YEAR = 2016;

const LEVEL_THRESHOLDS = {
  low: 33.33,
  high: 66.67
};

const SYNTHETIC_LEVEL_THRESHOLDS = {
  low: 33.33,
  high: 66.67
};

function readCsv(filePath) {
  return new Promise((resolve, reject) => {
    const rows = [];

    fs.createReadStream(filePath)
      .pipe(csv())
      .on("data", (row) => rows.push(row))
      .on("end", () => resolve(rows))
      .on("error", reject);
  });
}

function normalizeStopName(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function round(value) {
  return Number(value.toFixed(2));
}

function crowdLevel(index) {
  if (index < LEVEL_THRESHOLDS.low) return "LOW";
  if (index < LEVEL_THRESHOLDS.high) return "MEDIUM";
  return "HIGH";
}

function syntheticCrowdLevel(occupancy) {
  if (occupancy < SYNTHETIC_LEVEL_THRESHOLDS.low) {
    return "LOW";
  }

  if (occupancy < SYNTHETIC_LEVEL_THRESHOLDS.high) {
    return "MEDIUM";
  }

  return "HIGH";
}

function buildSyntheticDemandIndex(rows) {
  const routeStopTotals = new Map();
  const routeTotals = new Map();

  let validRecords = 0;

  for (const row of rows) {
    const routeId = String(row.Route_ID || "").trim();
    const stopId = String(row.Stop_ID || "").trim();
    const occupancy = Number(row.Occupancy_Percentage);

    if (
      !routeId ||
      !stopId ||
      !Number.isFinite(occupancy) ||
      occupancy < 0 ||
      occupancy > 100
    ) {
      continue;
    }

    validRecords += 1;

    const routeStopKey = `${routeId}::${stopId}`;

    const stopTotal = routeStopTotals.get(routeStopKey) || {
      routeId,
      stopId,
      occupancyTotal: 0,
      observations: 0
    };

    stopTotal.occupancyTotal += occupancy;
    stopTotal.observations += 1;

    routeStopTotals.set(routeStopKey, stopTotal);

    const routeTotal = routeTotals.get(routeId) || {
      routeId,
      occupancyTotal: 0,
      observations: 0
    };

    routeTotal.occupancyTotal += occupancy;
    routeTotal.observations += 1;

    routeTotals.set(routeId, routeTotal);
  }

  if (validRecords === 0) {
    throw new Error(
      "No valid records were found in the synthetic BMTC passenger-demand dataset."
    );
  }

  const routeStopDemand = new Map();

  for (const [key, total] of routeStopTotals) {
    const averageOccupancy = round(
      total.occupancyTotal / total.observations
    );

    routeStopDemand.set(key, {
      route_id: total.routeId,
      stop_id: total.stopId,
      average_occupancy: averageOccupancy,
      observations: total.observations,
      crowd_level: syntheticCrowdLevel(averageOccupancy)
    });
  }

  const routeDemand = new Map();

  for (const [routeId, total] of routeTotals) {
    const averageOccupancy = round(
      total.occupancyTotal / total.observations
    );

    routeDemand.set(routeId, {
      route_id: routeId,
      average_occupancy: averageOccupancy,
      observations: total.observations,
      crowd_level: syntheticCrowdLevel(averageOccupancy)
    });
  }

  return {
    routeStopDemand,
    routeDemand,
    validRecords,
    routeStopCount: routeStopDemand.size,
    routeCount: routeDemand.size
  };
}

function calculateDemandIndices(records) {
  if (!Array.isArray(records) || records.length !== 6) {
    throw new Error(
      "The historical index requires all six CMP bus-terminal records."
    );
  }

  const values = records.map((record) => {
    const value = Number(record.Daily_Total_Passengers);

    if (!Number.isFinite(value) || value < 0) {
      throw new Error(
        `Invalid daily passenger total for ${record.Terminal_Name}.`
      );
    }

    return {
      name: record.Terminal_Name,
      value
    };
  });

  return new Map(
    values.map(({ name, value }) => {
      const lowerCount = values.filter(
        (item) => item.value < value
      ).length;

      const tiedCount = values.filter(
        (item) => item.value === value
      ).length;

      const midrank = lowerCount + (tiedCount + 1) / 2;

      const index = round(
        (100 * (midrank - 1)) / (values.length - 1)
      );

      return [
        name,
        {
          value,
          index,
          level: crowdLevel(index)
        }
      ];
    })
  );
}

function unavailableAssessment(journey, reason) {
  const stops = Array.isArray(journey?.stops)
    ? journey.stops
    : [];

  return {
    status: "unavailable",
    metric: METRIC,
    metric_description:
      "Relative historical passenger-demand rank among six CMP bus terminals; not occupancy or capacity utilization.",
    source_year: SOURCE_YEAR,
    source_measure: "Daily_Total_Passengers",
    crowd_level: null,
    crowd_percentage: null,
    matched_demand_stops: 0,
    total_route_stops: stops.length,
    coverage_percentage: 0,
    stop_assessments: stops.map((stopName) => ({
      stop_name: stopName,
      status: "unavailable",
      crowd_level: null,
      crowd_percentage: null,
      reason
    })),
    segment_assessment_status: "unavailable",
    segment_assessment_reason:
      "Passenger-demand observations are not available for this journey.",
    reason
  };
}

function createStationGroup(stationKey, seedIds, stopsById) {
  const seedStopIds = seedIds.map(String);
  const stopIds = new Set();
  const rootIds = new Set();
  const stopNames = new Set();

  for (const seedId of seedStopIds) {
    const seedStop = stopsById.get(seedId);

    if (seedStop) {
      stopIds.add(seedId);

      if (seedStop.stop_name) {
        stopNames.add(normalizeStopName(seedStop.stop_name));
      }
    }

    const stationId = `${seedId}_ST`;
    const stationStop = stopsById.get(stationId);

    if (
      seedStop &&
      stationStop &&
      normalizeStopName(seedStop.stop_name) ===
        normalizeStopName(stationStop.stop_name)
    ) {
      rootIds.add(stationId);
      stopIds.add(stationId);

      if (stationStop.stop_name) {
        stopNames.add(normalizeStopName(stationStop.stop_name));
      }
    }
  }

  for (const stop of stopsById.values()) {
    if (rootIds.has(String(stop.parent_station || ""))) {
      stopIds.add(String(stop.stop_id));
    }
  }

  if (stopIds.size === 0 || stopNames.size === 0) {
    throw new Error(
      `No GTFS stops could be resolved for platform station '${stationKey}'.`
    );
  }

  return {
    stationKey,
    seedStopIds,
    stopIds,
    stopNames
  };
}

async function loadBmtcCrowdData() {
  const [
    demandRows,
    mappingRows,
    stopRows,
    routeRows,
    tripRows,
    syntheticRows
  ] = await Promise.all([
    readCsv(DEMAND_FILE),
    readCsv(MAPPING_FILE),
    readCsv(path.join(GTFS_ROOT, "stops.txt")),
    readCsv(path.join(GTFS_ROOT, "routes.txt")),
    readCsv(path.join(GTFS_ROOT, "trips.txt")),
    readCsv(SYNTHETIC_DEMAND_FILE)
  ]);

  const syntheticIndex = buildSyntheticDemandIndex(syntheticRows);

  const platformStations = JSON.parse(
    fs.readFileSync(
      path.join(PLATFORM_ROOT, "stations.json"),
      "utf8"
    )
  );

  const stopTimesFile = path.join(
    GTFS_ROOT,
    "stop_times.txt"
  );

  const busTerminalRows = demandRows.filter(
    (row) => row.Facility_Type === "Bus terminal"
  );

  const demandIndices = calculateDemandIndices(busTerminalRows);

  const demandByName = new Map(
    busTerminalRows.map((row) => [
      row.Terminal_Name,
      row
    ])
  );

  const mappingByName = new Map();

  for (const row of mappingRows) {
    if (mappingByName.has(row.terminal_name)) {
      throw new Error(
        `Duplicate terminal mapping for '${row.terminal_name}'.`
      );
    }

    mappingByName.set(row.terminal_name, row);
  }

  if (mappingByName.size !== demandRows.length) {
    throw new Error(
      "The terminal crosswalk must contain one entry for every CMP facility."
    );
  }

  const stopsById = new Map(
    stopRows.map((row) => [
      String(row.stop_id),
      row
    ])
  );

  const knownRouteIds = new Set(
    routeRows
      .map((route) => String(route.route_id || "").trim())
      .filter(Boolean)
  );

  const routesByShortName = new Map();
  const ambiguousRouteNames = new Set();

  for (const route of routeRows) {
    const shortName = String(
      route.route_short_name || ""
    ).trim();

    const routeId = String(
      route.route_id || ""
    ).trim();

    if (!shortName || !routeId) continue;

    if (
      routesByShortName.has(shortName) &&
      routesByShortName.get(shortName) !== routeId
    ) {
      routesByShortName.delete(shortName);
      ambiguousRouteNames.add(shortName);
    } else if (!ambiguousRouteNames.has(shortName)) {
      routesByShortName.set(shortName, routeId);
    }
  }

  const stationGroups = new Map();

  for (const row of mappingRows) {
    if (row.mapping_status !== "mapped") continue;

    const demand = demandByName.get(row.terminal_name);

    const stationKey = String(
      row.gtfs_station_key || ""
    ).trim();

    if (
      !demand ||
      demand.Facility_Type !== "Bus terminal" ||
      !Object.prototype.hasOwnProperty.call(
        platformStations,
        stationKey
      )
    ) {
      throw new Error(
        `Invalid CMP-to-GTFS mapping for '${row.terminal_name}'.`
      );
    }

    const group = createStationGroup(
      stationKey,
      platformStations[stationKey].seed_ids,
      stopsById
    );

    const score = demandIndices.get(row.terminal_name);

    stationGroups.set(stationKey, {
      ...group,
      terminalName: row.terminal_name,
      index: score.index,
      level: score.level,
      dailyPassengers: score.value
    });
  }

  const groupsByStopId = new Map();
  const stopIdsByName = new Map();

  for (const group of stationGroups.values()) {
    for (const stopId of group.stopIds) {
      const groups = groupsByStopId.get(stopId) || [];

      groups.push(group);

      groupsByStopId.set(stopId, groups);
    }
  }

  for (const stop of stopsById.values()) {
    const normalizedName = normalizeStopName(
      stop.stop_name
    );

    if (!normalizedName) continue;

    const stopIds = stopIdsByName.get(normalizedName) || new Set();

    stopIds.add(String(stop.stop_id));

    stopIdsByName.set(normalizedName, stopIds);
  }

  const tripById = new Map();
  const ambiguousTripIds = new Set();

  for (const trip of tripRows) {
    const tripId = String(trip.trip_id || "").trim();
    const routeId = String(trip.route_id || "").trim();

    if (!tripId || !routeId || !knownRouteIds.has(routeId)) {
      continue;
    }

    if (tripById.has(tripId)) {
      tripById.delete(tripId);
      ambiguousTripIds.add(tripId);
      continue;
    }

    if (!ambiguousTripIds.has(tripId)) {
      tripById.set(tripId, {
        tripId,
        routeId
      });
    }
  }

  const stopTimesByTrip = new Map();
  const invalidTripIds = new Set();

  await new Promise((resolve, reject) => {
    fs.createReadStream(stopTimesFile)
      .pipe(csv())
      .on("data", (row) => {
        const tripId = String(row.trip_id || "");

        if (!tripById.has(tripId)) return;

        const sequence = Number(row.stop_sequence);
        const stopId = String(row.stop_id || "");

        if (
          !Number.isInteger(sequence) ||
          !stopId ||
          !stopsById.has(stopId)
        ) {
          invalidTripIds.add(tripId);
          return;
        }

        const stopTimes = stopTimesByTrip.get(tripId) || [];

        stopTimes.push({
          sequence,
          stopId
        });

        stopTimesByTrip.set(tripId, stopTimes);
      })
      .on("end", resolve)
      .on("error", reject);
  });

  const tripsByRouteId = new Map();
  const routeIdsWithTerminalDemand = new Set();

  for (const trip of tripById.values()) {
    if (invalidTripIds.has(trip.tripId)) continue;

    const stopTimes = stopTimesByTrip.get(trip.tripId) || [];

    if (!stopTimes.length) continue;

    stopTimes.sort(
      (first, second) => first.sequence - second.sequence
    );

    if (
      stopTimes.some(
        (stopTime, index) =>
          index > 0 &&
          stopTime.sequence === stopTimes[index - 1].sequence
      )
    ) {
      continue;
    }

    const orderedStopIds = stopTimes.map(
      (stopTime) => stopTime.stopId
    );

    const routeTrips = tripsByRouteId.get(trip.routeId) || [];

    routeTrips.push({
      tripId: trip.tripId,
      routeId: trip.routeId,
      stopIds: orderedStopIds
    });

    tripsByRouteId.set(trip.routeId, routeTrips);

    if (
      orderedStopIds.some(
        (stopId) => groupsByStopId.has(stopId)
      )
    ) {
      routeIdsWithTerminalDemand.add(trip.routeId);
    }
  }

  const scheduledTripCache = new Map();

function matchScheduledTrip(legStops, routeId) {
  const cacheKey = `${routeId}|${legStops
    .map(normalizeStopName)
    .join("|")}`;
  if (scheduledTripCache.has(cacheKey)) {
    return scheduledTripCache.get(cacheKey);
  }

  const allowedStopIds = legStops.map(
    (stopName) =>
      stopIdsByName.get(normalizeStopName(stopName))
  );

  if (
    allowedStopIds.some(
      (stopIds) => !stopIds || stopIds.size === 0
    )
  ) {
    return {
      status: "unavailable",
      reason:
        "One or more proposed stop names cannot be mapped to GTFS stops."
    };
  }

  const matches = [];
  const routeTrips = tripsByRouteId.get(routeId) || [];

  for (const trip of routeTrips) {
    for (
      let start = 0;
      start <= trip.stopIds.length - allowedStopIds.length;
      start += 1
    ) {
      const sequenceMatches = allowedStopIds.every(
        (stopIds, index) =>
          stopIds.has(trip.stopIds[start + index])
      );

      if (sequenceMatches) {
        matches.push({
          trip,
          start
        });
      }
    }
  }

  if (matches.length === 0) {
    const result = {
      status: "unavailable",
      reason:
        "No scheduled GTFS trip matches the proposed ordered stop sequence."
    };
    scheduledTripCache.set(cacheKey, result);
    return result;
  }

  // Treat trips with the same complete stop sequence and
  // matching starting position as one journey pattern.
  const distinctPatterns = new Map();

  for (const match of matches) {
    const patternKey = JSON.stringify({
      start: match.start,
      stopIds: match.trip.stopIds
    });

    if (!distinctPatterns.has(patternKey)) {
      distinctPatterns.set(patternKey, match);
    }
  }

  if (distinctPatterns.size > 1) {
    const result = {
      status: "ambiguous",
      reason:
        "Multiple distinct GTFS stop patterns match the proposed leg."
    };
    scheduledTripCache.set(cacheKey, result);
    return result;
  }

  const result = {
    status: "verified",
    ...distinctPatterns.values().next().value
  };
  scheduledTripCache.set(cacheKey, result);
  return result;
}

  function createSyntheticStopAssessment(
    routeId,
    stopId,
    stopName
  ) {
    const key = `${routeId}::${stopId}`;

    let demand = syntheticIndex.routeStopDemand.get(key);
    let fallbackType = "route_stop_average";

    if (!demand) {
      demand = syntheticIndex.routeDemand.get(routeId);
      fallbackType = "route_average";
    }

    if (!demand) return null;

    return {
      status: "available",
      metric: SYNTHETIC_METRIC,
      metric_description:
        "Average occupancy percentage calculated from synthetic passenger-demand observations for development and testing; not observed BMTC occupancy.",
      stop_name: stopName,
      gtfs_route_id: routeId,
      gtfs_stop_id: stopId,
      crowd_level: demand.crowd_level,
      crowd_percentage: demand.average_occupancy,
      average_occupancy_percentage: demand.average_occupancy,
      observations: demand.observations,
      fallback_type: fallbackType,
      reason: null
    };
  }

  function createSyntheticRouteAssessment(
    syntheticMatches,
    totalStops,
    unverifiedLegReasons
  ) {
    if (syntheticMatches.size === 0) return null;

    const assessments = Array.from(
      syntheticMatches.values()
    );

    const averageOccupancy = round(
      assessments.reduce(
        (total, item) => total + item.crowd_percentage,
        0
      ) / assessments.length
    );

    const coverage = round(
      (assessments.length / totalStops) * 100
    );

    return {
      status:
        coverage === 100 && unverifiedLegReasons.length === 0
          ? "available"
          : "partial",
      metric: SYNTHETIC_METRIC,
      metric_description:
        "Average occupancy percentage calculated from synthetic passenger-demand observations for development and testing; not observed BMTC occupancy.",
      crowd_level: syntheticCrowdLevel(averageOccupancy),
      crowd_percentage: averageOccupancy,
      average_occupancy_percentage: averageOccupancy,
      matched_demand_stops: assessments.length,
      total_route_stops: totalStops,
      coverage_percentage: coverage,
      aggregation:
        "Arithmetic mean of available synthetic route-stop occupancy averages; route-level averages are used when a route-stop observation is missing.",
      stop_assessments: assessments,
      reason:
        unverifiedLegReasons.length > 0
          ? "One or more route legs could not be uniquely verified against an ordered GTFS trip."
          : coverage < 100
            ? "Some route stops could not be matched to synthetic route or stop observations."
            : null
    };
  }

  function assessRoute(journey) {
    const routeStops = Array.isArray(journey?.stops)
      ? journey.stops
      : [];

    if (
      !routeStops.length ||
      !Array.isArray(journey?.legs)
    ) {
      return unavailableAssessment(
        journey,
        "The proposed route has no verifiable ordered stops or legs."
      );
    }

    const stopAssessments = routeStops.map((stopName) => ({
      stop_name: stopName,
      status: "unavailable",
      crowd_level: null,
      crowd_percentage: null,
      reason:
        "No verified CMP or synthetic passenger-demand assessment is available at this stop."
    }));

    const matchedGroups = new Map();
    const matchedPositions = new Set();
    const syntheticMatches = new Map();
    const unverifiedLegReasons = [];

    let offset = 0;

    for (const leg of journey.legs) {
      const legStops = Array.isArray(leg.stops)
        ? leg.stops
        : [];

      const routeName = String(
        leg.routeName || ""
      ).trim();

      const routeId = routesByShortName.get(routeName);

      if (legStops.length < 2) {
        return unavailableAssessment(
          journey,
          "A proposed route leg has fewer than two ordered stops."
        );
      }

      const aligned = legStops.every(
        (stopName, index) =>
          routeStops[offset + index] !== undefined &&
          normalizeStopName(routeStops[offset + index]) ===
            normalizeStopName(stopName)
      );

      if (!aligned) {
        return unavailableAssessment(
          journey,
          "The route legs do not align with the proposed ordered stop sequence."
        );
      }

      let tripMatch;

      if (!routeId) {
        tripMatch = {
          status: "unavailable",
          reason:
            "The route leg could not be matched to a unique GTFS route."
        };
      } else {
        tripMatch = matchScheduledTrip(
          legStops,
          routeId
        );
      }

      if (tripMatch.status !== "verified") {
        for (let index = 0; index < legStops.length; index += 1) {
          stopAssessments[offset + index].reason =
            tripMatch.reason;
        }

        unverifiedLegReasons.push({
          route_name: routeName,
          reason: tripMatch.reason
        });

        offset += Math.max(legStops.length - 1, 0);
        continue;
      }

      for (let index = 0; index < legStops.length; index += 1) {
        const routePosition = offset + index;

        const scheduledStopId =
          tripMatch.trip.stopIds[
            tripMatch.start + index
          ];

        const scheduledGroups =
          groupsByStopId.get(scheduledStopId) || [];

        let cmpAssessment = null;

        if (scheduledGroups.length > 1) {
          stopAssessments[routePosition].reason =
            "The scheduled GTFS stop is ambiguous across mapped terminal groups.";
        } else if (scheduledGroups.length === 1) {
          const group = scheduledGroups[0];

          cmpAssessment = {
            status: "available",
            terminal_name: group.terminalName,
            gtfs_station_key: group.stationKey,
            gtfs_route_id: tripMatch.trip.routeId,
            gtfs_trip_id: tripMatch.trip.tripId,
            gtfs_stop_id: scheduledStopId,
            crowd_level: group.level,
            crowd_percentage: group.index,
            metric: METRIC,
            source_year: SOURCE_YEAR,
            source_measure: "Daily_Total_Passengers",
            reason: null
          };

          stopAssessments[routePosition] = {
            stop_name: routeStops[routePosition],
            ...cmpAssessment
          };

          matchedGroups.set(
            group.stationKey,
            group
          );

          matchedPositions.add(routePosition);
        }

        const syntheticAssessment =
          createSyntheticStopAssessment(
            tripMatch.trip.routeId,
            scheduledStopId,
            routeStops[routePosition]
          );

        if (syntheticAssessment) {
  syntheticMatches.set(
    routePosition,
    syntheticAssessment
  );

  // Keep CMP status unchanged.
  // Store synthetic occupancy separately.
  stopAssessments[routePosition].synthetic_assessment =
    syntheticAssessment;
} else if (!cmpAssessment) {
  stopAssessments[routePosition].reason =
    "No synthetic observation exists for this stop or its GTFS route.";
}
      }

      offset += Math.max(legStops.length - 1, 0);
    }

    if (offset + 1 !== routeStops.length) {
      return unavailableAssessment(
        journey,
        "The route legs do not align with the proposed ordered stop sequence."
      );
    }

    const syntheticAssessment =
      createSyntheticRouteAssessment(
        syntheticMatches,
        routeStops.length,
        unverifiedLegReasons
      );

    if (matchedGroups.size === 0) {
      if (!syntheticAssessment) {
        const result = unavailableAssessment(
          journey,
          "No mapped CMP bus-terminal demand stop or verified synthetic passenger-demand observation was found."
        );

        result.stop_assessments = stopAssessments;

        return result;
      }

      return {
        ...syntheticAssessment,
        matched_terminal_groups: [],
        segment_assessment_status: "estimated",
        segment_assessment_reason:
          "Synthetic stop occupancy observations are used; these are not measured segment passenger counts.",
        reason: syntheticAssessment.reason
      };
    }

    const overallIndex = round(
      Array.from(matchedGroups.values()).reduce(
        (total, group) => total + group.index,
        0
      ) / matchedGroups.size
    );

    const coverage = round(
      (matchedPositions.size / routeStops.length) * 100
    );

    return {
      status:
        coverage === 100 &&
        unverifiedLegReasons.length === 0
          ? "available"
          : "partial",
      metric: METRIC,
      metric_description:
        "Relative historical passenger-demand rank among six CMP bus terminals; not occupancy or capacity utilization.",
      source_year: SOURCE_YEAR,
      source_measure: "Daily_Total_Passengers",
      crowd_level: crowdLevel(overallIndex),
      crowd_percentage: overallIndex,
      matched_demand_stops: matchedPositions.size,
      matched_terminal_groups: Array.from(
        matchedGroups.keys()
      ),
      total_route_stops: routeStops.length,
      coverage_percentage: coverage,
      aggregation:
        "Arithmetic mean of distinct mapped terminal-group indices visited by the proposed route; no schedule-frequency weighting.",
      stop_assessments: stopAssessments,
      synthetic_assessment: syntheticAssessment,
      segment_assessment_status: "unavailable",
      segment_assessment_reason:
        "The CMP historical index is terminal-level, not segment-level. Synthetic occupancy is reported separately.",
      reason:
        [
          coverage < 100
            ? "The CMP index covers mapped terminal stops only; synthetic occupancy is reported separately where available."
            : null,
          unverifiedLegReasons.length > 0
            ? "One or more route legs could not be uniquely verified against an ordered GTFS trip."
            : null
        ]
          .filter(Boolean)
          .join(" ") || null
    };
  }

  return {
    assessRoute,

    getTerminalScore(terminalName) {
      return demandIndices.get(terminalName) || null;
    },

    getStats() {
      return {
        cmp_bus_terminals: busTerminalRows.length,
        mapped_terminal_groups: stationGroups.size,
        gtfs_routes_with_terminal_demand:
          routeIdsWithTerminalDemand.size,
        synthetic_records: syntheticIndex.validRecords,
        synthetic_route_stop_combinations:
          syntheticIndex.routeStopCount,
        synthetic_routes: syntheticIndex.routeCount
      };
    }
  };
}

module.exports = {
  calculateDemandIndices,
  crowdLevel,
  loadBmtcCrowdData,
  normalizeStopName,
  unavailableAssessment,
  buildSyntheticDemandIndex,
  syntheticCrowdLevel
};
