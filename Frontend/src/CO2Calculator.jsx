
import { useEffect, useState } from "react";

const API_URL = "http://localhost:5000/api/co2";

function CO2Calculator({ distanceKm, defaultVehicleType }) {
  const [vehicles, setVehicles] = useState([]);
  const [vehicleType, setVehicleType] = useState(
  defaultVehicleType || "car_petrol"
);
  const [distance, setDistance] = useState(distanceKm ?? 10);
  const [passengers, setPassengers] = useState(1);
  const [result, setResult] = useState(null);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    async function loadVehicles() {
      try {
        const response = await fetch(`${API_URL}/vehicles`);
        if (!response.ok) throw new Error("Could not load vehicles.");

        const data = await response.json();
        setVehicles(data.vehicles || []);
      } catch (error) {
        setMessage(error.message);
      }
    }

    loadVehicles();
  }, []);
  useEffect(() => {
  if (distanceKm != null) {
    setDistance(distanceKm);
  }

  if (defaultVehicleType) {
    setVehicleType(defaultVehicleType);
  }
}, [distanceKm, defaultVehicleType]);

  async function handleCalculate(event) {
    event.preventDefault();
    setMessage("");
    setResult(null);
    setLoading(true);

    try {
      const response = await fetch(`${API_URL}/calculate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vehicleType,
          distanceKm: Number(distance),
          passengers: Number(passengers),
        }),
      });

      const data = await response.json();

      if (!response.ok || !data.success) {
        throw new Error(data.message || "Calculation failed.");
      }

      setResult(data.result);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="co2-calculator">
      <h2>CO₂ Emission Calculator</h2>
      <p>Calculate the carbon footprint of your journey.</p>

      <form onSubmit={handleCalculate}>
        <label>Choose transport</label>
        <select
          value={vehicleType}
          onChange={(e) => setVehicleType(e.target.value)}
          required
        >
          {vehicles.map((vehicle) => (
            <option key={vehicle.vehicleType} value={vehicle.vehicleType}>
              {vehicle.label}
            </option>
          ))}
        </select>

        <label>Distance (km)</label>
        <input
          type="number"
          min="0"
          step="any"
          value={distance}
          onChange={(e) => setDistance(e.target.value)}
          required
        />

        <label>Number of passengers</label>
        <input
          type="number"
          min="1"
          step="1"
          value={passengers}
          onChange={(e) => setPassengers(e.target.value)}
          required
        />

        <button type="submit" disabled={loading || vehicles.length === 0}>
          {loading ? "Calculating..." : "Calculate emissions"}
        </button>
      </form>

      {message && <p role="alert">{message}</p>}

      {result && (
        <div className="co2-result">
          <h3>Your trip emissions</h3>
          <h2>{result.totalKgCO2} kg CO₂</h2>
          <p>
            {result.vehicle} · {result.distanceKm} km
          </p>
          <p>
            Per passenger: {result.perPassengerKgCO2} kg CO₂
          </p>
          <p>
            Rating: {result.rating.score} – {result.rating.label}
          </p>
        </div>
      )}
    </section>
  );
}

export default CO2Calculator;
