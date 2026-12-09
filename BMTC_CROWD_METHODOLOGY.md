# BMTC historical demand index

## Purpose and interpretation

The BMTC route API adds a `crowd_assessment` to returned BMTC journeys. The
assessment is a **normalized historical passenger-demand index from 0 to 100**.
It is not a percentage of bus capacity, passenger occupancy, or seat utilization.
The available passenger data does not contain passenger counts by bus, trip,
route segment, or vehicle capacity.

## Sources and matching

- `data/Processed/crowd/bmtc/processed/bmtc_terminal_passenger_demand.csv`
  provides 2016 daily passenger inflow/outflow summaries for 16 facilities.
- Only its six records with `Facility_Type = Bus terminal` are used for the
  comparable reference cohort. Depot and railway-terminal records are excluded.
- `data/Processed/crowd/bmtc/processed/bmtc_terminal_gtfs_mapping.csv` contains
  the reviewed mappings. Four station groups are mapped: Majestic,
  Banashankari, Kengeri, and Shivaji Nagar. The other 12 facility records are
  intentionally unmapped.
- GTFS `routes.txt`, `trips.txt`, `stops.txt`, and `stop_times.txt`, together
  with `raw/platforms/stations.json`, resolve route IDs, trip sequences, stop
  IDs, and station-group IDs. GTFS schedule frequency is never used as
  passenger demand or as a score weight.
- Stop and route names are normalized only for case, diacritics, whitespace,
  and punctuation. Fuzzy name matching is not used.

Before any mapped terminal contributes to a route assessment, the analyzer
verifies the corresponding proposed leg against GTFS:

1. The leg's route name must resolve to exactly one `route_id` in
   `routes.txt`; trips are considered only when their `route_id` is that ID.
2. Each GTFS trip's `stop_times.txt` rows are sorted by numeric
   `stop_sequence`. The proposed leg's entire ordered stop list must match a
   contiguous sequence of GTFS stop IDs whose `stops.txt` names match the
   proposed names under the normalization above.
3. Exactly one trip and one matching sequence position must satisfy that
   comparison. No match, multiple trips, multiple positions, invalid or
   unmappable stops, and ambiguous route names do not verify the leg.
4. A mapped terminal contributes only when the GTFS stop ID at the matching
   position in that uniquely verified trip belongs to the reviewed terminal
   station group. A route serving that terminal on some other trip is not
   sufficient.

Stops on unverified legs remain unavailable. If no mapped terminal is
confirmed by a uniquely verified trip, the route crowd level and index are
unavailable. On a multi-leg route, any mapped terminals on other uniquely
verified legs may still contribute; unverified legs do not contribute demand
stops. This GTFS check validates schedule correspondence only and does not
prove that a scheduled trip operated or carried the historical passenger
volume.

## Index and levels

For each mapped terminal, rank its `Daily_Total_Passengers` among all six
historical bus-terminal records. For `N = 6`, use the midrank (average rank for
ties):

`index = 100 * (midrank - 1) / (N - 1)`

The resulting observed reference indices are Jayanagar 0, Kengeri 20,
Yelahanka 40, Banashankari 60, Shivaji Nagar 80, and Majestic 100. The CMP
source year is 2016; these are historical relative ranks, not current demand.

- **LOW:** index below 33.33
- **MEDIUM:** index from 33.33 up to but not including 66.67
- **HIGH:** index at least 66.67

The route index is the arithmetic mean of the scores for distinct mapped
terminal groups actually present in the proposed route. Repeated platform or
stop IDs for the same terminal do not add extra weight. The route index is
partial whenever one or more route stops lack demand observations; its
`coverage_percentage` is matched demand-supported route stops divided by total
route stops. It is not a full-route passenger load. No score is returned when
no mapped terminal can be verified on the route.

Individual mapped terminal stops may receive an index. Ordinary route stops
and every route segment remain unavailable because the source data has no
stop-wise or segment-wise passenger counts.

## Limitations

The passenger observations are historical facility totals, not route-specific
loads. The CMP's peak-hour field does not identify the clock interval, so this
module uses daily totals and does not make time-of-day predictions. The
six-terminal reference cohort is small. A high index means only that the
terminal's reported historical daily demand ranked high relative to those six
terminals; it does not imply a crowded bus or a high percentage of seats filled.
