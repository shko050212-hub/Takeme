/* eslint-disable react-hooks/rules-of-hooks */
// 지도 부품 모음: react-leaflet 과 같은 이름·같은 사용법으로 쓰되,
// 네이버 지도를 쓸 수 있으면 네이버 지도로, 아니면 기존 OpenStreetMap(react-leaflet)으로 그린다.
//
// 화면 코드는 `from 'react-leaflet'` 대신 `from './map/MapKit'` 에서 가져오기만 하면 된다.
import { Component, createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as RL from 'react-leaflet';
import { isNaverMapEnabled } from './naverMapLoader';

const NaverMapCtx = createContext(null);
const OverlayCtx = createContext(null);
const FallbackToLeafletCtx = createContext(false);

class LeafletErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(err) {
    console.warn('[map] 지도 렌더링 중 오류 발생:', err);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f8fafc', color: '#64748b', fontSize: '13px' }}>
          지도를 불러오는 중 문제가 발생했습니다.
        </div>
      );
    }
    return this.props.children;
  }
}

class MapErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(err) {
    console.warn('[map] 네이버 지도 렌더링 중 오류 발생, OpenStreetMap으로 안전하게 전환합니다:', err);
  }
  render() {
    if (this.state.hasError) {
      const pass = this.props.passProps || {};
      const safeCenter = valid(pass.center)
        ? (Array.isArray(pass.center) ? [Number(pass.center[0]), Number(pass.center[1])] : [Number(pass.center.lat), Number(pass.center.lng)])
        : [37.5650, 126.9750];
      const safeProps = { ...pass, center: safeCenter };
      return (
        <FallbackToLeafletCtx.Provider value={true}>
          <RL.MapContainer {...safeProps}>
            <RL.TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
            {pass.children}
          </RL.MapContainer>
        </FallbackToLeafletCtx.Provider>
      );
    }
    return this.props.children;
  }
}

const nm = () => (typeof window !== 'undefined' ? window.naver?.maps : null);
const toLatLng = (p) => {
  if (!p) return null;
  try {
    const m = nm();
    if (!m || !m.LatLng) return null;
    if (Array.isArray(p)) return new m.LatLng(Number(p[0]), Number(p[1]));
    if (typeof p.lat === 'function') return p;
    return new m.LatLng(Number(p.lat), Number(p.lng));
  } catch {
    return null;
  }
};
const valid = (p) => {
  const ll = Array.isArray(p) ? p : p && [p.lat, p.lng];
  return ll && Number.isFinite(Number(ll[0])) && Number.isFinite(Number(ll[1])) && (Number(ll[0]) !== 0 || Number(ll[1]) !== 0);
};

/** Leaflet 의 bounds(LatLngBounds 또는 [[lat,lng],...]) → 네이버 LatLngBounds */
function toNaverBounds(b) {
  try {
    const m = nm();
    if (!m || !m.LatLngBounds || !m.LatLng) return null;
    let pts = [];
    if (Array.isArray(b)) pts = b;
    else if (b && typeof b.getSouthWest === 'function') {
      const sw = b.getSouthWest();
      const ne = b.getNorthEast();
      pts = [[sw.lat, sw.lng], [ne.lat, ne.lng]];
    }
    pts = pts.filter(valid);
    if (!pts.length) return null;
    let minLat = Infinity, minLng = Infinity, maxLat = -Infinity, maxLng = -Infinity;
    for (const p of pts) {
      const [la, ln] = Array.isArray(p) ? p : [p.lat, p.lng];
      minLat = Math.min(minLat, la); maxLat = Math.max(maxLat, la);
      minLng = Math.min(minLng, ln); maxLng = Math.max(maxLng, ln);
    }
    return new m.LatLngBounds(new m.LatLng(minLat, minLng), new m.LatLng(maxLat, maxLng));
  } catch {
    return null;
  }
}

const EVENT_MAP = { zoomend: 'zoom_changed', moveend: 'idle', click: 'click' };

/** 기존 코드가 쓰는 Leaflet 지도 기능(fitBounds·flyTo·setView·getZoom·on/off)을 네이버 지도로 흉내 낸다 */
function makeAdapter(map) {
  const listeners = new Map();
  return {
    raw: map,
    getZoom: () => {
      try {
        return typeof map?.getZoom === 'function' ? map.getZoom() : 14;
      } catch {
        return 14;
      }
    },
    setView: (center, zoom) => {
      try {
        if (!valid(center) || !map?.setCenter) return;
        const ll = toLatLng(center);
        if (ll) map.setCenter(ll);
        if (zoom != null && map.setZoom) map.setZoom(zoom, false);
      } catch (err) {
        console.warn('[map] setView error:', err);
      }
    },
    flyTo: (center, zoom) => {
      try {
        if (!valid(center) || !map?.morph) return;
        const ll = toLatLng(center);
        if (ll) map.morph(ll, zoom ?? (map.getZoom ? map.getZoom() : 14));
      } catch (err) {
        console.warn('[map] flyTo error:', err);
      }
    },
    fitBounds: (bounds, opts = {}) => {
      try {
        const nb = toNaverBounds(bounds);
        if (!nb || !map?.fitBounds) return;
        const pad = Array.isArray(opts.padding) ? opts.padding[0] : (opts.padding ?? 30);
        map.fitBounds(nb, { top: pad, right: pad, bottom: pad, left: pad });
        if (opts.maxZoom && map.getZoom && map.getZoom() > opts.maxZoom) map.setZoom(opts.maxZoom, false);
      } catch (err) {
        console.warn('[map] fitBounds error:', err);
      }
    },
    getPanes: () => {
      try {
        const p = map?.getPanes ? map.getPanes() : {};
        const el = map?.getElement ? map.getElement() : null;
        return {
          ...p,
          overlayPane: p.overlayLayer || el,
          overlayLayer: p.overlayLayer || el,
        };
      } catch {
        return {};
      }
    },
    on: (names, fn) => {
      try {
        const m = nm();
        if (!m?.Event || !map) return;
        for (const n of String(names).split(/\s+/)) {
          const ev = EVENT_MAP[n];
          if (!ev) continue;
          const l = m.Event.addListener(map, ev, fn);
          if (!listeners.has(fn)) listeners.set(fn, []);
          listeners.get(fn).push(l);
        }
      } catch (err) {
        console.warn('[map] adapter on error:', err);
      }
    },
    off: (_names, fn) => {
      try {
        const m = nm();
        if (!m?.Event) return;
        (listeners.get(fn) || []).forEach((l) => m.Event.removeListener(l));
        listeners.delete(fn);
      } catch (err) {
        console.warn('[map] adapter off error:', err);
      }
    },
  };
}

const STYLE_ID = (import.meta.env.VITE_NAVER_MAP_STYLE_ID || '156919ba-87de-4b88-bc22-2ff9f81327f3').trim();

// ─────────────────────────── 지도 ───────────────────────────

function NaverMapContainer({ center, zoom = 14, className, style, children, scrollWheelZoom, dragging, doubleClickZoom, zoomControl }) {
  const divRef = useRef(null);
  const [ctx, setCtx] = useState(null);

  useEffect(() => {
    if (!divRef.current) return undefined;
    try {
      const m = nm();
      if (!m?.Map) return undefined;

      const baseOptions = {
        center: valid(center) ? toLatLng(center) : (m.LatLng ? new m.LatLng(37.565, 126.975) : null),
        zoom,
        scrollWheel: scrollWheelZoom !== false,
        draggable: dragging !== false,
        pinchZoom: dragging !== false,
        disableDoubleClickZoom: doubleClickZoom === false,
        zoomControl: zoomControl !== false,
        zoomControlOptions: m.Position && m.ZoomControlStyle ? { position: m.Position.TOP_RIGHT, style: m.ZoomControlStyle.SMALL } : undefined,
        mapDataControl: false,
        scaleControl: false,
        logoControlOptions: m.Position ? { position: m.Position.BOTTOM_LEFT } : undefined,
      };

      let map;
      if (STYLE_ID) {
        try {
          map = new m.Map(divRef.current, {
            ...baseOptions,
            gl: true,
            customStyleId: STYLE_ID,
          });
        } catch (glErr) {
          console.warn('[map] Naver GL custom style init failed, falling back to standard Naver map:', glErr);
          map = new m.Map(divRef.current, baseOptions);
        }
      } else {
        map = new m.Map(divRef.current, baseOptions);
      }

      setCtx({ map, adapter: makeAdapter(map) });
      return () => {
        setCtx(null);
        try {
          if (typeof map?.destroy === 'function') map.destroy();
        } catch {}
      };
    } catch (err) {
      console.warn('[map] NaverMapContainer 생성 실패:', err);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div ref={divRef} className={className} style={{ width: '100%', height: '100%', ...style }}>
      {ctx && <NaverMapCtx.Provider value={ctx}>{children}</NaverMapCtx.Provider>}
    </div>
  );
}

export function MapContainer(props) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  const rawCenter = props?.center;
  const safeCenter = valid(rawCenter)
    ? (Array.isArray(rawCenter) ? [Number(rawCenter[0]), Number(rawCenter[1])] : [Number(rawCenter.lat), Number(rawCenter.lng)])
    : [37.5650, 126.9750];
  const safeProps = { ...props, center: safeCenter };

  if (!forceLeaflet && isNaverMapEnabled()) {
    return (
      <LeafletErrorBoundary>
        <MapErrorBoundary passProps={safeProps}>
          <NaverMapContainer {...safeProps} />
        </MapErrorBoundary>
      </LeafletErrorBoundary>
    );
  }
  return (
    <LeafletErrorBoundary>
      <RL.MapContainer {...safeProps} />
    </LeafletErrorBoundary>
  );
}

export function TileLayer(props) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  return (!forceLeaflet && isNaverMapEnabled()) ? null : <RL.TileLayer {...props} />;
}

export function useMap() {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  if (forceLeaflet || !isNaverMapEnabled()) return RL.useMap();
  const c = useContext(NaverMapCtx);
  return c?.adapter || RL.useMap();
}

export function useMapEvents(handlers) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  if (forceLeaflet || !isNaverMapEnabled()) return RL.useMapEvents(handlers);
  const ctx = useContext(NaverMapCtx);
  if (!ctx) return null;
  const { map, adapter } = ctx;
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    try {
      const m = nm();
      if (!m?.Event || !map) return undefined;
      const l = m.Event.addListener(map, 'click', (e) => {
        try {
          ref.current?.click?.({ latlng: { lat: e.coord.lat(), lng: e.coord.lng() } });
        } catch {}
      });
      return () => {
        try {
          m.Event.removeListener(l);
        } catch {}
      };
    } catch (err) {
      console.warn('[map] useMapEvents click error:', err);
    }
  }, [map]);
  return adapter;
}

// ─────────────────────────── 마커 ───────────────────────────

function toNaverIcon(icon) {
  try {
    const o = icon?.options;
    if (!o || o.html == null) return undefined;
    const m = nm();
    if (!m?.Size || !m?.Point) return undefined;
    const [w, h] = o.iconSize || [24, 24];
    const [ax, ay] = o.iconAnchor || [w / 2, h / 2];
    const html = typeof o.html === 'string' ? o.html : o.html.outerHTML;
    return {
      content: `<div class="${o.className || ''}" style="width:${w}px;height:${h}px;">${html}</div>`,
      size: new m.Size(w, h),
      anchor: new m.Point(ax, ay),
    };
  } catch {
    return undefined;
  }
}

function NaverMarker({ position, icon, draggable, eventHandlers, zIndexOffset, children }) {
  const ctx = useContext(NaverMapCtx);
  const map = ctx?.map;
  const [marker, setMarker] = useState(null);
  const handlersRef = useRef(eventHandlers);
  handlersRef.current = eventHandlers;

  useEffect(() => {
    if (!valid(position) || !map) return undefined;
    try {
      const m = nm();
      if (!m?.Marker || !m?.Event) return undefined;
      const markerInstance = new m.Marker({ map, position: toLatLng(position), icon: toNaverIcon(icon), draggable: !!draggable, zIndex: zIndexOffset || 0 });
      const fake = () => ({ target: { getLatLng: () => ({ lat: markerInstance.getPosition().lat(), lng: markerInstance.getPosition().lng() }) } });
      const ls = [
        m.Event.addListener(markerInstance, 'dragend', () => handlersRef.current?.dragend?.(fake())),
        m.Event.addListener(markerInstance, 'click', () => handlersRef.current?.click?.(fake())),
      ];
      setMarker(markerInstance);
      return () => {
        try {
          ls.forEach((l) => m.Event?.removeListener?.(l));
          markerInstance.setMap(null);
        } catch {}
        setMarker(null);
      };
    } catch (err) {
      console.warn('[map] NaverMarker 생성 오류:', err);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, valid(position)]);

  useEffect(() => {
    try {
      if (marker && valid(position)) marker.setPosition(toLatLng(position));
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marker, Array.isArray(position) ? position[0] : position?.lat, Array.isArray(position) ? position[1] : position?.lng]);

  useEffect(() => {
    try {
      if (marker) marker.setIcon(toNaverIcon(icon));
    } catch {}
  }, [marker, icon]);

  useEffect(() => {
    try {
      if (marker) marker.setDraggable(!!draggable);
    } catch {}
  }, [marker, draggable]);

  const ov = useMemo(() => (marker ? { overlay: marker, kind: 'marker' } : null), [marker]);
  return ov ? <OverlayCtx.Provider value={ov}>{children}</OverlayCtx.Provider> : null;
}

export function Marker(props) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  if (!valid(props?.position)) return null;
  const pLat = Number(Array.isArray(props.position) ? props.position[0] : props.position.lat);
  const pLng = Number(Array.isArray(props.position) ? props.position[1] : props.position.lng);
  if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return null;
  const safeProps = { ...props, position: [pLat, pLng] };
  return (!forceLeaflet && isNaverMapEnabled()) ? <NaverMarker {...safeProps} /> : <RL.Marker {...safeProps} />;
}

// ─────────────────────────── 구역(다각형) ───────────────────────────

function polygonOptions(pathOptions = {}) {
  const color = pathOptions.color || '#2563eb';
  return {
    strokeColor: color,
    strokeWeight: pathOptions.weight ?? 2.5,
    strokeOpacity: pathOptions.opacity ?? 1,
    strokeStyle: pathOptions.dashArray ? 'shortdash' : 'solid',
    fillColor: pathOptions.fillColor || color,
    fillOpacity: pathOptions.fillOpacity ?? 0.2,
  };
}

function syncPolygonPattern(poly, pathOptions) {
  if (!poly) return;
  try {
    const el = (typeof poly.getElement === 'function' ? poly.getElement() : null) || poly._shapeElement;
    const isHatched = String(pathOptions?.fillColor || '').startsWith('url(');

    const svg = el?.ownerSVGElement || el?.closest?.('svg') || document.querySelector('svg');
    if (svg) {
      let defs = svg.querySelector('defs#naver-hatched-defs');
      if (!defs) {
        defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
        defs.setAttribute('id', 'naver-hatched-defs');
        svg.insertBefore(defs, svg.firstChild);
      }
      const globalPatterns = document.querySelectorAll('svg pattern[id^="stripe-pattern-"]');
      globalPatterns.forEach((p) => {
        if (!defs.querySelector(`#${p.id}`)) {
          defs.appendChild(p.cloneNode(true));
        }
      });
    }

    if (el) {
      if (isHatched) {
        el.setAttribute('fill', pathOptions.fillColor);
        el.style.fill = pathOptions.fillColor;
        if (pathOptions.fillOpacity != null) {
          el.setAttribute('fill-opacity', String(pathOptions.fillOpacity));
          el.style.fillOpacity = String(pathOptions.fillOpacity);
        }
      }
      if (!pathOptions?.dashArray) {
        el.removeAttribute('stroke-dasharray');
        el.style.strokeDasharray = 'none';
      }
    }
  } catch (err) {
    // ignore
  }
}

function NaverPolygon({ positions, pathOptions, children }) {
  const ctx = useContext(NaverMapCtx);
  const map = ctx?.map;
  const [poly, setPoly] = useState(null);

  useEffect(() => {
    if (!map) return undefined;
    try {
      const m = nm();
      if (!m?.Polygon) return undefined;
      const p = new m.Polygon({ map, paths: [[]], clickable: true, ...polygonOptions(pathOptions) });
      setPoly(p);
      syncPolygonPattern(p, pathOptions);
      const timer = setTimeout(() => syncPolygonPattern(p, pathOptions), 50);
      return () => {
        clearTimeout(timer);
        try { p.setMap(null); } catch {}
        setPoly(null);
      };
    } catch (err) {
      console.warn('[map] NaverPolygon 생성 오류:', err);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    try {
      if (poly) poly.setPaths([(positions || []).filter(valid).map(toLatLng)]);
    } catch {}
  }, [poly, positions]);

  useEffect(() => {
    try {
      if (poly) {
        poly.setOptions(polygonOptions(pathOptions));
        syncPolygonPattern(poly, pathOptions);
        const timer = setTimeout(() => syncPolygonPattern(poly, pathOptions), 50);
        return () => clearTimeout(timer);
      }
    } catch {}
  }, [poly, pathOptions]);

  useEffect(() => {
    try {
      const m = nm();
      if (!poly || !map || !m?.Event) return undefined;
      const update = () => syncPolygonPattern(poly, pathOptions);
      const l1 = m.Event.addListener(map, 'idle', update);
      const l2 = m.Event.addListener(map, 'zoom_changed', update);
      return () => {
        try {
          m.Event.removeListener(l1);
          m.Event.removeListener(l2);
        } catch {}
      };
    } catch {}
  }, [poly, map, pathOptions]);

  const ov = useMemo(() => (poly ? { overlay: poly, kind: 'shape' } : null), [poly]);
  return ov ? <OverlayCtx.Provider value={ov}>{children}</OverlayCtx.Provider> : null;
}

export function Polygon(props) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  const safePositions = (props?.positions || [])
    .filter(valid)
    .map((p) => [
      Number(Array.isArray(p) ? p[0] : p.lat),
      Number(Array.isArray(p) ? p[1] : p.lng),
    ])
    .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng));
  if (safePositions.length < 3) return null;
  const safeProps = { ...props, positions: safePositions };
  return (!forceLeaflet && isNaverMapEnabled()) ? <NaverPolygon {...safeProps} /> : <RL.Polygon {...safeProps} />;
}

// ─────────────────────────── 경로선 (Polyline) ───────────────────────────

function polylineOptions(opts = {}) {
  const color = opts.color || '#2563eb';
  const weight = opts.weight != null ? Number(opts.weight) : 5;
  const opacity = opts.opacity != null ? Number(opts.opacity) : 0.9;
  const dashed = Boolean(opts.dashArray);
  return {
    strokeColor: color,
    strokeWeight: weight,
    strokeOpacity: opacity,
    strokeStyle: dashed ? 'shortdash' : 'solid',
    strokeLineCap: 'round',
    strokeLineJoin: 'round',
  };
}

function NaverPolyline({ positions, pathOptions }) {
  const ctx = useContext(NaverMapCtx);
  const map = ctx?.map;
  const [line, setLine] = useState(null);

  useEffect(() => {
    if (!map) return undefined;
    try {
      const m = nm();
      if (!m?.Polyline) return undefined;
      const pts = (positions || []).filter(valid).map(toLatLng).filter(Boolean);
      const pl = new m.Polyline({
        map,
        path: pts,
        ...polylineOptions(pathOptions || {}),
      });
      setLine(pl);
      return () => {
        try { pl.setMap(null); } catch {}
        setLine(null);
      };
    } catch (err) {
      console.warn('[map] NaverPolyline 생성 오류:', err);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    try {
      if (line && positions) {
        const pts = positions.filter(valid).map(toLatLng).filter(Boolean);
        line.setPath(pts);
      }
    } catch {}
  }, [line, positions]);

  useEffect(() => {
    try {
      if (line && pathOptions) line.setOptions(polylineOptions(pathOptions));
    } catch {}
  }, [line, pathOptions]);

  return null;
}

export function Polyline(props) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  const safePositions = (props?.positions || [])
    .filter(valid)
    .map((p) => [
      Number(Array.isArray(p) ? p[0] : p.lat),
      Number(Array.isArray(p) ? p[1] : p.lng),
    ])
    .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng));
  if (safePositions.length < 2) return null;
  const safeProps = { ...props, positions: safePositions };
  return (!forceLeaflet && isNaverMapEnabled()) ? <NaverPolyline {...safeProps} /> : <RL.Polyline {...safeProps} />;
}

// ─────────────────────────── 원 (Circle) ───────────────────────────

function NaverCircle({ center, radius, pathOptions, children }) {
  const ctx = useContext(NaverMapCtx);
  const map = ctx?.map;
  const [circ, setCirc] = useState(null);

  useEffect(() => {
    if (!valid(center) || !map) return undefined;
    try {
      const m = nm();
      if (!m?.Circle) return undefined;
      const c = new m.Circle({
        map,
        center: toLatLng(center),
        radius: Number(radius) || 1000,
        clickable: Boolean(children),
        ...polygonOptions(pathOptions || {}),
      });
      setCirc(c);
      return () => {
        try { c.setMap(null); } catch {}
        setCirc(null);
      };
    } catch (err) {
      console.warn('[map] NaverCircle 생성 오류:', err);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    try {
      if (circ && valid(center)) circ.setCenter(toLatLng(center));
    } catch {}
  }, [circ, center]);

  useEffect(() => {
    try {
      if (circ && radius) circ.setRadius(Number(radius));
    } catch {}
  }, [circ, radius]);

  useEffect(() => {
    try {
      if (circ && pathOptions) circ.setOptions(polygonOptions(pathOptions));
    } catch {}
  }, [circ, pathOptions]);

  const ov = useMemo(() => (circ ? { overlay: circ, kind: 'shape' } : null), [circ]);
  return ov ? <OverlayCtx.Provider value={ov}>{children}</OverlayCtx.Provider> : null;
}

export function Circle(props) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  if (!valid(props?.center)) return null;
  const cLat = Number(Array.isArray(props.center) ? props.center[0] : props.center.lat);
  const cLng = Number(Array.isArray(props.center) ? props.center[1] : props.center.lng);
  if (!Number.isFinite(cLat) || !Number.isFinite(cLng)) return null;
  const safeProps = { ...props, center: [cLat, cLng] };
  return (!forceLeaflet && isNaverMapEnabled()) ? <NaverCircle {...safeProps} /> : <RL.Circle {...safeProps} />;
}

// ─────────────────────────── 말풍선(팝업) ───────────────────────────

function NaverPopup({ children }) {
  const ctx = useContext(NaverMapCtx);
  const map = ctx?.map;
  const host = useContext(OverlayCtx);
  const [box] = useState(() => {
    const d = document.createElement('div');
    d.className = 'naver-popup';
    d.style.cssText = 'background:#fff;border-radius:12px;box-shadow:0 4px 16px rgba(0,0,0,.18);padding:8px 12px;font-size:13px;max-width:320px;';
    return d;
  });

  useEffect(() => {
    if (!host || !map) return undefined;
    try {
      const m = nm();
      if (!m?.InfoWindow || !m?.Size || !m?.Point || !m?.Event) return undefined;
      const iw = new m.InfoWindow({
        content: box,
        borderWidth: 0,
        backgroundColor: 'transparent',
        disableAnchor: false,
        anchorColor: '#fff',
        anchorSize: new m.Size(12, 8),
        pixelOffset: new m.Point(0, -4),
      });
      const onOpen = m.Event.addListener(host.overlay, 'click', (e) => {
        try {
          if (iw.getMap()) {
            iw.close();
            return;
          }
          if (host.kind === 'marker') iw.open(map, host.overlay);
          else iw.open(map, e.coord);
        } catch (err) {
          console.warn('[map] NaverPopup click error:', err);
        }
      });
      const onMapClick = m.Event.addListener(map, 'click', () => {
        try { iw.close(); } catch {}
      });
      return () => {
        try {
          m.Event.removeListener(onOpen);
          m.Event.removeListener(onMapClick);
          iw.close();
        } catch {}
      };
    } catch (err) {
      console.warn('[map] NaverPopup InfoWindow 초기화 오류:', err);
    }
  }, [host, map, box]);

  return createPortal(children, box);
}

export function Popup(props) {
  const forceLeaflet = useContext(FallbackToLeafletCtx);
  return (!forceLeaflet && isNaverMapEnabled()) ? <NaverPopup {...props} /> : <RL.Popup {...props} />;
}
