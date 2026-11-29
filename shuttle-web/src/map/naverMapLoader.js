// 네이버 지도(JavaScript API v3) 불러오기.
//
// 인증키(Client ID): 환경변수 VITE_NAVER_MAP_CLIENT_ID 또는 기본 키(rkujgmpp4p) 사용
const CLIENT_ID = (import.meta.env.VITE_NAVER_MAP_CLIENT_ID || 'rkujgmpp4p').trim();
const AUTH_FAIL_KEY = 'naverMapAuthFailed';

// 언제나 이전 실패 세션 스토리지를 지워 사용자 브라우저가 옛날 실패 상태에 갇히지 않도록 한다.
try {
  if (typeof window !== 'undefined') {
    sessionStorage.removeItem(AUTH_FAIL_KEY);
  }
} catch {}

export function isNaverMapEnabled() {
  if (typeof window === 'undefined') return false;
  if (window.__forceLeaflet === true) return false;
  return !!(window.naver && window.naver.maps && window.naver.maps.Map);
}

/** 앱을 그리기 전에 한 번 부른다. 네이버 지도를 쓸 수 있으면 true. */
export function loadNaverMap(timeoutMs = 6000) {
  if (typeof window === 'undefined') return Promise.resolve(false);
  window.__forceLeaflet = false;
  window.__useNaverMap = true;

  try {
    sessionStorage.removeItem(AUTH_FAIL_KEY);
  } catch {}

  // 이미 window.naver.maps 가 로드되어 있는 경우
  if (window.naver && window.naver.maps && window.naver.maps.Map) {
    return Promise.resolve(true);
  }

  // 네이버 지도 인증 실패 시 호출되는 전역 콜백 (NCP 콘솔의 Web 서비스 URL 미등록 등)
  window.navermap_authFailure = () => {
    console.warn(
      '[map] 네이버 지도 인증 실패: NCP 콘솔(https://console.ncloud.com) > AI·NAVER API > Application에서 Web 서비스 URL에 현재 주소(' +
        window.location.origin +
        ')를 등록해야 합니다.'
    );
    window.__forceLeaflet = true;
    window.__useNaverMap = false;
  };

  return new Promise((resolve) => {
    const done = (ok) => {
      window.__useNaverMap = ok;
      resolve(ok);
    };

    const timer = setTimeout(() => {
      console.warn('[map] 네이버 지도 로드 시간 초과, OpenStreetMap을 사용합니다.');
      done(false);
    }, timeoutMs);

    // 이미 존재하는 naver map script 태그 확인
    const existingScript = document.querySelector('script[src*="oapi.map.naver.com"]');
    if (existingScript) {
      if (window.naver && window.naver.maps && window.naver.maps.Map) {
        clearTimeout(timer);
        done(true);
        return;
      }
      existingScript.addEventListener('load', () => {
        clearTimeout(timer);
        done(!!(window.naver && window.naver.maps && window.naver.maps.Map));
      });
      existingScript.addEventListener('error', () => {
        clearTimeout(timer);
        done(false);
      });
      return;
    }

    const s = document.createElement('script');
    s.type = 'text/javascript';
    s.src = `https://oapi.map.naver.com/openapi/v3/maps.js?ncpKeyId=${encodeURIComponent(CLIENT_ID)}&submodules=geocoder,gl`;
    s.async = true;
    s.onload = () => {
      clearTimeout(timer);
      done(!!(window.naver && window.naver.maps && window.naver.maps.Map));
    };
    s.onerror = () => {
      clearTimeout(timer);
      console.warn('[map] 네이버 지도 스크립트를 불러오지 못해 OpenStreetMap을 사용합니다.');
      done(false);
    };
    document.head.appendChild(s);
  });
}
