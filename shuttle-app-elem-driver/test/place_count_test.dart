import 'package:flutter_test/flutter_test.dart';
import 'package:shuttle_app_driver/driver/geo.dart';
import 'package:shuttle_app_driver/driver/place_count.dart';

void main() {
  // 위도 0.0001도 ≈ 11m
  GeoPoint p(double dLat) => GeoPoint(37.5 + dLat, 127.0);

  test('아무도 없으면 0곳', () {
    expect(countPlaces([]), 0);
  });

  test('멀리 떨어진 정류장은 각각 한 곳', () {
    expect(countPlaces([p(0), p(0.01), p(0.02)]), 3);
  });

  test('30m 안에 붙어 있으면 한 곳으로 센다', () {
    expect(countPlaces([p(0), p(0.0001), p(0.0002)]), 1); // 0, 11m, 22m
  });

  test('이웃의 이웃도 이어서 한 곳 (0 - 22m - 44m)', () {
    expect(countPlaces([p(0), p(0.0002), p(0.0004)]), 1);
  });

  test('붙어 있는 두 곳과 떨어진 한 곳은 2곳', () {
    expect(countPlaces([p(0), p(0.0001), p(0.01)]), 2);
  });

  test('반경을 바꿀 수 있다', () {
    expect(countPlaces([p(0), p(0.0001)], radiusM: 5), 2);
  });
}
