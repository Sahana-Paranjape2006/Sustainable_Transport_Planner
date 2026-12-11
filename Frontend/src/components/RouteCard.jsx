import {
  Bus,
  ChevronDown,
  Clock3,
  Footprints,
  IndianRupee,
  Leaf,
  MapPin,
  Repeat2,
  Route,
  TrainFront
} from "lucide-react";

function formatDuration(minutes) {
  if (!Number.isFinite(minutes)) return "Unavailable";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

export default function RouteCard({
  route,
  selected,
  expanded,
  onSelect,
  onToggle
}) {
  const segmentModes = [
    ...new Set((route.segments || []).map((segment) => segment.mode))
  ];
  const crowd = route.crowd_assessment;

  return (
    <article
      className={`route-card ${selected ? "selected" : ""} ${
        route.category === "Best Balanced Route" ? "balanced" : ""
      }`}
    >
      <button className="route-card-select" type="button" onClick={onSelect}>
        <div className="route-card-heading">
          <div>
            {route.category === "Best Balanced Route" && (
              <span className="recommendation-badge">ECOTRAVEL PICK</span>
            )}
            <h3>{route.category || "Route"}</h3>
          </div>
          {crowd?.crowd_level && (
            <span className={`crowd-badge crowd-${String(crowd.crowd_level).toLowerCase()}`}>
              Crowd: {crowd.crowd_level}
            </span>
          )}
        </div>
        <p className="route-name">{route.routeName}</p>
        <div className="route-metrics">
          <span><Route size={16} /> {route.totalDistanceKm?.toFixed(2) ?? "—"} km</span>
          <span><Clock3 size={16} /> {formatDuration(route.totalEstimatedDurationMinutes)}</span>
          <span><IndianRupee size={16} /> {route.fare != null ? route.fare.toFixed(2) : "Unavailable"}</span>
          <span><Leaf size={16} /> {route.co2Kg != null ? `${route.co2Kg.toFixed(3)} kg` : "Unavailable"}</span>
          <span><Repeat2 size={16} /> {route.transfers} transfer(s)</span>
        </div>
        <div className="mode-chips">
          {segmentModes.map((mode) => (
            <span key={mode} className={`mode-chip mode-${mode.toLowerCase()}`}>
              {mode === "BMTC" ? <Bus size={14} /> :
                mode === "METRO" ? <TrainFront size={14} /> :
                  <Footprints size={14} />}
              {mode}
            </span>
          ))}
        </div>
      </button>

      <button
        type="button"
        className="expand-button"
        onClick={onToggle}
        aria-expanded={expanded}
      >
        {expanded ? "Hide complete journey" : "View complete journey"}
        <ChevronDown size={17} className={expanded ? "rotated" : ""} />
      </button>

      {expanded && (
        <div className="journey-timeline">
          {(route.segments || []).map((segment, index) => (
            <div className="timeline-item" key={`${segment.mode}-${index}`}>
              <div className={`timeline-icon mode-${segment.mode.toLowerCase()}`}>
                {segment.mode === "BMTC" ? <Bus size={17} /> :
                  segment.mode === "METRO" ? <TrainFront size={17} /> :
                    <Footprints size={17} />}
              </div>
              <div className="timeline-content">
                <div className="timeline-title">
                  <strong>{segment.mode}</strong>
                  {segment.routeName && <span>{segment.routeName}</span>}
                </div>
                <p><b>Board:</b> {segment.boarding}</p>
                <p><b>Alight:</b> {segment.alighting}</p>
                <p className="instructions">{segment.instructions}</p>
                {segment.crowd_assessment && (
                  <p>
                    <b>Crowd assessment:</b>{" "}
                    {segment.crowd_assessment.crowd_level ||
                      "Unavailable"}{" "}
                    {segment.crowd_assessment.coverage_percentage != null &&
                      `(${segment.crowd_assessment.coverage_percentage}% coverage)`}
                  </p>
                )}
                <div className="segment-metrics">
                  <span>{segment.distanceKm != null ? `${segment.distanceKm.toFixed(2)} km` : "Distance unavailable"}</span>
                  <span>{formatDuration(segment.estimatedDurationMinutes)}</span>
                  <span>{segment.fare != null ? `₹${segment.fare.toFixed(2)}` : "Fare unavailable"}</span>
                  <span>{segment.co2Kg != null ? `${segment.co2Kg.toFixed(3)} kg CO₂` : "CO₂ unavailable"}</span>
                </div>
                {segment.orderedStops?.length > 0 && (
                  <details className="stop-details">
                    <summary>Ordered stops ({segment.orderedStops.length})</summary>
                    <ol>
                      {segment.orderedStops.map((stop, stopIndex) => (
                        <li key={`${stop}-${stopIndex}`}>
                          <MapPin size={13} /> {stop}
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </div>
            </div>
          ))}
          <div className="journey-transfer-summary">
            <Repeat2 size={16} />
            <span>
              Transfer points:{" "}
              {route.transferPoints?.length
                ? route.transferPoints.map((transfer) => transfer.name).join(", ")
                : "No transfers"}
            </span>
          </div>
        </div>
      )}
    </article>
  );
}
