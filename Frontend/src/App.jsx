import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  ArrowUpDown,
  Bus,
  Leaf,
  LocateFixed,
  MapPin,
  Search,
  ShieldCheck,
  Sparkles,
  Users
} from "lucide-react";
import "./App.css";
import JourneyMap from "./components/JourneyMap";
import RouteCard from "./components/RouteCard";
import {
  findPlannerRoutes,
  getBmtcStops,
  getMetroStations,
  geocodeLocation,
  getNearestStop
} from "./services/api";

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

function maxMetric(routes, key) {
  return Math.max(
    1,
    ...routes.map((route) =>
      Number(route[key]) || 0
    )
  );
}

export default function App() {
  const [stops, setStops] = useState([]);
  const [metroStations, setMetroStations] = useState([]);
  const [source, setSource] = useState("");
  const [destination, setDestination] = useState("");
  const [sourceLocation, setSourceLocation] = useState(null);
  const [destinationLocation, setDestinationLocation] = useState(null);
  const [sourcePlaces, setSourcePlaces] = useState([]);
  const [destinationPlaces, setDestinationPlaces] = useState([]);
  const [routes, setRoutes] = useState([]);
  const [selectedRouteId, setSelectedRouteId] = useState("");
  const [expandedRouteId, setExpandedRouteId] = useState("");
  const [loadingStops, setLoadingStops] = useState(true);
  const [searching, setSearching] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [disclaimer, setDisclaimer] = useState("");

  useEffect(() => {
    Promise.all([getBmtcStops(), getMetroStations()])
      .then(([bmtcData, metroData]) => {
        setStops(Array.isArray(bmtcData.stops) ? bmtcData.stops : []);
        setMetroStations(
          Array.isArray(metroData.stations)
            ? metroData.stations.map((station) => station.stationName)
            : []
        );
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoadingStops(false));
  }, []);

  const selectedRoute = useMemo(
    () =>
      routes.find(
        (route) =>
          `${route.category}-${route.routeName}` === selectedRouteId
      ) || routes[0],
    [routes, selectedRouteId]
  );

  function findExactStop(value) {
    const normalized = normalize(value);
    const exactBmtc = stops.find((stop) => normalize(stop) === normalized);
    if (exactBmtc) return exactBmtc;
    return (
      metroStations.find((station) => normalize(station) === normalized) ||
      null
    );
  }

  async function resolveLocation(value, kind, fallbackLocation) {
    const exact = findExactStop(value);
    if (exact) {
      return { stop: exact, location: fallbackLocation || null };
    }

    const geocoded = await geocodeLocation(value);
    if (!geocoded.places?.length) {
      throw new Error(
        `No Bengaluru location was found for ${kind}. Try a nearby BMTC stop name.`
      );
    }
    const place = geocoded.places[0];
    const nearest = await getNearestStop(place.latitude, place.longitude);
    return {
      stop: nearest.stop.name,
      location: {
        latitude: place.latitude,
        longitude: place.longitude
      },
      nearest
    };
  }

  async function searchPlace(kind, value) {
    if (String(value).trim().length < 3) return;
    try {
      const data = await geocodeLocation(value);
      if (kind === "source") setSourcePlaces(data.places || []);
      if (kind === "destination") setDestinationPlaces(data.places || []);
    } catch {
      if (kind === "source") setSourcePlaces([]);
      if (kind === "destination") setDestinationPlaces([]);
    }
  }

  async function selectPlace(kind, place) {
    try {
      const nearest = await getNearestStop(place.latitude, place.longitude);
      if (kind === "source") {
        setSource(nearest.stop.name);
        setSourceLocation({
          latitude: place.latitude,
          longitude: place.longitude
        });
        setSourcePlaces([]);
      } else {
        setDestination(nearest.stop.name);
        setDestinationLocation({
          latitude: place.latitude,
          longitude: place.longitude
        });
        setDestinationPlaces([]);
      }
      setNotice(
        `Mapped to nearby BMTC stop: ${nearest.stop.name} (${nearest.stop.walkingDistanceKm.toFixed(2)} km away).`
      );
    } catch (err) {
      setError(err.message);
    }
  }

  function handleGps(kind) {
    if (!navigator.geolocation) {
      setError("GPS location is not supported by this browser.");
      return;
    }
    setLocating(true);
    setError("");
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        try {
          const nearest = await getNearestStop(
            position.coords.latitude,
            position.coords.longitude
          );
          if (kind === "source") {
            setSource(nearest.stop.name);
            setSourceLocation({
              latitude: position.coords.latitude,
              longitude: position.coords.longitude
            });
          } else {
            setDestination(nearest.stop.name);
            setDestinationLocation({
              latitude: position.coords.latitude,
              longitude: position.coords.longitude
            });
          }
          setNotice(
            `Mapped to nearby BMTC stop: ${nearest.stop.name} (${nearest.stop.walkingDistanceKm.toFixed(2)} km away).`
          );
        } catch (err) {
          setError(err.message);
        } finally {
          setLocating(false);
        }
      },
      (gpsError) => {
        setLocating(false);
        setError(
          gpsError.code === gpsError.PERMISSION_DENIED
            ? "Location permission was denied. Enter a stop or address manually."
            : "Your current location could not be determined."
        );
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 300000 }
    );
  }

  function swapLocations() {
    setSource(destination);
    setDestination(source);
    setSourceLocation(destinationLocation);
    setDestinationLocation(sourceLocation);
  }

  async function submitJourney(event) {
    event.preventDefault();
    setError("");
    setNotice("");
    setRoutes([]);
    setSelectedRouteId("");
    setExpandedRouteId("");

    if (!source.trim() || !destination.trim()) {
      setError("Enter both a current location and destination.");
      return;
    }
    if (normalize(source) === normalize(destination)) {
      setError("The source and destination must be different.");
      return;
    }

    setSearching(true);
    try {
      const sourceResolved = await resolveLocation(source, "source", sourceLocation);
      const destinationResolved = await resolveLocation(destination, "destination", destinationLocation);
      setSource(sourceResolved.stop);
      setDestination(destinationResolved.stop);
      setSourceLocation((current) => sourceResolved.location || current);
      setDestinationLocation((current) => destinationResolved.location || current);

      const data = await findPlannerRoutes({
        from: sourceResolved.stop,
        to: destinationResolved.stop,
        originLat: sourceResolved.location?.latitude,
        originLon: sourceResolved.location?.longitude,
        destinationLat: destinationResolved.location?.latitude,
        destinationLon: destinationResolved.location?.longitude
      });
      setRoutes(data.routes || []);
      setDisclaimer(data.geometryDisclaimer || "");
      if (data.routes?.length) {
        const first = data.routes[0];
        setSelectedRouteId(`${first.category}-${first.routeName}`);
        setExpandedRouteId(`${first.category}-${first.routeName}`);
      }
      if (!data.routes?.length) setError(data.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setSearching(false);
    }
  }

  function getRouteId(route) {
    return `${route.category}-${route.routeName}`;
  }

  const distanceMax = maxMetric(routes, "totalDistanceKm");
  const durationMax = maxMetric(routes, "totalEstimatedDurationMinutes");
  const co2Max = maxMetric(routes, "co2Kg");
  const fareMax = maxMetric(
    routes.filter((route) => route.fare != null),
    "fare"
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="ECOTRAVEL home">
          <img
            className="brand-logo"
            src="/assets/ecotravel-logo.png"
            alt=""
            onError={(event) => {
              event.currentTarget.style.display = "none";
            }}
          />
          <span className="brand-mark">E</span>
          <span>
            <strong>ECOTRAVEL</strong>
            <small>Travel Smart. Travel Green.</small>
          </span>
        </a>
        <nav>
          <a href="#features">Features</a>
          <a href="#planner">Plan Journey</a>
          <a href="#compare">Compare</a>
        </nav>
        <a className="nav-button" href="#planner">
          <MapPin size={16} /> Plan Your Journey
        </a>
      </header>

      <main id="top">
        <section className="hero">
          <div className="hero-copy">
            <span className="eyebrow"><Leaf size={16} /> Sustainable mobility for Bengaluru</span>
            <h1>Move smarter.<br /><em>Leave less behind.</em></h1>
            <p>
              Compare complete BMTC journeys, understand crowd demand and choose
              lower-emission ways to reach any destination in Bengaluru.
            </p>
            <div className="hero-actions">
              <a className="primary-button" href="#planner">
                Plan Your Journey <ArrowRight size={18} />
              </a>
              <span className="hero-proof"><ShieldCheck size={17} /> Based on verified project datasets</span>
            </div>
          </div>
          <div className="hero-visual" aria-label="Sustainable Bengaluru transport illustration">
            <div className="hero-orbit orbit-one"></div>
            <div className="hero-orbit orbit-two"></div>
            <div className="hero-bus"><Bus size={72} /></div>
            <div className="hero-leaf"><Leaf size={36} /></div>
            <div className="hero-route"><span></span><span></span><span></span></div>
          </div>
        </section>

        <section className="feature-strip" id="features">
          <div><Bus size={22} /><span><strong>Complete routes</strong><small>Verified ordered stop sequences</small></span></div>
          <div><Users size={22} /><span><strong>Crowd aware</strong><small>Demand-supported assessments</small></span></div>
          <div><Leaf size={22} /><span><strong>Lower carbon</strong><small>Compare estimated emissions</small></span></div>
          <div><MapPin size={22} /><span><strong>Map guided</strong><small>Interactive Leaflet journey view</small></span></div>
        </section>

        <section className="planner-section" id="planner">
          <div className="section-heading">
            <span className="section-kicker">JOURNEY PLANNER</span>
            <h2>Where are you travelling today?</h2>
            <p>Select two BMTC stops or search a Bengaluru address.</p>
          </div>
          <form className="planner-card" onSubmit={submitJourney}>
            <div className="location-field">
              <label htmlFor="source">Current location</label>
              <div className="location-input">
                <MapPin size={18} />
                <input
                  id="source"
                  list="source-stops"
                  value={source}
                  placeholder="Search address or start stop"
                  onChange={(event) => {
                    setSource(event.target.value);
                    setSourceLocation(null);
                  }}
                  onBlur={() => setTimeout(() => setSourcePlaces([]), 150)}
                />
                <button type="button" onClick={() => handleGps("source")} title="Use current GPS location">
                  {locating ? "Locating..." : <LocateFixed size={18} />}
                </button>
              </div>
              <datalist id="source-stops">
                {[...new Set([...stops, ...metroStations])].map((stop) =>
                  <option value={stop} key={stop} />
                )}
              </datalist>
              {source.trim().length >= 3 && (
                <button className="text-search" type="button" onClick={() => searchPlace("source", source)}>
                  <Search size={14} /> Search address
                </button>
              )}
              {sourcePlaces.length > 0 && (
                <div className="place-results">
                  {sourcePlaces.map((place) => (
                    <button type="button" key={`${place.name}-${place.latitude}`} onClick={() => selectPlace("source", place)}>
                      <MapPin size={14} /> {place.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button type="button" className="swap-button" onClick={swapLocations} aria-label="Swap source and destination">
              <ArrowUpDown size={18} />
            </button>

            <div className="location-field">
              <label htmlFor="destination">Destination</label>
              <div className="location-input">
                <MapPin size={18} />
                <input
                  id="destination"
                  list="destination-stops"
                  value={destination}
                  placeholder="Search address or destination stop"
                  onChange={(event) => {
                    setDestination(event.target.value);
                    setDestinationLocation(null);
                  }}
                  onBlur={() => setTimeout(() => setDestinationPlaces([]), 150)}
                />
                <button type="button" onClick={() => handleGps("destination")} title="Use GPS as destination">
                  {locating ? "Locating..." : <LocateFixed size={18} />}
                </button>
              </div>
              <datalist id="destination-stops">
                {[...new Set([...stops, ...metroStations])].map((stop) =>
                  <option value={stop} key={stop} />
                )}
              </datalist>
              {destination.trim().length >= 3 && (
                <button className="text-search" type="button" onClick={() => searchPlace("destination", destination)}>
                  <Search size={14} /> Search address
                </button>
              )}
              {destinationPlaces.length > 0 && (
                <div className="place-results">
                  {destinationPlaces.map((place) => (
                    <button type="button" key={`${place.name}-${place.latitude}`} onClick={() => selectPlace("destination", place)}>
                      <MapPin size={14} /> {place.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button className="find-button" type="submit" disabled={searching || loadingStops}>
              {searching ? "Finding routes..." : <><Search size={18} /> Find Routes</>}
            </button>
          </form>

          {error && <div className="alert alert-error">{error}</div>}
          {notice && <div className="alert alert-info">{notice}</div>}
        </section>

        {routes.length > 0 && (
          <section className="results-section">
            <div className="results-heading">
              <div>
                <span className="section-kicker">YOUR ROUTE OPTIONS</span>
                <h2>{routes.length} feasible recommendation{routes.length !== 1 ? "s" : ""}</h2>
                <p>{source} <ArrowRight size={14} /> {destination}</p>
              </div>
              <span className="dataset-label"><ShieldCheck size={15} /> Dataset-backed estimates</span>
            </div>

            <div className="route-layout">
              <div className="route-list">
                {routes.map((route) => {
                  const routeId = getRouteId(route);
                  return (
                    <RouteCard
                      key={routeId}
                      route={route}
                      selected={selectedRoute && getRouteId(selectedRoute) === routeId}
                      expanded={expandedRouteId === routeId}
                      onSelect={() => setSelectedRouteId(routeId)}
                      onToggle={() =>
                        setExpandedRouteId(expandedRouteId === routeId ? "" : routeId)
                      }
                    />
                  );
                })}
              </div>
              <JourneyMap route={selectedRoute} />
            </div>
            {disclaimer && <p className="geometry-disclaimer">{disclaimer}</p>}

            <section className="comparison-section" id="compare">
              <div className="section-heading left">
                <span className="section-kicker">COMPARE THE OPTIONS</span>
                <h2>Every route has a trade-off</h2>
              </div>
              <div className="comparison-grid">
                {[
                  ["Distance", "totalDistanceKm", " km", distanceMax],
                  ["Travel time", "totalEstimatedDurationMinutes", " min", durationMax],
                  ["Estimated CO₂", "co2Kg", " kg", co2Max],
                  ["Fare", "fare", " ₹", fareMax]
                ].map(([title, key, suffix, maximum]) => (
                  <div className="comparison-card" key={title}>
                    <h3>{title}</h3>
                    {routes.map((route) => {
                      const value = route[key];
                      const width =
                        value != null
                          ? Math.max(8, (Number(value) / maximum) * 100)
                          : 0;
                      return (
                        <div className="bar-row" key={route.category}>
                          <span>{route.category.replace(" Route", "")}</span>
                          <div className="bar-track">
                            <div
                              className={route.category === "Best Balanced Route" ? "bar balanced" : "bar"}
                              style={{ width: `${width}%` }}
                            ></div>
                          </div>
                          <strong>
                            {value != null ? `${Number(value).toFixed(key === "fare" ? 2 : 2)}${suffix}` : "N/A"}
                          </strong>
                        </div>
                      );
                    })}
                  </div>
                ))}
                <div className="comparison-card">
                  <h3>Crowd demand</h3>
                  {routes.map((route) => {
                    const crowd = route.crowd_assessment?.crowd_level;
                    return (
                      <div className="bar-row" key={route.category}>
                        <span>{route.category.replace(" Route", "")}</span>
                        <div className="bar-track">
                          <div
                            className={route.category === "Best Balanced Route" ? "bar balanced" : "bar"}
                            style={{
                              width:
                                crowd === "HIGH"
                                  ? "100%"
                                  : crowd === "MEDIUM"
                                    ? "65%"
                                    : crowd === "LOW"
                                      ? "35%"
                                      : "8%"
                            }}
                          ></div>
                        </div>
                        <strong>{crowd || "Unavailable"}</strong>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            {selectedRoute && (
              <section className="recommendation-explanation">
                <div className="explanation-icon"><Sparkles size={24} /></div>
                <div>
                  <span className="section-kicker">ROUTE EXPLANATION</span>
                  <h2>{selectedRoute.category}</h2>
                  <p>
                    {selectedRoute.explanation} This explanation uses only the
                    calculated route response: {selectedRoute.totalDistanceKm?.toFixed(2) ?? "N/A"} km,
                    {" "}{selectedRoute.totalEstimatedDurationMinutes ?? "N/A"} minutes,
                    {" "}{selectedRoute.fare != null ? `₹${selectedRoute.fare.toFixed(2)}` : "fare unavailable"},
                    {" "}{selectedRoute.co2Kg != null ? `${selectedRoute.co2Kg.toFixed(3)} kg CO₂` : "CO₂ unavailable"},
                    and {selectedRoute.transfers} transfer(s).
                  </p>
                  {selectedRoute.crowd_assessment?.crowd_level && (
                    <p>
                      Crowd assessment: <strong>{selectedRoute.crowd_assessment.crowd_level}</strong>
                      {" "}where supported by the BMTC crowd dataset.
                    </p>
                  )}
                </div>
              </section>
            )}
          </section>
        )}
      </main>

      <footer>
        <div className="brand footer-brand">
          <span className="brand-mark">E</span>
          <span><strong>ECOTRAVEL</strong><small>Travel Smart. Travel Green.</small></span>
        </div>
        <p>Smarter journeys for Bengaluru. Estimates are dataset-backed, not live measurements.</p>
      </footer>
    </div>
  );
}
