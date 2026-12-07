import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:socket_io_client/socket_io_client.dart' as io_client;
import '../config.dart';
import 'push_notification_service.dart';

class SocketService {
  static final SocketService _instance = SocketService._internal();
  factory SocketService() => _instance;
  SocketService._internal();

  io_client.Socket? _socket;
  int? _joinedVehicleId;
  bool _everConnected = false;
  void Function()? _onReconnected;

  /// 끊겼다가 다시 연결됐을 때(처음 연결 제외) 불린다. 끊긴 동안 놓친 변경을 다시 받아 오는 데 쓴다.
  void onReconnected(void Function() callback) => _onReconnected = callback;

  /// 통신 끊김 시 위치를 모아두었다가 재연결 시 일괄 전송하는 오프라인 큐
  final List<Map<String, dynamic>> _offlineLocationQueue = [];

  bool get isConnected => _socket?.connected ?? false;
  int get queuedLocationCount => _offlineLocationQueue.length;

  String? _currentToken;

  void connect(String? token) {
    if (_socket != null && _socket!.connected && _currentToken == token) return;
    if (_socket != null && _currentToken != token) {
      try {
        _socket!.dispose();
      } catch (_) {}
      _socket = null;
    }
    _currentToken = token;

    final options = io_client.OptionBuilder()
        .setTransports(['websocket'])
        .enableReconnection()
        .setReconnectionDelay(2000)
        .disableAutoConnect();

    if (token != null && token.isNotEmpty) {
      options.setAuth({'token': token});
      options.setQuery({'token': token});
    }

    _socket ??= io_client.io(AppConfig.apiHost, options.build());

    _attachRoomUpdated();
    _socket!.off('connect');
    _attachRoomUpdated();
    _socket!.onConnect((_) {
      debugPrint('Socket connected: ${_socket!.id}');
      if (_joinedVehicleId != null) {
        _socket?.emit('joinVehicleRoom', {'vehicleId': _joinedVehicleId});
      }
      _flushOfflineLocations();
      if (_everConnected) _onReconnected?.call();
      _everConnected = true;
    });

    _socket!.off('notificationReceived');
    _socket!.on('notificationReceived', (data) {
      debugPrint('[Socket] notificationReceived: $data');
      if (data is Map) {
        final map = Map<String, dynamic>.from(data);
        final title = map['title']?.toString() ?? 'TakeMe 알림';
        final message = (map['message'] ?? map['body'])?.toString().trim() ?? '';
        if (message.isEmpty) return;
        PushNotificationService().showNotification(
          title: title,
          body: message,
          payload: jsonEncode(map),
        );
      }
    });

    _socket!.off('disconnect');
    _socket!.onDisconnect((_) {
      debugPrint('Socket disconnected');
    });

    if (!_socket!.connected) {
      _socket!.connect();
    }
  }

  void _flushOfflineLocations() {
    if (!isConnected || _offlineLocationQueue.isEmpty) return;
    // 재연결 시 과거 좌표 수백 건 폭주/순간이동을 막기 위해 가장 최신 위치 1건만 전송
    final latest = _offlineLocationQueue.last;
    final dropped = _offlineLocationQueue.length - 1;
    _offlineLocationQueue.clear();
    _socket?.emit('driverLocationUpdate', latest);
    debugPrint('[socket] flushed latest offline location (skipped $dropped stale points)');
  }

  void joinVehicleRoom(int vehicleId) {
    _joinedVehicleId = vehicleId;
    _socket?.emit('joinVehicleRoom', {'vehicleId': vehicleId});
  }

  void leaveVehicleRoom(int vehicleId) {
    if (_joinedVehicleId == vehicleId) _joinedVehicleId = null;
    _socket?.emit('leaveVehicleRoom', {'vehicleId': vehicleId});
  }

  /// 위치 + 실제 도로 기준 남은 시간(ETA)·속도를 서버로 전송 (연결 끊김 시 큐에 저장 후 재연결 시 전송)
  void sendLocationUpdate({
    required int vehicleId,
    required double lat,
    required double lng,
    int? remainingSeconds,
    int? remainingMeters,
    String? nextStopName,
    int? nextStopStudentId,
    int? nextStopEtaSeconds,
    int? speedKmh,
  }) {
    final payload = <String, dynamic>{
      'vehicleId': vehicleId,
      'lat': lat,
      'lng': lng,
      'remainingSeconds': ?remainingSeconds,
      'remainingMeters': ?remainingMeters,
      'nextStopName': ?nextStopName,
      'nextStopStudentId': ?nextStopStudentId,
      'nextStopEtaSeconds': ?nextStopEtaSeconds,
      'speedKmh': ?speedKmh,
      'clientTimestamp': DateTime.now().toIso8601String(),
    };

    if (isConnected) {
      _flushOfflineLocations();
      _socket?.emit('driverLocationUpdate', payload);
    } else {
      if (_offlineLocationQueue.length >= 200) {
        _offlineLocationQueue.removeAt(0);
      }
      _offlineLocationQueue.add(payload);
    }
  }

  /// 차량선생님이 정류장에서 원아 탑승 완료 후 기사에게 "출발하셔도 됩니다" 신호 발송
  void sendReadyToDepart({required int vehicleId, String? stopName}) {
    final payload = <String, dynamic>{
      'vehicleId': vehicleId,
      if (stopName != null && stopName.isNotEmpty) 'stopName': stopName,
    };
    _socket?.emit('teacherReadyToDepart', payload);
  }

  /// 정류장 방문 순서(원아 번호 목록)를 서버에 알림 → 학부모 앱 지도 번호표
  void sendStopOrder({required int vehicleId, required List<int> order}) {
    _socket?.emit('driverStopOrder', {'vehicleId': vehicleId, 'order': order});
  }

  /// 운행 시작·종료를 서버에 알림 → 관리자 웹·학부모 앱에 '운행 중' 표시
  void sendOperationStatus({required int vehicleId, required bool isOperating}) {
    _socket?.emit('driverOperationStatus', {
      'vehicleId': vehicleId,
      'isOperating': isOperating,
    });
  }

  void onLocationUpdated(Function(Map<String, dynamic> data) callback) {
    _socket?.off('locationUpdated');
    _socket?.on('locationUpdated', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  /// 차량선생님 원아 상태(탑승/하차/인계/인계실패) 변경 이벤트 수신
  void onStudentStatusUpdated(Function(Map<String, dynamic> data) callback) {
    _socket?.off('studentStatusUpdated');
    _socket?.on('studentStatusUpdated', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  /// 원장 웹/학부모 결석·변경 시 푸시 알림 수신
  void onTeacherPush(Function(Map<String, dynamic> data) callback) {
    _socket?.off('teacherPush');
    _socket?.on('teacherPush', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      } else {
        callback(<String, dynamic>{});
      }
    });
  }

  /// 학부모 결석 신청 / 원장 탑승지 변경 / 차량선생님 탑승·결석 처리 시 경로 자동 갱신 신호 수신
  void onRouteUpdated(Function(Map<String, dynamic> data) callback) {
    _socket?.off('routeUpdated');
    _socket?.on('routeUpdated', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      } else {
        callback(<String, dynamic>{});
      }
    });
  }

  /// 차량선생님의 "출발하셔도 됩니다" 신호 수신 (기사 앱)
  void onDriverDepartSignal(Function(Map<String, dynamic> data) callback) {
    _socket?.off('driverDepartSignal');
    _socket?.on('driverDepartSignal', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      } else {
        callback(<String, dynamic>{});
      }
    });
  }

  /// 차량선생님 학부모 메시지 응답 등에 따른 기사 음성 안내 수신
  void onDriverTts(Function(Map<String, dynamic> data) callback) {
    _socket?.off('driverTTS');
    _socket?.on('driverTTS', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      } else {
        callback(<String, dynamic>{});
      }
    });
  }

  void onNotificationReceived(Function(Map<String, dynamic> data) callback) {
    _socket?.off('notificationReceived');
    _socket?.on('notificationReceived', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      } else {
        callback(<String, dynamic>{});
      }
    });
  }

  // ============================================================
  // Chat Realtime Socket Events
  // ============================================================

  void joinChatRoom(int roomId) {
    _socket?.emit('joinChatRoom', {'roomId': roomId});
  }

  void leaveChatRoom(int roomId) {
    _socket?.emit('leaveChatRoom', {'roomId': roomId});
  }

  void onReceiveMessage(Function(Map<String, dynamic> message) callback) {
    _socket?.off('receiveMessage');
    _socket?.on('receiveMessage', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  void onMessagesRead(Function(Map<String, dynamic> data) callback) {
    _socket?.off('messagesRead');
    _socket?.on('messagesRead', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  /// 대화방 변경(새 메시지·읽음 처리) 알림을 받을 화면들. 화면마다 key 를 다르게 주면
  /// 홈 화면 배지와 대화방 목록이 함께 받는다 (예전에는 나중에 등록한 화면만 받았다)
  final Map<String, Function(Map<String, dynamic> data)> _roomUpdatedListeners = {};

  void onRoomUpdated(Function(Map<String, dynamic> data) callback, {String key = 'default'}) {
    _roomUpdatedListeners[key] = callback;
    _attachRoomUpdated();
  }

  void offRoomUpdated(String key) => _roomUpdatedListeners.remove(key);

  void _attachRoomUpdated() {
    _socket?.off('roomUpdated');
    _socket?.on('roomUpdated', (data) {
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      for (final cb in List.of(_roomUpdatedListeners.values)) {
        cb(map);
      }
    });
  }

  void offChatEvents() {
    _socket?.off('receiveMessage');
    _socket?.off('messagesRead');
  }

  void disconnect() {
    _socket?.disconnect();
    _socket = null;
    _joinedVehicleId = null;
    _currentToken = null;
    _everConnected = false;
    _offlineLocationQueue.clear();
  }
}
