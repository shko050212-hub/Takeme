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
  final List<Function(Map<String, dynamic>)> _notificationCallbacks = [];
  int? _joinedVehicleId;
  final Set<int> _joinedChatRooms = {};
  bool get isConnected => _socket?.connected ?? false;

  void connect(String? token) {
    if (_socket != null && _socket!.connected) return;

    final options = io_client.OptionBuilder()
        .setTransports(['websocket'])
        .disableAutoConnect();

    if (token != null && token.isNotEmpty) {
      options.setAuth({'token': token});
    }

    _socket = io_client.io(AppConfig.apiHost, options.build());

    _attachRoomUpdated();
    _socket!.onConnect((_) {
      debugPrint('Socket connected: ${_socket!.id}');
      if (_joinedVehicleId != null) {
        _socket?.emit('joinVehicleRoom', {'vehicleId': _joinedVehicleId});
      }
      for (final rId in _joinedChatRooms) {
        _socket?.emit('joinChatRoom', {'roomId': rId});
      }
    });

    _socket!.off('notificationReceived');
    _socket!.on('notificationReceived', (data) {
      debugPrint('[Socket] notificationReceived: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      if (map.isNotEmpty) {
        final title = map['title']?.toString() ?? 'TakeMe 알림';
        final message = (map['message'] ?? map['body'])?.toString().trim() ?? '';
        if (message.isNotEmpty) {
          PushNotificationService().showNotification(
            title: title,
            body: message,
            payload: jsonEncode(map),
          );
        }
      }
      for (final cb in List<Function(Map<String, dynamic>)>.from(_notificationCallbacks)) {
        try {
          cb(map);
        } catch (e) {
          debugPrint('[Socket] notification callback error: $e');
        }
      }
    });

    _socket!.onDisconnect((_) {
      debugPrint('Socket disconnected');
    });

    _socket!.connect();
  }

  void joinVehicleRoom(int vehicleId) {
    _joinedVehicleId = vehicleId;
    _socket?.emit('joinVehicleRoom', {'vehicleId': vehicleId});
  }

  void leaveVehicleRoom(int vehicleId) {
    if (_joinedVehicleId == vehicleId) _joinedVehicleId = null;
    _socket?.emit('leaveVehicleRoom', {'vehicleId': vehicleId});
  }

  void sendLocationUpdate({
    required int vehicleId,
    required double lat,
    required double lng,
  }) {
    // 서버(location.gateway.ts)가 받는 이벤트 이름은 'driverLocationUpdate'
    // (예전 'updateLocation'은 서버에 없는 이름이라 위치가 전달되지 않았음)
    _socket?.emit('driverLocationUpdate', {
      'vehicleId': vehicleId,
      'lat': lat,
      'lng': lng,
    });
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

  /// 내 아이 정류장까지 남은 정류장 수 (서버가 버스 위치가 올 때마다 보냄)
  void onBusProgress(Function(Map<String, dynamic> data) callback) {
    _socket?.off('busProgress');
    _socket?.on('busProgress', (data) {
      if (data is Map) callback(Map<String, dynamic>.from(data));
    });
  }

  /// 내 아이 정류장 도착 임박(SOON) / 유치원 도착(ARRIVED_ACADEMY) 알림 (서버가 그 원아 학부모에게만 보냄)
  void onBusArriving(Function(Map<String, dynamic> data) callback) {
    _socket?.off('busArriving');
    _socket?.on('busArriving', (data) {
      if (data is Map) callback(Map<String, dynamic>.from(data));
    });
  }

  /// 차량 운행 시작/종료 (차량 방에 들어가면 현재 상태도 한 번 온다)
  void onVehicleOperatingStatus(Function(Map<String, dynamic> data) callback) {
    _socket?.off('vehicleOperatingStatus');
    _socket?.on('vehicleOperatingStatus', (data) {
      if (data is Map) callback(Map<String, dynamic>.from(data));
    });
  }

  void onChildBoardStatusChanged(Function(Map<String, dynamic> data) callback) {
    _socket?.off('childBoardStatusChanged');
    _socket?.off('globalChildBoardStatusChanged');
    _socket?.on('childBoardStatusChanged', (data) {
      if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
    _socket?.on('globalChildBoardStatusChanged', (data) {
      if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  void onChangeRequestDecided(Function(Map<String, dynamic> data) callback) {
    _socket?.off('changeRequestDecided');
    _socket?.on('changeRequestDecided', (data) {
      if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  void onNotificationReceived(Function(Map<String, dynamic> data) callback) {
    if (!_notificationCallbacks.contains(callback)) {
      _notificationCallbacks.add(callback);
    }
  }

  void offNotificationReceived(Function(Map<String, dynamic> data) callback) {
    _notificationCallbacks.remove(callback);
  }

  /// 기사 앱이 정한 정류장 방문 순서(원아 번호 목록). 운행 중 지도 번호표에 쓴다.
  void onStopOrderUpdated(Function(Map<String, dynamic> data) callback) {
    _socket?.off('stopOrderUpdated');
    _socket?.on('stopOrderUpdated', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  void onRoutePathUpdated(Function(Map<String, dynamic> data) callback) {
    _socket?.off('routePathUpdated');
    _socket?.on('routePathUpdated', (data) {
      if (data is Map<String, dynamic>) {
        callback(data);
      } else if (data is Map) {
        callback(Map<String, dynamic>.from(data));
      }
    });
  }

  void joinChatRoom(int roomId) {
    _joinedChatRooms.add(roomId);
    _socket?.emit('joinChatRoom', {'roomId': roomId});
  }

  void leaveChatRoom(int roomId) {
    _joinedChatRooms.remove(roomId);
    _socket?.emit('leaveChatRoom', {'roomId': roomId});
  }

  void onReceiveMessage(Function(Map<String, dynamic> data) callback) {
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
  }
}
