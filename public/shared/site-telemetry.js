(function () {
  const cfg = (window.SITE_CONFIG && window.SITE_CONFIG.telemetry) || {};
  const prefix = (window.SITE_CONFIG && window.SITE_CONFIG.storagePrefix) || "hoa";
  const LAT = typeof cfg.lat === "number" ? cfg.lat : 39.7445;
  const LON = typeof cfg.lon === "number" ? cfg.lon : -83.8058;
  const TIMEZONE = cfg.timezone || "America/New_York";
  const COUNTY = cfg.countyLabel || "County";
  const TRAIL_NORTH = cfg.trailNorthDest || "Town Center";
  const SNOW_THRESHOLD = typeof cfg.snowThresholdInches === "number" ? cfg.snowThresholdInches : 2.0;
  const FREEZE_F = typeof cfg.freezeWatchTempF === "number" ? cfg.freezeWatchTempF : 28;
  const CACHE_KEY = prefix + "_telemetry_v1";
  const CACHE_TTL_MS = 10 * 60 * 1000;

  const WMO = {
    0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast",
    45: "Fog", 48: "Freezing fog", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle",
    61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Heavy freezing rain",
    71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains",
    80: "Rain showers", 81: "Showers", 82: "Heavy showers",
    85: "Snow showers", 86: "Heavy snow showers",
    95: "Thunderstorm", 96: "Storm with hail", 99: "Severe storm"
  };

  function compass(deg) {
    const dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
  }

  function fmtClock(isoStr, offsetMinutes) {
    if (!isoStr || isoStr.indexOf("T") === -1) return "";
    const parts = isoStr.split("T")[1].split(":");
    let total = parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10) + (offsetMinutes || 0);
    total = ((total % 1440) + 1440) % 1440;
    const h24 = Math.floor(total / 60);
    const m = total % 60;
    const ampm = h24 >= 12 ? "PM" : "AM";
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return h12 + ":" + String(m).padStart(2, "0") + " " + ampm;
  }

  function trailWindSummary(speedMph, dirDeg) {
    const dir = compass(dirDeg);
    const rad = (dirDeg * Math.PI) / 180;
    const northPush = -Math.cos(rad) * speedMph;
    if (Math.abs(northPush) < 2.5) {
      return Math.round(speedMph) + " mph " + dir + " (calm on the trail)";
    }
    if (northPush > 0) {
      return Math.round(speedMph) + " mph " + dir + " (tailwind biking north to " + TRAIL_NORTH + ", headwind back)";
    }
    return Math.round(speedMph) + " mph " + dir + " (headwind biking north to " + TRAIL_NORTH + ", tailwind back)";
  }

  function alleyAndPondSummary(snow48, rain48, lowF, alerts) {
    if (snow48 >= SNOW_THRESHOLD) {
      return {
        level: "alert",
        short: "Lane plow weather (" + snow48.toFixed(1) + '" snow ahead)',
        detail: snow48.toFixed(1) + '" of snow expected over the next 48 hours (past our ' + SNOW_THRESHOLD + '" lane plow threshold). Keep cars and bins clear of the lane edges.'
      };
    }
    if (alerts && alerts.length > 0) {
      const top = alerts[0];
      return {
        level: "alert",
        short: top.event + " (" + COUNTY + ")",
        detail: top.headline || (top.event + " is active for " + COUNTY + ".")
      };
    }
    if (rain48 >= 0.5) {
      return {
        level: "watch",
        short: "Rain ahead (" + rain48.toFixed(2) + '" in 48h)',
        detail: rain48.toFixed(2) + '" of rain expected in the next 48 hours. Hold off on lawn fertilizer near curbs and ponds.'
      };
    }
    if (lowF <= FREEZE_F) {
      return {
        level: "watch",
        short: "Freeze tonight (" + Math.round(lowF) + "°F) · No lane snow forecast",
        detail: "Overnight low near " + Math.round(lowF) + "°F with little snow expected (" + snow48.toFixed(1) + '"). Disconnect outdoor hoses and watch footbridges for slick spots.'
      };
    }
    return {
      level: "calm",
      short: "No lane snow forecast · No weather alerts",
      detail: "Next 48 hours: " + snow48.toFixed(1) + '" snow, ' + rain48.toFixed(2) + '" rain, low near ' + Math.round(lowF) + "°F. No active " + COUNTY + " weather alerts."
    };
  }

  function soilSummary(soilF) {
    if (soilF === null || soilF === undefined || isNaN(soilF)) {
      return { tempF: null, short: "Unavailable", detail: "Soil temperature is temporarily offline." };
    }
    const r = Math.round(soilF);
    if (r < 36) {
      return {
        tempF: r,
        short: r + "°F (ground dormant)",
        detail: "Ground is " + r + "°F a few inches down, so beds are dormant for winter."
      };
    }
    if (r < 50) {
      return {
        tempF: r,
        short: r + "°F (cool-season yard work)",
        detail: "Soil is " + r + "°F, ready for bed cleanup, mulch, and early cool-season perennials."
      };
    }
    if (r < 62) {
      return {
        tempF: r,
        short: r + "°F (prime planting window)",
        detail: "Soil is " + r + "°F, a good planting window for native perennials and garden beds."
      };
    }
    return {
      tempF: r,
      short: r + "°F (warm-season watering)",
      detail: "Soil is " + r + "°F. Water early in the morning to save moisture and avoid runoff."
    };
  }

  function aqiLabel(aqi) {
    if (aqi === null || aqi === undefined) return "Air quality checking";
    if (aqi <= 50) return "Good air (AQI " + Math.round(aqi) + ")";
    if (aqi <= 100) return "Moderate air (AQI " + Math.round(aqi) + ")";
    if (aqi <= 150) return "Sensitive air (AQI " + Math.round(aqi) + ")";
    return "Poor air (AQI " + Math.round(aqi) + ")";
  }

  async function fetchLive() {
    let staleFallback = null;
    try {
      const cached = sessionStorage.getItem(CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && parsed.ok) {
          if (Date.now() - parsed.fetchedAt < CACHE_TTL_MS) return parsed;
          staleFallback = parsed;
        }
      }
    } catch (_) {}

    function fetchJson(url, opts, ms) {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), ms || 3500) : null;
      const merged = Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {});
      return fetch(url, merged)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .finally(() => { if (timer) clearTimeout(timer); });
    }

    const host = typeof location !== "undefined" ? location.hostname : "";
    const useEdgeProxy = host && host !== "localhost" && host !== "127.0.0.1";
    if (useEdgeProxy) {
      const edgePayload = await fetchJson("/api/telemetry", { credentials: "same-origin" }, 4000);
      if (edgePayload && edgePayload.ok) {
        try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(edgePayload)); } catch (_) {}
        return edgePayload;
      }
    }

    const tzParam = encodeURIComponent(TIMEZONE);
    const wxUrl =
      "https://api.open-meteo.com/v1/forecast?latitude=" + LAT + "&longitude=" + LON +
      "&current=temperature_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,weather_code,precipitation" +
      "&hourly=soil_temperature_6cm" +
      "&daily=temperature_2m_min,temperature_2m_max,sunrise,sunset,snowfall_sum,precipitation_sum,uv_index_max" +
      "&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&timezone=" + tzParam + "&forecast_days=2";

    const aqUrl =
      "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=" + LAT + "&longitude=" + LON +
      "&current=us_aqi,pm2_5&timezone=" + tzParam;

    const nwsUrl = "https://api.weather.gov/alerts/active?point=" + LAT + "," + LON;

    const [wx, aq, nws] = await Promise.all([
      fetchJson(wxUrl, null, 5000),
      fetchJson(aqUrl, null, 3500),
      fetchJson(nwsUrl, { headers: { Accept: "application/geo+json" } }, 3000)
    ]);

    if (!wx || !wx.current) {
      return staleFallback || { ok: false, error: "Live conditions temporarily unavailable" };
    }

    const cur = wx.current;
    const daily = wx.daily || {};
    const snow48 = (daily.snowfall_sum || [0, 0]).reduce((a, b) => a + (b || 0), 0);
    const rain48 = (daily.precipitation_sum || [0, 0]).reduce((a, b) => a + (b || 0), 0);
    const lowF = Math.min.apply(null, (daily.temperature_2m_min || [cur.temperature_2m]).filter((v) => v !== null));
    const highF = (daily.temperature_2m_max && daily.temperature_2m_max[0]) || cur.temperature_2m;
    const sunrise = fmtClock(daily.sunrise && daily.sunrise[0], 0);
    const sunset = fmtClock(daily.sunset && daily.sunset[0], 0);
    const bikeLights = fmtClock(daily.sunset && daily.sunset[0], -20);
    const uvMax = daily.uv_index_max ? daily.uv_index_max[0] : null;

    let soilF = null;
    if (wx.hourly && wx.hourly.time && wx.hourly.soil_temperature_6cm) {
      const hourPrefix = (cur.time || "").slice(0, 13);
      const idx = wx.hourly.time.findIndex((t) => t.startsWith(hourPrefix));
      soilF = wx.hourly.soil_temperature_6cm[idx >= 0 ? idx : 0];
    }

    const alerts = ((nws && nws.features) || []).map((f) => ({
      event: (f.properties && f.properties.event) || "Weather Alert",
      headline: (f.properties && f.properties.headline) || "",
      severity: (f.properties && f.properties.severity) || ""
    }));

    const usAqi = aq && aq.current ? aq.current.us_aqi : null;

    const payload = {
      ok: true,
      fetchedAt: Date.now(),
      tempF: Math.round(cur.temperature_2m),
      feelsF: Math.round(cur.apparent_temperature),
      sky: WMO[cur.weather_code] || "Current",
      windMph: Math.round(cur.wind_speed_10m),
      windDir: compass(cur.wind_direction_10m),
      trailWind: trailWindSummary(cur.wind_speed_10m, cur.wind_direction_10m),
      lowF: Math.round(lowF),
      highF: Math.round(highF),
      sunrise: sunrise,
      sunset: sunset,
      bikeLights: bikeLights,
      uvMax: uvMax !== null ? uvMax.toFixed(1) : null,
      snow48: snow48,
      rain48: rain48,
      aqi: usAqi !== null ? Math.round(usAqi) : null,
      aqiText: aqiLabel(usAqi),
      alerts: alerts,
      alertCount: alerts.length,
      watch: alleyAndPondSummary(snow48, rain48, lowF, alerts),
      soil: soilSummary(soilF)
    };

    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify(payload));
    } catch (_) {}

    return payload;
  }

  window.SITE_TELEMETRY = {
    coords: { lat: LAT, lon: LON },
    load: fetchLive
  };
})();
