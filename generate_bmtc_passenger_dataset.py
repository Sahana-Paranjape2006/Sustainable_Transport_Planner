import csv
import hashlib
import json
import random
from collections import Counter
from datetime import date, timedelta
from pathlib import Path

# Run from the Sustainable_Transport_Planner project root.
BASE = Path("data/Processed/crowd/bmtc")
GTFS = BASE / "raw/bmtc-gtfs-main/gtfs/bmtc"
OUT = BASE / "processed"

TARGET_RECORDS = 50_000
RANDOM_SEED = 20261204
START_DATE = date(2026, 10, 1)
NUMBER_OF_DAYS = 30

ROUTES_FILE = GTFS / "routes.txt"
STOPS_FILE = GTFS / "stops.txt"
TRIPS_FILE = GTFS / "trips.txt"
STOP_TIMES_FILE = GTFS / "stop_times.txt"

CSV_OUT = OUT / "bmtc_synthetic_passenger_demand_50000.csv"
META_OUT = OUT / "bmtc_synthetic_dataset_metadata.json"
VALIDATION_OUT = OUT / "bmtc_synthetic_dataset_validation.txt"

rng = random.Random(RANDOM_SEED)


def read_rows(path):
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        yield from csv.DictReader(handle)


def stable_factor(value, low=0.80, spread=0.40):
    """Return a repeatable factor based on an ID (independent of Python hash seed)."""
    digest = hashlib.sha256(str(value).encode("utf-8")).hexdigest()
    fraction = int(digest[:8], 16) / 0xFFFFFFFF
    return low + fraction * spread


def get_time_period(gtfs_time):
    try:
        hour = int((gtfs_time or "12:00:00").split(":")[0]) % 24
    except (ValueError, IndexError):
        hour = 12

    if 5 <= hour < 11:
        return "Morning_Peak"
    if 11 <= hour < 16:
        return "Midday"
    if 16 <= hour < 20:
        return "Evening_Peak"
    return "Off_Peak"


def get_day_type(day):
    return "Weekend" if day.weekday() >= 5 else "Weekday"


def get_crowd_level(occupancy):
    if occupancy < 33.33:
        return "LOW"
    if occupancy < 66.67:
        return "MEDIUM"
    return "HIGH"


def main():
    required = [ROUTES_FILE, STOPS_FILE, TRIPS_FILE, STOP_TIMES_FILE]
    missing_files = [str(path) for path in required if not path.is_file()]
    if missing_files:
        raise FileNotFoundError(
            "Missing required BMTC GTFS files:\n" + "\n".join(missing_files)
            + "\nRun this script from the project root."
        )

    OUT.mkdir(parents=True, exist_ok=True)

    # Read route and stop names.
    route_names = {}
    for row in read_rows(ROUTES_FILE):
        route_id = row.get("route_id", "").strip()
        if route_id:
            route_names[route_id] = (
                row.get("route_short_name", "").strip()
                or row.get("route_long_name", "").strip()
                or route_id
            )

    stop_names = {}
    for row in read_rows(STOPS_FILE):
        stop_id = row.get("stop_id", "").strip()
        if stop_id:
            stop_names[stop_id] = row.get("stop_name", "").strip() or stop_id

    # Map every GTFS trip to its route.
    trip_to_route = {}
    for row in read_rows(TRIPS_FILE):
        trip_id = row.get("trip_id", "").strip()
        route_id = row.get("route_id", "").strip()
        if trip_id and route_id:
            trip_to_route[trip_id] = route_id

    routes_with_trips = set(trip_to_route.values())
    if not routes_with_trips:
        raise RuntimeError("No valid trip-to-route mappings found in trips.txt.")

    if len(routes_with_trips) > TARGET_RECORDS:
        raise RuntimeError(
            f"{len(routes_with_trips):,} routes with trips exceed the "
            f"{TARGET_RECORDS:,}-record target."
        )

    # Reserve at least one real stop-time row for every route and every stop.
    # This guarantees route and stop coverage, subject to the target size.
    first_row_by_route = {}
    first_row_by_stop = {}
    valid_stop_time_count = 0

    for row in read_rows(STOP_TIMES_FILE):
        trip_id = row.get("trip_id", "").strip()
        stop_id = row.get("stop_id", "").strip()
        sequence = row.get("stop_sequence", "").strip()
        route_id = trip_to_route.get(trip_id)

        if not route_id or not stop_id or not sequence:
            continue

        valid_stop_time_count += 1
        key = (trip_id, sequence)

        if route_id not in first_row_by_route:
            first_row_by_route[route_id] = row
        if stop_id not in first_row_by_stop:
            first_row_by_stop[stop_id] = row

    # Use unique GTFS trip-stop rows for the mandatory coverage set.
    reserved_by_key = {}
    for row in list(first_row_by_route.values()) + list(first_row_by_stop.values()):
        key = (row["trip_id"], row["stop_sequence"])
        reserved_by_key[key] = row

    if len(reserved_by_key) > TARGET_RECORDS:
        raise RuntimeError(
            f"Route/stop coverage needs {len(reserved_by_key):,} unique rows, "
            f"more than the target of {TARGET_RECORDS:,}."
        )

    reserved_keys = set(reserved_by_key)
    remaining_slots = TARGET_RECORDS - len(reserved_by_key)

    # Reservoir-sample additional unique stop-time rows without loading the
    # 1.5-million-row GTFS file into memory.
    reservoir = []
    eligible_remaining = 0

    if remaining_slots:
        for row in read_rows(STOP_TIMES_FILE):
            trip_id = row.get("trip_id", "").strip()
            sequence = row.get("stop_sequence", "").strip()
            if trip_id not in trip_to_route or not sequence:
                continue

            key = (trip_id, sequence)
            if key in reserved_keys:
                continue

            eligible_remaining += 1
            if len(reservoir) < remaining_slots:
                reservoir.append(row)
            else:
                replacement_index = rng.randrange(eligible_remaining)
                if replacement_index < remaining_slots:
                    reservoir[replacement_index] = row

    selected_rows = list(reserved_by_key.values()) + reservoir
    if len(selected_rows) != TARGET_RECORDS:
        raise RuntimeError(
            f"Selected {len(selected_rows):,} rows, expected {TARGET_RECORDS:,}. "
            "There may not be enough valid GTFS stop-time records."
        )

    # Generate one dated passenger-demand observation per selected GTFS
    # trip-stop row. Values are simulated, not measured passenger counts.
    output_rows = []
    trip_capacities = {}

    for row in selected_rows:
        trip_id = row["trip_id"].strip()
        route_id = trip_to_route[trip_id]
        stop_id = row["stop_id"].strip()
        stop_sequence = int(row["stop_sequence"])
        arrival_time = (
            row.get("arrival_time", "").strip()
            or row.get("departure_time", "").strip()
            or "12:00:00"
        )
        departure_time = row.get("departure_time", "").strip()
        period = get_time_period(arrival_time)

        if trip_id not in trip_capacities:
            trip_capacities[trip_id] = rng.choice([40, 45, 50, 55, 60])
        capacity = trip_capacities[trip_id]

        observation_date = START_DATE + timedelta(
            days=rng.randrange(NUMBER_OF_DAYS)
        )
        day_factor = 0.90 if observation_date.weekday() >= 5 else 1.0
        period_factor = {
            "Morning_Peak": 0.78,
            "Midday": 0.52,
            "Evening_Peak": 0.84,
            "Off_Peak": 0.34,
        }[period]

        route_factor = stable_factor(route_id, low=0.78, spread=0.42)
        stop_factor = stable_factor(stop_id, low=0.80, spread=0.35)
        trip_factor = stable_factor(trip_id, low=0.85, spread=0.30)
        random_variation = rng.uniform(0.85, 1.15)

        estimated_occupancy = (
            100.0
            * period_factor
            * day_factor
            * route_factor
            * stop_factor
            * trip_factor
            * random_variation
        )
        estimated_occupancy = max(5.0, min(100.0, estimated_occupancy))

        passenger_count = max(
            1, min(capacity, round(capacity * estimated_occupancy / 100.0))
        )
        occupancy_percentage = round(
            passenger_count * 100.0 / capacity, 2
        )

        # Boarding/alighting are per-stop simulated event counts. They are
        # not claimed to form a measured or sequentially reconciled trip load.
        boarding_count = rng.randint(
            0, min(12, capacity - passenger_count)
        )
        alighting_count = rng.randint(0, min(12, passenger_count))

        output_rows.append({
            "Date": observation_date.isoformat(),
            "Day_Type": get_day_type(observation_date),
            "Time_Period": period,
            "Arrival_Time": arrival_time,
            "Departure_Time": departure_time or arrival_time,
            "Route_ID": route_id,
            "Route_Name": route_names.get(route_id, route_id),
            "Trip_ID": trip_id,
            "Stop_ID": stop_id,
            "Stop_Name": stop_names.get(stop_id, stop_id),
            "Stop_Sequence": stop_sequence,
            "Passenger_Count": passenger_count,
            "Boarding_Count": boarding_count,
            "Alighting_Count": alighting_count,
            "Bus_Capacity": capacity,
            "Occupancy_Percentage": occupancy_percentage,
            "Crowd_Level": get_crowd_level(occupancy_percentage),
        })

    output_rows.sort(key=lambda item: (
        item["Route_ID"], item["Trip_ID"], item["Date"], item["Stop_Sequence"]
    ))

    fieldnames = list(output_rows[0].keys())
    with CSV_OUT.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(output_rows)

    crowd_counts = Counter(row["Crowd_Level"] for row in output_rows)
    represented_routes = {row["Route_ID"] for row in output_rows}
    represented_stops = {row["Stop_ID"] for row in output_rows}
    represented_trips = {row["Trip_ID"] for row in output_rows}

    duplicate_keys = len(output_rows) - len({
        (row["Trip_ID"], row["Stop_Sequence"]) for row in output_rows
    })
    blank_values = sum(
        1
        for row in output_rows
        for value in row.values()
        if value is None or str(value).strip() == ""
    )
    invalid_occupancy = sum(
        not (0 <= float(row["Occupancy_Percentage"]) <= 100)
        for row in output_rows
    )
    invalid_capacity_or_load = sum(
        int(row["Bus_Capacity"]) <= 0
        or int(row["Passenger_Count"]) < 0
        or int(row["Passenger_Count"]) > int(row["Bus_Capacity"])
        for row in output_rows
    )
    invalid_crowd_labels = sum(
        row["Crowd_Level"] != get_crowd_level(float(row["Occupancy_Percentage"]))
        for row in output_rows
    )

    routes_without_trips = sorted(set(route_names) - routes_with_trips)
    metadata = {
        "dataset_name": CSV_OUT.name,
        "record_count": len(output_rows),
        "record_grain": "one dated GTFS trip-stop passenger-demand observation",
        "routes_in_routes_txt": len(route_names),
        "routes_with_trips": len(routes_with_trips),
        "routes_represented": len(represented_routes),
        "routes_without_trips": routes_without_trips,
        "unique_stops_in_stops_txt": len(stop_names),
        "unique_stops_represented": len(represented_stops),
        "trips_in_trips_txt": len(trip_to_route),
        "trips_represented": len(represented_trips),
        "valid_gtfs_stop_time_rows": valid_stop_time_count,
        "observation_date_range": [
            min(row["Date"] for row in output_rows),
            max(row["Date"] for row in output_rows),
        ],
        "random_seed": RANDOM_SEED,
        "crowd_thresholds": {
            "LOW": "occupancy below 33.33%",
            "MEDIUM": "occupancy at least 33.33% and below 66.67%",
            "HIGH": "occupancy at least 66.67%",
        },
        "data_quality_note": (
            "Passenger counts, boarding counts, alighting counts, bus "
            "capacities and occupancy values are simulated estimates for "
            "development/testing, not observed BMTC passenger measurements. "
            "Boarding and alighting counts are per-stop estimates and are "
            "not sequentially reconciled trip loads."
        ),
    }
    META_OUT.write_text(
        json.dumps(metadata, indent=2), encoding="utf-8"
    )

    validation_lines = [
        "BMTC PASSENGER-DEMAND DATASET VALIDATION",
        "========================================",
        f"CSV records: {len(output_rows):,}",
        f"Routes with trips: {len(routes_with_trips):,}",
        f"Routes represented: {len(represented_routes):,}",
        f"Routes without trips: {len(routes_without_trips):,}",
        f"Unique stops in GTFS stops.txt: {len(stop_names):,}",
        f"Unique stops represented: {len(represented_stops):,}",
        f"Trips in GTFS trips.txt: {len(trip_to_route):,}",
        f"Trips represented: {len(represented_trips):,}",
        f"Valid GTFS stop-time rows: {valid_stop_time_count:,}",
        f"Duplicate trip-stop keys: {duplicate_keys}",
        f"Blank values: {blank_values}",
        f"Invalid occupancy values: {invalid_occupancy}",
        f"Invalid capacity/passenger-load values: {invalid_capacity_or_load}",
        f"Incorrect crowd labels: {invalid_crowd_labels}",
        f"LOW records: {crowd_counts['LOW']:,}",
        f"MEDIUM records: {crowd_counts['MEDIUM']:,}",
        f"HIGH records: {crowd_counts['HIGH']:,}",
        "",
        "Passenger-demand and occupancy values are simulated estimates.",
        "See the metadata JSON for details and limitations.",
    ]
    VALIDATION_OUT.write_text(
        "\n".join(validation_lines), encoding="utf-8"
    )

    print("\nBMTC DATASET GENERATION COMPLETE")
    print(f"CSV:        {CSV_OUT}")
    print(f"Metadata:   {META_OUT}")
    print(f"Validation: {VALIDATION_OUT}")
    print(f"Records:    {len(output_rows):,}")
    print(f"Routes represented: {len(represented_routes):,} / {len(routes_with_trips):,}")
    print(f"Stops represented: {len(represented_stops):,} / {len(stop_names):,}")
    print(f"Trips represented: {len(represented_trips):,} / {len(trip_to_route):,}")
    print(
        f"Crowd levels: LOW={crowd_counts['LOW']:,}, "
        f"MEDIUM={crowd_counts['MEDIUM']:,}, "
        f"HIGH={crowd_counts['HIGH']:,}"
    )
    print(f"Duplicate trip-stop keys: {duplicate_keys}")
    print(f"Blank values: {blank_values}")
    print(f"Invalid occupancy values: {invalid_occupancy}")
    print(f"Invalid capacity/load values: {invalid_capacity_or_load}")
    print(f"Incorrect crowd labels: {invalid_crowd_labels}")


if __name__ == "__main__":
    main()

