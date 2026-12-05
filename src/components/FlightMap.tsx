import { useEffect, useRef, useState } from 'react';
import { subscribeFlights } from '../lib/flightFeed.js';
import type { LatLng, Map as LeafletMap, LayerGroup, Marker as LeafletMarker, Polyline } from 'leaflet';
import {
  airlineFromFlight,
  classifyNotability,
  emergencyReason,
  isSkydiving,
  escapeHtml,
} from '../lib/flightClassify.js';

const RX_LAT = 48.41;
const RX_LON = -114.444;
const STALE_AFTER_S = 90;
const RING_NM = [50, 100, 150, 200, 250];
const NM_TO_M = 1852;
const TRAIL_POINTS = 30; // fallback when the API sends no stored trail
const VISIBLE_NM = 10; // how close a pass has to be to look up and see it
const LOOKAHEAD_MIN = 3;
const TOAST_MS = 10_000;

interface Aircraft {
  hex?: string;
  flight?: string;
  lat?: number;
  lon?: number;
  track?: number;
  alt_baro?: number | string;
  alt_geom?: number;
  gs?: number;
  seen?: number;
  category?: string;
  squawk?: string;
  emergency?: string;
  trail?: [number, number][];
  uat?: boolean;
}

interface Toast {
  id: string;
  text: string;
}

const DEFAULT_COLOR = '#cbd5e1';

// Mirrors the badge colors in the flight table.
const FLAG_COLORS = {
  emergency: '#ff1f1f',
  military: '#ef4444',
  tanker: '#b91c1c',
  fire: '#f97316',
  heli: '#10b981',
  test: '#f59e0b',
  uncommon: '#3b82f6',
  fastHigh: '#facc15',
  janet: '#7fff00',
  research: '#06b6d4',
  skydive: '#ec4899',
};

const LEGEND = [
  { color: FLAG_COLORS.emergency, label: 'Emergency' },
  { color: FLAG_COLORS.military, label: 'Military' },
  { color: FLAG_COLORS.fire, label: 'Firefighting' },
  { color: FLAG_COLORS.heli, label: 'Helicopter' },
  { color: FLAG_COLORS.test, label: 'Test flight' },
  { color: FLAG_COLORS.uncommon, label: 'Uncommon airline' },
  { color: FLAG_COLORS.fastHigh, label: 'Fast/high' },
  { color: FLAG_COLORS.skydive, label: 'Skydiving' },
  { color: FLAG_COLORS.janet, label: 'Janet' },
  { color: FLAG_COLORS.research, label: 'Research' },
  { color: DEFAULT_COLOR, label: 'Other' },
];

// Derived from the table badge class so new flag labels pick up a color automatically.
function flagColor(cls: string | undefined) {
  if (!cls) return DEFAULT_COLOR;
  if (cls.includes('red-600')) return FLAG_COLORS.emergency;
  if (cls.includes('red-200')) return FLAG_COLORS.tanker;
  if (cls.includes('red')) return FLAG_COLORS.military;
  if (cls.includes('orange')) return FLAG_COLORS.fire;
  if (cls.includes('emerald')) return FLAG_COLORS.heli;
  if (cls.includes('amber')) return FLAG_COLORS.test;
  if (cls.includes('blue')) return FLAG_COLORS.uncommon;
  if (cls.includes('yellow')) return FLAG_COLORS.fastHigh;
  if (cls.includes('pink')) return FLAG_COLORS.skydive;
  if (cls.includes('lime')) return FLAG_COLORS.janet;
  if (cls.includes('cyan')) return FLAG_COLORS.research;
  return DEFAULT_COLOR;
}

// Top-down silhouettes on a 24x24 grid, nose up, keyed by ADS-B emitter category.
// Anything without a confident match (including no category) draws as a plane.
// `rotate: false` for craft whose heading isn't meaningful to show.
const SHAPES: Record<string, { label: string; rotate: boolean; svg: string }> = {
  plane: {
    label: 'Plane',
    rotate: true,
    svg: '<path d="M12 2c.6 0 1 .5 1 1.2V9l8 4.5v2l-8-2.4V18l2.5 1.8V21.5L12 20.6l-3.5.9V19.8L11 18v-4.9l-8 2.4v-2L11 9V3.2C11 2.5 11.4 2 12 2z"/>',
  },
  // Straight wings, straight tail and a propeller, so a Cessna doesn't pass for a jet.
  A1: {
    label: 'Light aircraft',
    rotate: true,
    svg: '<path d="M10.4 5.2C10.4 3.8 11.1 3 12 3S13.6 3.8 13.6 5.2V7H20.6a.9.9 0 0 1 .9.9V9.9a.9.9 0 0 1-.9.9H13.6L13 16.8H16.2a.8.8 0 0 1 .8.8V18.8a.8.8 0 0 1-.8.8H7.8a.8.8 0 0 1-.8-.8V17.6a.8.8 0 0 1 .8-.8H11L10.4 10.8H3.4a.9.9 0 0 1-.9-.9V7.9a.9.9 0 0 1 .9-.9H10.4z"/>'
      + '<rect x="8.6" y="1.5" width="6.8" height="1.3" rx=".65"/>',
  },
  // Helipad-style H: a rotor silhouette turns to mush at map size.
  A7: {
    label: 'Helicopter',
    rotate: false,
    svg: '<circle cx="12" cy="12" r="10"/>'
      + '<path fill="#1f2937" stroke="none" d="M7.5 6.5h2.6v4.2h3.8V6.5h2.6v11h-2.6v-4.3h-3.8v4.3H7.5z"/>',
  },
  B1: {
    label: 'Glider',
    rotate: true,
    svg: '<path d="M12 3c.8 0 1.2.6 1.2 1.4V8l9.8.5v1.6l-9.8.6v7.8l2.8.2v1.8H9v-1.8l2.8-.2v-7.8L1 10.1V8.5L10.8 8V4.4C10.8 3.6 11.2 3 12 3z"/>',
  },
  B2: {
    label: 'Balloon',
    rotate: false,
    svg: '<path d="M12 1.5a7 7 0 0 1 7 7c0 3.6-3.4 6.8-5.3 8.5h-3.4C8.4 15.3 5 12.1 5 8.5a7 7 0 0 1 7-7z"/><rect x="10" y="18.5" width="4" height="3.5" rx=".5"/>',
  },
  B6: {
    label: 'Drone',
    rotate: true,
    svg: '<rect x="10.8" y="2" width="2.4" height="20" rx="1.2" transform="rotate(45 12 12)"/>'
      + '<rect x="10.8" y="2" width="2.4" height="20" rx="1.2" transform="rotate(-45 12 12)"/>'
      + '<circle cx="5" cy="5" r="3.4"/><circle cx="19" cy="5" r="3.4"/><circle cx="5" cy="19" r="3.4"/><circle cx="19" cy="19" r="3.4"/>'
      + '<rect x="8.5" y="8.5" width="7" height="7" rx="1.5"/>',
  },
  // Picked by callsign (jump planes), not ADS-B category.
  skydive: {
    label: 'Skydiving',
    rotate: false,
    svg: '<path d="M2 10.5a10 8.5 0 0 1 20 0c-1.6-1.2-3.4-1.2-5 0-1.6-1.2-3.4-1.2-5 0-1.6-1.2-3.4-1.2-5 0-1.6-1.2-3.4-1.2-5 0z"/>'
      + '<path fill="none" d="M2.5 10.5l8 8M21.5 10.5l-8 8M9.5 10.5l1.8 8M14.5 10.5l-1.8 8"/>'
      + '<circle cx="12" cy="19.8" r="2.2"/>',
  },
};

function shapeFor(category: string | undefined) {
  return SHAPES[category ?? ''] ?? SHAPES.plane;
}

function shapeSvg(shape: (typeof SHAPES)[string], size: number, color: string, stroke: string, strokeWidth: number, track = 0) {
  const rotation = shape.rotate ? `transform: rotate(${track}deg); transform-origin: 50% 50%;` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" style="${rotation}">
    <g fill="${color}" stroke="${stroke}" stroke-width="${strokeWidth}">${shape.svg}</g>
  </svg>`;
}

function planeSvg(f: Aircraft, color: string, emergency: boolean) {
  const size = emergency ? 30 : 22;
  const svg = shapeSvg(isSkydiving(f) ? SHAPES.skydive : shapeFor(f.category), size, color, emergency ? '#fff' : '#1f2937', emergency ? 1.2 : 0.8, Number(f.track) || 0);
  return emergency ? `<div class="flightmap-emergency">${svg}</div>` : svg;
}

const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];

// Closest point of approach to the receiver, projecting the plane along its current
// track and ground speed on a flat local plane (fine at these distances).
function closestApproach(f: Aircraft) {
  const x = (f.lon! - RX_LON) * 60 * Math.cos((RX_LAT * Math.PI) / 180);
  const y = (f.lat! - RX_LAT) * 60;
  let t = 0;
  let cx = x;
  let cy = y;
  if (typeof f.gs === 'number' && typeof f.track === 'number' && f.gs > 0) {
    const rad = (f.track * Math.PI) / 180;
    const vx = (f.gs * Math.sin(rad)) / 60; // NM per minute
    const vy = (f.gs * Math.cos(rad)) / 60;
    t = Math.max(0, -(x * vx + y * vy) / (vx * vx + vy * vy));
    cx = x + vx * t;
    cy = y + vy * t;
  }
  const bearing = ((Math.atan2(cx, cy) * 180) / Math.PI + 360) % 360;
  return { nm: Math.hypot(cx, cy), minutes: t, side: COMPASS[Math.round(bearing / 45) % 8] };
}

function planeIcon(L: typeof import('leaflet'), html: string, emergency: boolean) {
  const size = emergency ? 30 : 22;
  return L.divIcon({ html, className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}

export default function FlightMap() {
  const mapRef = useRef<HTMLDivElement>(null);
  const mapInstance = useRef<LeafletMap | null>(null);
  const [count, setCount] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;
    const toastTimers: ReturnType<typeof setTimeout>[] = [];

    function showToast(id: string, text: string) {
      setToasts(t => [...t.filter(x => x.id !== id), { id, text }]);
      toastTimers.push(setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), TOAST_MS));
    }

    import('leaflet').then(L => {
      if (cancelled || !mapRef.current || mapInstance.current) return;

      const map = L.map(mapRef.current, {
        center: [RX_LAT, RX_LON],
        zoom: 7,
        minZoom: 4,
      });
      mapInstance.current = map;

      L.tileLayer(`https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=${import.meta.env.PUBLIC_CARTO_API_KEY}`, {
        attribution: '© OpenStreetMap © CARTO',
        subdomains: 'abcd',
      }).addTo(map);

      for (const nm of RING_NM) {
        L.circle([RX_LAT, RX_LON], {
          radius: nm * NM_TO_M,
          color: '#64748b',
          weight: 1,
          fill: false,
          interactive: false,
        }).addTo(map);
      }

      const homeIcon = L.divIcon({
        html: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="32" viewBox="0 0 24 32">
          <path d="M12 0C7.6 0 4 3.6 4 8c0 6 8 18 8 18s8-12 8-18c0-4.4-3.6-8-8-8z" fill="#ef4444" stroke="#fff" stroke-width="1.5"/>
          <circle cx="12" cy="8" r="3.5" fill="#fff"/>
        </svg>`,
        className: '',
        iconSize: [24, 32],
        iconAnchor: [12, 32],
        popupAnchor: [0, -32],
      });
      L.marker([RX_LAT, RX_LON], { icon: homeIcon })
        .addTo(map)
        .bindPopup('<b>Receiver</b><br>Whitefish, MT');

      // Trails sit under the planes.
      const trailLayer: LayerGroup = L.layerGroup().addTo(map);
      const planeLayer: LayerGroup = L.layerGroup().addTo(map);

      // Markers are updated in place by ICAO hex so open popups survive refreshes.
      const planes = new Map<string, { marker: LeafletMarker; iconHtml: string; trail: Polyline }>();
      const alerted = new Set<string>();

      function refresh(data: { aircraft?: Aircraft[] }) {
        try {
          const aircraft: Aircraft[] = (data.aircraft ?? []).filter(
            (f: Aircraft) =>
              f.hex && f.lat != null && f.lon != null && (f.seen ?? 0) <= STALE_AFTER_S
          );

          const current = new Set<string>();
          for (const f of aircraft) {
            const hex = f.hex!;
            const pos: [number, number] = [f.lat!, f.lon!];
            const cs = escapeHtml(f.flight?.trim() || 'No callsign');
            const alt = escapeHtml(f.alt_baro ?? f.alt_geom ?? '—');
            const note = classifyNotability(f);
            const flag = note?.label;
            const reason = emergencyReason(f);
            const airline = airlineFromFlight(f);
            const hasAirline = airline !== '—' && airline !== 'Undetermined';
            const color = flagColor(note?.cls);
            const tooltip = hasAirline ? `${cs} · ${escapeHtml(airline)}` : cs;
            const squawk = `${escapeHtml(f.squawk ?? '—')}${reason ? ` (${escapeHtml(reason)})` : ''}`;
            const popup = `<b>${cs}</b>${flag ? ` · ${escapeHtml(flag)}` : ''}${hasAirline ? `<br>${escapeHtml(airline)}` : ''}<br>ICAO: ${escapeHtml(hex)}<br>Alt: ${alt} ft<br>Speed: ${escapeHtml(f.gs ?? '—')} kt<br>Track: ${escapeHtml(f.track ?? '—')}°<br>Squawk: ${squawk}${f.uat ? '<br>Heard on 978 MHz UAT' : ''}`;
            const iconHtml = planeSvg(f, color, !!reason);
            // Stored trail from ingest, ending at the plane's current position.
            const stored = f.trail?.length ? [...f.trail] : null;
            if (stored) {
              const [lastLat, lastLon] = stored[stored.length - 1];
              if (lastLat !== pos[0] || lastLon !== pos[1]) stored.push(pos);
            }

            current.add(hex);
            const existing = planes.get(hex);
            if (existing) {
              existing.marker.setLatLng(pos);
              existing.marker.setTooltipContent(tooltip);
              existing.marker.setPopupContent(popup);
              if (existing.iconHtml !== iconHtml) {
                existing.marker.setIcon(planeIcon(L, iconHtml, !!reason));
                existing.iconHtml = iconHtml;
              }
              if (stored) {
                existing.trail.setLatLngs(stored);
              } else {
                const points = existing.trail.getLatLngs() as LatLng[];
                const last = points[points.length - 1];
                if (!last || last.lat !== pos[0] || last.lng !== pos[1]) {
                  existing.trail.setLatLngs([...points, L.latLng(pos)].slice(-TRAIL_POINTS));
                }
              }
              existing.trail.setStyle({ color });
            } else {
              const marker = L.marker(pos, { icon: planeIcon(L, iconHtml, !!reason) })
                .bindTooltip(tooltip, { direction: 'top', offset: [0, -10] })
                .bindPopup(popup)
                .addTo(planeLayer);
              // The popup already shows everything the hover label does.
              marker.on('popupopen', () => marker.closeTooltip());
              marker.on('tooltipopen', () => {
                if (marker.isPopupOpen()) marker.closeTooltip();
              });
              const trail = L.polyline(stored ?? [pos], {
                color,
                weight: 2,
                opacity: 0.5,
                interactive: false,
              }).addTo(trailLayer);
              planes.set(hex, { marker, iconHtml, trail });
            }

            // Toast once when a plane is passing, or about to pass, close enough to see.
            const cpa = closestApproach(f);
            const visible = cpa.nm <= VISIBLE_NM && cpa.minutes <= LOOKAHEAD_MIN;
            if (visible && !alerted.has(hex)) {
              alerted.add(hex);
              const who = hasAirline ? `${f.flight?.trim()} · ${airline}` : f.flight?.trim() || 'Aircraft';
              const altText = typeof f.alt_baro === 'number' ? ` at ${f.alt_baro.toLocaleString()} ft` : '';
              const where = cpa.nm < 1 ? 'directly overhead' : `${Math.round(cpa.nm)} NM ${cpa.side}`;
              const when = cpa.minutes >= 0.5 ? ` in ~${Math.round(cpa.minutes)} min` : ' now';
              showToast(hex, `Look up! ${who} passing ${where}${when}${altText}`);
            } else if (!visible) {
              alerted.delete(hex);
            }
          }

          for (const [hex, { marker, trail }] of planes) {
            if (!current.has(hex)) {
              planeLayer.removeLayer(marker);
              trailLayer.removeLayer(trail);
              planes.delete(hex);
              alerted.delete(hex);
            }
          }
          setCount(aircraft.length);
        } catch {}
      }

      unsubscribe = subscribeFlights(refresh);
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
      toastTimers.forEach(clearTimeout);
      mapInstance.current?.remove();
      mapInstance.current = null;
    };
  }, []);

  return (
    <div className="w-full max-w-[800px]">
      <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
      <style>{`
        .flightmap-emergency { border-radius: 9999px; animation: flightmap-pulse 1.2s ease-out infinite; }
        @keyframes flightmap-pulse {
          0% { box-shadow: 0 0 0 0 rgba(255, 31, 31, 0.7); }
          100% { box-shadow: 0 0 0 14px rgba(255, 31, 31, 0); }
        }
      `}</style>
      <div
        ref={mapRef}
        style={{ height: '600px', width: '100%' }}
        className="rounded-lg overflow-hidden border border-base-300"
      />
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/50 mt-2">
        {LEGEND.map(({ color, label }) => (
          <span key={label} className="flex items-center gap-1">
            <span className="inline-block w-3 h-3 rounded-full" style={{ background: color }} /> {label}
          </span>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/50 mt-1">
        {Object.values(SHAPES).map((shape) => (
          <span key={shape.label} className="flex items-center gap-1">
            <span dangerouslySetInnerHTML={{ __html: shapeSvg(shape, 14, 'currentColor', 'none', 0) }} /> {shape.label}
          </span>
        ))}
      </div>
      <div className="text-xs text-base-content/50 mt-1">
        {count == null ? 'Loading aircraft…' : `${count} aircraft on map`} · rings every 50 NM
      </div>
      {toasts.length > 0 && (
        <div className="toast toast-end z-[1000]">
          {toasts.map(t => (
            <div key={t.id} className="alert alert-info shadow-lg">
              <span>✈️ {t.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
