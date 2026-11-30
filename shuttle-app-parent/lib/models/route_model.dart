class RouteStop {
  final int? id; // 원아 번호 (기사 앱이 보낸 방문 순서와 맞출 때 쓴다)
  final String name;
  final String? rawName;
  final bool isMyChild;
  final double latitude;
  final double longitude;
  final String? address;
  final String? expectedTime;

  RouteStop({
    this.id,
    required this.name,
    this.rawName,
    this.isMyChild = false,
    required this.latitude,
    required this.longitude,
    this.address,
    this.expectedTime,
  });

  factory RouteStop.fromJson(Map<String, dynamic> json) {
    double parseCoord(dynamic val) {
      if (val is num) return val.toDouble();
      return double.tryParse(val?.toString() ?? '0') ?? 0.0;
    }

    return RouteStop(
      id: int.tryParse('${json['id'] ?? ''}'),
      name: json['name'] ?? json['title'] ?? '',
      rawName: json['rawName'],
      isMyChild: json['isMyChild'] == true,
      latitude: parseCoord(json['latitude'] ?? json['lat']),
      longitude: parseCoord(json['longitude'] ?? json['lng']),
      address: json['address'],
      expectedTime: json['expectedTime'],
    );
  }
}

class RouteDataModel {
  final int? vehicleId;
  final String? academyName;
  final double? academyLat;
  final double? academyLng;
  final List<RouteStop> stops;
  final List<Map<String, dynamic>> routePoints;
  final RouteStop? myChildStop;

  RouteDataModel({
    this.vehicleId,
    this.academyName,
    this.academyLat,
    this.academyLng,
    required this.stops,
    required this.routePoints,
    this.myChildStop,
  });

  factory RouteDataModel.fromJson(Map<String, dynamic> json) {
    final academy = json['academy'] as Map<String, dynamic>?;
    final rawStops = json['stops'] as List<dynamic>? ?? [];
    final rawPoints = json['routePoints'] as List<dynamic>? ?? [];
    final rawMyChild = json['myChildStop'] as Map<String, dynamic>?;

    double? parseCoord(dynamic val) {
      if (val == null) return null;
      if (val is num) return val.toDouble();
      return double.tryParse(val.toString());
    }

    final stopsList = rawStops
        .whereType<Map>()
        .map((s) => RouteStop.fromJson(Map<String, dynamic>.from(s)))
        .toList();

    return RouteDataModel(
      vehicleId: json['vehicleId'] is int
          ? json['vehicleId']
          : int.tryParse(json['vehicleId']?.toString() ?? ''),
      academyName: academy?['name'] ?? json['academyName']?.toString(),
      academyLat: parseCoord(academy?['latitude'] ?? json['academyLat']),
      academyLng: parseCoord(academy?['longitude'] ?? json['academyLng']),
      stops: stopsList,
      routePoints: rawPoints
          .map((p) => p is Map<String, dynamic> ? p : <String, dynamic>{})
          .toList(),
      myChildStop: rawMyChild != null
          ? RouteStop.fromJson(rawMyChild)
          : stopsList.cast<RouteStop?>().firstWhere((s) => s?.isMyChild == true, orElse: () => null),
    );
  }
}
