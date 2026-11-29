import 'geo.dart';

/// 가까이 붙어 있는 정류장(같은 아파트·같은 건물 등)을 '한 곳'으로 세어 남은 곳 수를 구한다.
/// 한 곳에서 여러 명이 타는 경우 "남은 5곳"이 실제로 차를 세울 곳 수와 맞게 하기 위해서다.
/// 서로 [radiusM] 이내이면 같은 곳이고, 이웃의 이웃도 이어서 하나로 본다.
int countPlaces(List<GeoPoint> points, {double radiusM = 30}) {
  final n = points.length;
  final parent = List<int>.generate(n, (i) => i);
  int find(int x) {
    while (parent[x] != x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  }

  for (var i = 0; i < n; i++) {
    for (var j = i + 1; j < n; j++) {
      if (distanceM(points[i], points[j]) <= radiusM) {
        parent[find(i)] = find(j);
      }
    }
  }
  return {for (var i = 0; i < n; i++) find(i)}.length;
}
