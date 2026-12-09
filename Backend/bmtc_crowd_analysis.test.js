const assert = require("node:assert/strict");
const { before, test } = require("node:test");

const {
  calculateDemandIndices,
  crowdLevel,
  loadBmtcCrowdData
} = require("./bmtc_crowd_analysis");

const referenceRecords = [
  { Terminal_Name: "Jayanagar", Daily_Total_Passengers: "3182" },
  { Terminal_Name: "Majestic", Daily_Total_Passengers: "70009" },
  { Terminal_Name: "Banashankari", Daily_Total_Passengers: "29818" },
  { Terminal_Name: "Kengeri", Daily_Total_Passengers: "10574" },
  { Terminal_Name: "Yelahanka", Daily_Total_Passengers: "20426" },
  { Terminal_Name: "Shivaji Nagar", Daily_Total_Passengers: "40369" }
];
const route237CStops = [
  "Shivajinagara Bus Station - Platform 2",
  "Indian Express",
  "Vidhana Soudha Karnataka High Court",
  "MS Building",
  "Maharani College",
  "Cauvery Bhavana",
  "Kempegowda Bus Station",
  "Okalipura",
  "Minerva Mill",
  "Magadi Road 1st Cross",
  "Magadi Road 5th Cross",
  "Magadi Road 10th Cross",
  "Magadi Road Metro Station",
  "Prasanna Theatre",
  "Magadi Road TollGate",
  "Manuvana",
  "Vijayanagara Vijaya Bank",
  "Vijayanagara",
  "Govindarajanagara",
  "Prashanth Nagara",
  "Pattegarpalya Circle",
  "Srinivasa Nagara PattegarPalya",
  "Ramkrishana Layout",
  "Malagala 1",
  "BDA Park Bande Maramma Temple",
  "Bande Maramma Bus Station"
];
const reverse237CStops = [
  "Bande Maramma Bus Station",
  "BDA Park Bande Maramma Temple",
  "Malagala 1",
  "Ramkrishana Layout",
  "Srinivasa Nagara PattegarPalya",
  "Pattegarpalya Circle",
  "Prashanthnagara",
  "Govindarajanagara",
  "Vijayanagara",
  "Manuvana",
  "Magadi Road TollGate",
  "Prasanna Theatre",
  "Magadi Road Metro Station",
  "Magadi Road 10th Cross",
  "Magadi Road 5th Cross",
  "Magadi Road 1st Cross",
  "Minerva Mill",
  "Okalipura",
  "Kempegowda Bus Station",
  "Maharani College",
  "Vidhana Soudha Karnataka High Court",
  "Indian Express",
  "Shivajinagara Bus Station - Platform 2"
];
let analyzer;

before(async () => {
  analyzer = await loadBmtcCrowdData();
});

test("calculates normalized historical demand ranks and levels", () => {
  const indices = calculateDemandIndices(referenceRecords);

  assert.equal(indices.get("Jayanagar").index, 0);
  assert.equal(indices.get("Kengeri").index, 20);
  assert.equal(indices.get("Yelahanka").index, 40);
  assert.equal(indices.get("Banashankari").index, 60);
  assert.equal(indices.get("Shivaji Nagar").index, 80);
  assert.equal(indices.get("Majestic").index, 100);
  assert.equal(crowdLevel(33.32), "LOW");
  assert.equal(crowdLevel(33.33), "MEDIUM");
  assert.equal(crowdLevel(66.66), "MEDIUM");
  assert.equal(crowdLevel(66.67), "HIGH");
});

test("rejects an incomplete reference cohort", () => {
  assert.throws(
    () => calculateDemandIndices(referenceRecords.slice(0, 5)),
    /all six CMP bus-terminal records/
  );
});

test("assesses a mapped terminal on the uniquely matching GTFS trip", async () => {
  const assessment = analyzer.assessRoute({
    stops: route237CStops,
    legs: [{
      routeName: "237-C",
      stops: route237CStops
    }]
  });

  assert.equal(assessment.status, "partial");
  assert.equal(assessment.metric, "normalized_historical_passenger_demand_index");
  assert.equal(assessment.crowd_level, "HIGH");
  assert.equal(assessment.crowd_percentage, 90);
  assert.equal(assessment.matched_demand_stops, 2);
  assert.equal(assessment.total_route_stops, 26);
  assert.equal(assessment.coverage_percentage, 7.69);
  assert.equal(
    assessment.stop_assessments[0].terminal_name,
    "Shivaji Nagar Bus Terminal"
  );
  assert.equal(assessment.stop_assessments[0].crowd_percentage, 80);
  assert.equal(
    assessment.stop_assessments[6].terminal_name,
    "Majestic Bus Terminal"
  );
  assert.equal(assessment.stop_assessments[6].gtfs_route_id, "1476");
  assert.equal(assessment.stop_assessments[6].gtfs_trip_id, "12287");
  assert.equal(assessment.stop_assessments[1].status, "unavailable");
  assert.equal(assessment.segment_assessment_status, "unavailable");
});

test("does not credit a terminal served by another trip when the proposed order fails", async () => {
  const invalidOrder = [...route237CStops];
  [invalidOrder[4], invalidOrder[6]] = [invalidOrder[6], invalidOrder[4]];
  const assessment = analyzer.assessRoute({
    stops: invalidOrder,
    legs: [{
      routeName: "237-C",
      stops: invalidOrder
    }]
  });

  assert.equal(assessment.status, "unavailable");
  assert.equal(assessment.crowd_level, null);
  assert.equal(assessment.crowd_percentage, null);
  assert.equal(assessment.matched_demand_stops, 0);
  assert.equal(
    assessment.stop_assessments[6].reason,
    "No scheduled GTFS trip matches the proposed ordered stop sequence."
  );
  assert.match(assessment.reason, /No mapped CMP bus-terminal demand stop/);
});

test("accepts repeated trips with the same GTFS stop pattern", async () => {
  const assessment = analyzer.assessRoute({
    stops: reverse237CStops,
    legs: [{
      routeName: "237-C",
      stops: reverse237CStops
    }]
  });

  assert.equal(assessment.status, "partial");
  assert.equal(assessment.matched_demand_stops, 2);
  assert.equal(assessment.coverage_percentage, 8.7);

  assert.equal(
    assessment.stop_assessments[18].status,
    "available"
  );

  assert.equal(
    assessment.stop_assessments[18].terminal_name,
    "Majestic Bus Terminal"
  );
});

test("returns unavailable when the proposed path has no mapped demand stop", async () => {
  const assessment = analyzer.assessRoute({
    stops: ["Chandapura", "Electronic City"],
    legs: [{
      routeName: "KBS-3C",
      stops: ["Chandapura", "Electronic City"]
    }]
  });

  assert.equal(assessment.status, "unavailable");
  assert.equal(assessment.crowd_level, null);
  assert.equal(assessment.crowd_percentage, null);
  assert.equal(assessment.matched_demand_stops, 0);
  assert.equal(assessment.coverage_percentage, 0);
});

test("returns unavailable for a route leg not verifiable in GTFS", async () => {
  const assessment = analyzer.assessRoute({
    stops: ["Kempegowda Bus Station", "Chandapura"],
    legs: [{
      routeName: "not-a-gtfs-route",
      stops: ["Kempegowda Bus Station", "Chandapura"]
    }]
  });

  assert.equal(assessment.status, "unavailable");
  assert.equal(assessment.crowd_percentage, null);
  assert.match(assessment.stop_assessments[0].reason, /unique GTFS route/);
});
