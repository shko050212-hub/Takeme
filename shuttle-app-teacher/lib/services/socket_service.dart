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
  String? _currentToken;
  bool get isConnected => _socket?.connected ?? false;

  /// 현재 사용자가 보고 있는 채팅방 ID (해당 방 메시지는 푸시 배너를 띄우지 않고 대화창에 실시간 표시)
  int? activeChatRoomId;
  int? _joinedVehicleId;

  // 이벤트 콜백 관리 리스트 (덮어쓰기로 인한 소멸 방지)
  final List<Function(Map<String, dynamic>)> _notificationCallbacks = [];
  final Map<String, Function(Map<String, dynamic>)> _roomUpdatedCallbacks = {};
  final List<Function(Map<String, dynamic>)> _receiveMessageCallbacks = [];
  final List<Function(Map<String, dynamic>)> _messagesReadCallbacks = [];
  final List<Function(Map<String, dynamic>)> _locationUpdatedCallbacks = [];
  final List<Function(Map<String, dynamic>)> _routePathUpdatedCallbacks = [];
  final List<Function(Map<String, dynamic>)> _changeRequestCallbacks = [];
  final List<Function(Map<String, dynamic>)> _studentStatusCallbacks = [];
  final List<Function(Map<String, dynamic>)> _attendanceCallbacks = [];
  final List<Function(Map<String, dynamic>)> _vehicleOperatingStatusCallbacks = [];

  void connect(String? token) {
    // 토큰이 변경되었거나 소켓이 없을 경우 재연결
    if (_socket != null && _socket!.connected && _currentToken == token) return;

    if (_socket != null) {
      try {
        _socket!.disconnect();
        _socket!.dispose();
      } catch (_) {}
      _socket = null;
    }
    _currentToken = token;

    final options = io_client.OptionBuilder()
        .setTransports(['websocket'])
        .enableAutoConnect()
        .enableReconnection();

    if (token != null && token.isNotEmpty) {
      options.setAuth({'token': token});
      options.setQuery({'token': token});
    }

    _socket = io_client.io(AppConfig.apiHost, options.build());

    _socket!.onConnect((_) {
      debugPrint('[Socket] Connected: ${_socket!.id}');
      joinAcademyRoom();
      if (_joinedVehicleId != null) {
        _socket?.emit('joinVehicleRoom', {'vehicleId': _joinedVehicleId});
      }
      if (activeChatRoomId != null) {
        _socket?.emit('joinChatRoom', {'roomId': activeChatRoomId});
      }
    });

    _socket!.onDisconnect((_) {
      debugPrint('[Socket] Disconnected');
    });

    // 1. notificationReceived (새 메시지 및 시스템 알림)
    _socket!.on('notificationReceived', (data) {
      debugPrint('[Socket] notificationReceived: $data');
      if (data is Map<String, dynamic> || data is Map) {
        final map = Map<String, dynamic>.from(data as Map);
        final title = map['title']?.toString() ?? 'TakeMe 알림';
        final message = (map['message'] ?? map['body'])?.toString().trim() ?? '';
        if (message.isEmpty) return;
        final roomId = int.tryParse(map['roomId']?.toString() ?? '');

        // 현재 보고 있는 채팅방이 아니면 상단 푸시 알림 배너 팝업 발생!
        if (roomId == null || roomId != activeChatRoomId) {
          PushNotificationService().showNotification(
            title: title,
            body: message,
            payload: jsonEncode(map),
          );
        }

        // 채팅방 보고 있는 중이라면 receiveMessage 콜백으로도 전달하여 실시간 표시
        if (roomId != null && roomId == activeChatRoomId) {
          for (final cb in List.from(_receiveMessageCallbacks)) {
            try {
              cb(map);
            } catch (e) {
              debugPrint('[Socket] receiveMessage callback error: $e');
            }
          }
        }

        // 등록된 알림 콜백들 실행 (뱃지 카운트 갱신 등)
        for (final cb in List.from(_notificationCallbacks)) {
          try {
            cb(map);
          } catch (e) {
            debugPrint('[Socket] notification callback error: $e');
          }
        }
      }
    });

    // 2. roomUpdated (대화방 목록 및 안 읽은 수 갱신)
    _socket!.on('roomUpdated', (data) {
      debugPrint('[Socket] roomUpdated: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      for (final cb in List.from(_roomUpdatedCallbacks.values)) {
        try {
          cb(map);
        } catch (e) {
          debugPrint('[Socket] roomUpdated callback error: $e');
        }
      }
    });

    // 3. receiveMessage (채팅방 내 실시간 메시지 수신)
    _socket!.on('receiveMessage', (data) {
      debugPrint('[Socket] receiveMessage: $data');
      if (data is Map<String, dynamic> || data is Map) {
        final map = Map<String, dynamic>.from(data as Map);
        for (final cb in List.from(_receiveMessageCallbacks)) {
          try {
            cb(map);
          } catch (e) {
            debugPrint('[Socket] receiveMessage callback error: $e');
          }
        }
      }
    });

    // 4. messagesRead (상대방 읽음 상태 실시간 반영)
    _socket!.on('messagesRead', (data) {
      if (data is Map<String, dynamic> || data is Map) {
        final map = Map<String, dynamic>.from(data as Map);
        for (final cb in List.from(_messagesReadCallbacks)) {
          try {
            cb(map);
          } catch (e) {
            debugPrint('[Socket] messagesRead callback error: $e');
          }
        }
      }
    });

    // 5. locationUpdated
    _socket!.on('locationUpdated', (data) {
      if (data is Map<String, dynamic> || data is Map) {
        final map = Map<String, dynamic>.from(data as Map);
        for (final cb in List.from(_locationUpdatedCallbacks)) {
          try {
            cb(map);
          } catch (_) {}
        }
      }
    });

    // 6. routePathUpdated
    _socket!.on('routePathUpdated', (data) {
      if (data is Map<String, dynamic> || data is Map) {
        final map = Map<String, dynamic>.from(data as Map);
        for (final cb in List.from(_routePathUpdatedCallbacks)) {
          try {
            cb(map);
          } catch (_) {}
        }
      }
    });

    // 7. changeRequest events (신규 신청, 승인/반려, 취소)
    void handleRequestUpdate(dynamic data) {
      debugPrint('[Socket] changeRequest event: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      for (final cb in List.from(_changeRequestCallbacks)) {
        try {
          cb(map);
        } catch (_) {}
      }
    }
    _socket!.on('changeRequestCreated', handleRequestUpdate);
    _socket!.on('changeRequestDecided', handleRequestUpdate);
    _socket!.on('changeRequestCancelled', handleRequestUpdate);

    // 8. studentStatusChanged & childBoardStatusChanged (원아 출결/승하차 상태 변경)
    void handleStudentStatus(dynamic data) {
      debugPrint('[Socket] studentStatus/childBoardStatusChanged: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      for (final cb in List.from(_studentStatusCallbacks)) {
        try {
          cb(map);
        } catch (_) {}
      }
    }
    _socket!.on('studentStatusChanged', handleStudentStatus);
    _socket!.on('childBoardStatusChanged', handleStudentStatus);

    // 8-2. academyArrivalSoon (유치원 도착 5분 전 지오펜싱 알림)
    _socket!.on('academyArrivalSoon', (data) {
      debugPrint('[Socket] academyArrivalSoon: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      final busNumber = map['busNumber']?.toString() ?? '통학버스';
      final mins = map['etaMinutes'] ?? 5;
      final msg = map['message']?.toString() ?? '$busNumber가 약 $mins분 후 도착 예정입니다. 마중 준비해 주세요.';
      PushNotificationService().showNotification(
        title: '$busNumber 도착 임박',
        body: msg,
        payload: jsonEncode(map),
      );
      for (final cb in List.from(_notificationCallbacks)) {
        try {
          cb({...map, 'type': 'ARRIVAL_SOON', 'title': '$busNumber 도착 임박', 'message': msg});
        } catch (_) {}
      }
      for (final cb in List.from(_studentStatusCallbacks)) {
        try {
          cb(map);
        } catch (_) {}
      }
    });

    // 8-3. allStudentsBoarded (차량 전원 탑승 완료 알림)
    _socket!.on('allStudentsBoarded', (data) {
      debugPrint('[Socket] allStudentsBoarded: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      final busNumber = (map['busNumber'] ?? map['vehicleName'])?.toString() ?? '통학버스';
      final msg = map['message']?.toString() ?? '$busNumber 전체 원아가 탑승 완료했습니다.';
      PushNotificationService().showNotification(
        title: '$busNumber 전원 탑승 완료',
        body: msg,
        payload: jsonEncode(map),
      );
      for (final cb in List.from(_notificationCallbacks)) {
        try {
          cb({...map, 'type': 'ALL_BOARDED', 'title': '$busNumber 전원 탑승 완료', 'message': msg});
        } catch (_) {}
      }
      for (final cb in List.from(_studentStatusCallbacks)) {
        try {
          cb(map);
        } catch (_) {}
      }
    });

    // 9. attendanceSubmitted (출석부 제출)
    _socket!.on('attendanceSubmitted', (data) {
      debugPrint('[Socket] attendanceSubmitted: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      for (final cb in List.from(_attendanceCallbacks)) {
        try {
          cb(map);
        } catch (_) {}
      }
    });

    // 10. vehicleOperatingStatus (차량 운행 상태 변경: 시작/종료)
    _socket!.on('vehicleOperatingStatus', (data) {
      debugPrint('[Socket] vehicleOperatingStatus: $data');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      for (final cb in List.from(_vehicleOperatingStatusCallbacks)) {
        try {
          cb(map);
        } catch (_) {}
      }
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
    _socket?.emit('driverLocationUpdate', {
      'vehicleId': vehicleId,
      'lat': lat,
      'lng': lng,
    });
  }

  void sendOperationStatus({required int vehicleId, required bool isOperating}) {
    _socket?.emit('driverOperationStatus', {
      'vehicleId': vehicleId,
      'isOperating': isOperating,
    });
  }

  void joinChatRoom(int roomId) {
    activeChatRoomId = roomId;
    _socket?.emit('joinChatRoom', {'roomId': roomId});
  }

  void leaveChatRoom(int roomId) {
    if (activeChatRoomId == roomId) {
      activeChatRoomId = null;
    }
    _socket?.emit('leaveChatRoom', {'roomId': roomId});
  }

  void onNotificationReceived(Function(Map<String, dynamic> data) callback) {
    if (!_notificationCallbacks.contains(callback)) {
      _notificationCallbacks.add(callback);
    }
  }

  void offNotificationReceived(Function(Map<String, dynamic> data) callback) {
    _notificationCallbacks.remove(callback);
  }

  void onRoomUpdated(Function(Map<String, dynamic> data) callback, {String? key}) {
    final k = (key != null && key.isNotEmpty) ? key : 'cb_${callback.hashCode}';
    _roomUpdatedCallbacks[k] = callback;
  }

  void onReceiveMessage(Function(Map<String, dynamic> data) callback) {
    _receiveMessageCallbacks.add(callback);
  }

  void onMessagesRead(Function(Map<String, dynamic> data) callback) {
    _messagesReadCallbacks.add(callback);
  }

  void onLocationUpdated(Function(Map<String, dynamic> data) callback) {
    _locationUpdatedCallbacks.add(callback);
  }

  void offLocationUpdated(Function(Map<String, dynamic> data) callback) {
    _locationUpdatedCallbacks.remove(callback);
  }

  void onRoutePathUpdated(Function(Map<String, dynamic> data) callback) {
    _routePathUpdatedCallbacks.add(callback);
  }

  void offRoutePathUpdated(Function(Map<String, dynamic> data) callback) {
    _routePathUpdatedCallbacks.remove(callback);
  }

  void offChatEvents() {
    _receiveMessageCallbacks.clear();
    _messagesReadCallbacks.clear();
  }

  /// 범용 이벤트 리스너 등록
  void on(String event, Function(dynamic data) callback) {
    _socket?.off(event);
    _socket?.on(event, (data) {
      if (data is Map && data is! Map<String, dynamic>) {
        callback(Map<String, dynamic>.from(data));
      } else {
        callback(data);
      }
    });
  }

  /// 범용 이벤트 리스너 해제
  void off(String event) {
    _socket?.off(event);
  }

  void joinAcademyRoom({int? academyId}) {
    final payload = <String, dynamic>{};
    if (academyId != null) payload['academyId'] = academyId;
    _socket?.emit('joinAcademyRoom', payload);
  }

  void leaveAcademyRoom({int? academyId}) {
    final payload = <String, dynamic>{};
    if (academyId != null) payload['academyId'] = academyId;
    _socket?.emit('leaveAcademyRoom', payload);
  }

  void onChangeRequestUpdated(Function(Map<String, dynamic> data) callback) {
    _changeRequestCallbacks.add(callback);
  }

  void offChangeRequestUpdated(Function(Map<String, dynamic> data) callback) {
    _changeRequestCallbacks.remove(callback);
  }

  void onStudentStatusChanged(Function(Map<String, dynamic> data) callback) {
    _studentStatusCallbacks.add(callback);
  }

  void offStudentStatusChanged(Function(Map<String, dynamic> data) callback) {
    _studentStatusCallbacks.remove(callback);
  }

  void onAttendanceSubmitted(Function(Map<String, dynamic> data) callback) {
    _attendanceCallbacks.add(callback);
  }

  void offAttendanceSubmitted(Function(Map<String, dynamic> data) callback) {
    _attendanceCallbacks.remove(callback);
  }

  void onVehicleOperatingStatus(Function(Map<String, dynamic> data) callback) {
    _vehicleOperatingStatusCallbacks.add(callback);
  }

  void offVehicleOperatingStatus(Function(Map<String, dynamic> data) callback) {
    _vehicleOperatingStatusCallbacks.remove(callback);
  }

  void offRoomUpdated([String? key]) {
    if (key != null && key.isNotEmpty) {
      _roomUpdatedCallbacks.remove(key);
    } else {
      _roomUpdatedCallbacks.clear();
    }
  }

  void disconnect() {
    activeChatRoomId = null;
    _joinedVehicleId = null;
    _notificationCallbacks.clear();
    _roomUpdatedCallbacks.clear();
    _receiveMessageCallbacks.clear();
    _messagesReadCallbacks.clear();
    _locationUpdatedCallbacks.clear();
    _routePathUpdatedCallbacks.clear();
    _changeRequestCallbacks.clear();
    _studentStatusCallbacks.clear();
    _attendanceCallbacks.clear();
    _vehicleOperatingStatusCallbacks.clear();
    _socket?.disconnect();
    _socket = null;
    _currentToken = null;
  }
}
