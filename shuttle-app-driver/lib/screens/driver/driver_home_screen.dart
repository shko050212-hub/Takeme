import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_tts/flutter_tts.dart';
import 'package:pointer_interceptor/pointer_interceptor.dart';
import 'package:socket_io_client/socket_io_client.dart' as io_client;

import '../../config.dart';
import '../../driver/driver_navigator.dart';
import '../../driver/geo.dart';
import '../../widgets/nav_map_view.dart';
import '../settings_screen.dart';
import '../login_screen.dart';
import '../../services/api_service.dart';
import '../../services/socket_service.dart';
import 'operation_log_screen.dart';
import '../chat/chat_conversation_screen.dart';
import '../chat/chat_room_list_screen.dart';
import '../../services/pending_photo.dart';

/// 기사 전용 화면 (팀 앱과 같은 크기·글꼴)
/// - 1단계(운행 준비): 전체 지도 + 하단 준비 패널('경로 탐색' 버튼)
/// - 2단계(경로 탐색·선택): 전체 경로 축소 보기 + 안전 경로/빠른 경로 비교 카드 + '운행 시작' 버튼
/// - 3단계(운행 중): 티맵 스타일 주행 화면
///   · 시속 5km 이상 주행 중 조작 잠금 & 화면 켜짐 유지
///   · 차량선생님 "출발하셔도 됩니다" 신호 수신 배너·음성
///   · 정차 지점 메모 음성·화면 안내
///   · 현재 속도 크게 표시 + 급정거·과속 자동 일지 기록
///   · 길게 눌러 작동하는 SOS 긴급 버튼
///   · 운행 종료 시 "차량 내부 확인 완료" 체크 필수
class DriverHomeScreen extends StatefulWidget {
  const DriverHomeScreen({super.key});

  @override
  State<DriverHomeScreen> createState() => _DriverHomeScreenState();
}

class _C {
  static const blue = Color(0xFF2563EB);
  static const blueDark = Color(0xFF1D4ED8);
  static const blueBg = Color(0xFFEFF6FF);
  static const green = Color(0xFF059669);
  static const red = Color(0xFFDC2626);
  static const orange = Color(0xFFEA580C);
  static const orangeBg = Color(0xFFFFF7ED);
  static const sky = Color(0xFF0EA5E9);
  static const slate800 = Color(0xFF1E293B);
  static const slate600 = Color(0xFF475569);
  static const slate500 = Color(0xFF64748B);
  static const slate300 = Color(0xFFCBD5E1);
  static const slate200 = Color(0xFFE2E8F0);
  static const slate100 = Color(0xFFF1F5F9);
}

class _DriverHomeScreenState extends State<DriverHomeScreen> with WidgetsBindingObserver {
  late final NavMapController _map;
  late final DriverNavigator _nav;
  final FlutterTts _flutterTts = FlutterTts();
  Timer? _ticker;

  io_client.Socket? _eventSocket; // 통학 변경 승인·알림 이벤트를 받는 소켓
  String? _changeBannerText;
  Timer? _changeBannerTimer;
  int _unreadMessengerCount = 0; // 메신저 안 읽은 수 (TakeMe 알림 포함)
  Timer? _notificationPollTimer;
  bool _isWaitingForAfternoonBoarding = false;
  Timer? _afternoonBoardingCheckTimer;

  Future<void> _loadUnreadCount() async {
    try {
      final count = await ApiService().getChatTotalUnreadCount();
      if (mounted) setState(() => _unreadMessengerCount = count);
    } catch (_) {}
  }

  void _showChangeBanner(String text) {
    _changeBannerTimer?.cancel();
    setState(() => _changeBannerText = text);
    _changeBannerTimer = Timer(const Duration(seconds: 3), () {
      if (mounted) {
        setState(() => _changeBannerText = null);
      }
    });
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _flutterTts.setLanguage('ko-KR');
    _flutterTts.setSpeechRate(0.5);
    _map = NavMapController();
    _nav = DriverNavigator(_map)..init();
    _initEventSocket();
    _loadUnreadCount();
    WidgetsBinding.instance.addPostFrameCallback((_) => _recoverLostPhoto());
    SocketService().connect(ApiService().token); // 이미 연결돼 있으면 그대로 둔다 (리스너를 등록하려면 소켓이 먼저 필요)
    SocketService().onRoomUpdated((_) {
      if (mounted) _loadUnreadCount();
    });
    _notificationPollTimer = Timer.periodic(const Duration(seconds: 30), (_) => _loadUnreadCount());
    _ticker = Timer.periodic(const Duration(seconds: 2), (_) {
      if (!mounted) return;
      if (_nav.driving) setState(() {});
    });
  }

  void _initEventSocket() {
    final token = ApiService().token;
    _eventSocket = io_client.io(
      AppConfig.apiHost,
      io_client.OptionBuilder()
          .setTransports(['websocket'])
          .enableReconnection()
          .setReconnectionDelay(2000)
          .setAuth({'token': token})
          .build(),
    );

    _eventSocket!.onConnect((_) {
      if (_nav.vehicleId != null) {
        _eventSocket!.emit('joinVehicleRoom', {'vehicleId': _nav.vehicleId});
      }
    });

    _eventSocket!.on('changeRequestDecided', (data) {
      if (!mounted) return;
      _loadUnreadCount();
      if (data is Map) {
        final vId = int.tryParse('${data['vehicleId'] ?? data['targetVehicleId'] ?? data['targetVehicle']?['id'] ?? ''}');
        if (_nav.vehicleId != null && vId != null && vId != _nav.vehicleId) return;
        final studentName = data['studentName']?.toString() ?? '원아';
        final status = data['status']?.toString();
        if (status == 'APPROVED') {
          final type = data['type']?.toString();
          String typeKr = '통학 변경';
          if (type == 'ABSENCE') {
            typeKr = '결석';
          } else if (type == 'INDIVIDUAL_DISMISSAL') {
            typeKr = '직접 하원';
          } else if (type == 'PICKUP') {
            typeKr = '보호자 픽업';
          } else if (type == 'NO_SHUTTLE') {
            typeKr = '셔틀 미탑승';
          } else if (type == 'ONE_TIME_BOARDING') {
            typeKr = '하루 탑승';
          } else if (type == 'CHANGE_LOCATION') {
            typeKr = '정류장 변경';
          }

          _showChangeBanner('$studentName 원아: $typeKr 승인 반영');
          _nav.refreshRouteFromServer(
            speak: true,
            customSpeakText: '$studentName 원아의 $typeKr 신청이 승인되어 경로를 갱신합니다.',
          );
        }
      }
    });

    _eventSocket!.on('notificationReceived', (_) {
      if (mounted) _loadUnreadCount();
    });

    _eventSocket!.on('allStudentsBoarded', (data) {
      if (!mounted) return;
      if (data is Map) {
        final vId = int.tryParse('${data['vehicleId'] ?? ''}');
        if (_nav.vehicleId != null && vId != null && vId != _nav.vehicleId) return;
      }
      _onAllStudentsBoardedEvent(data);
    });

    _eventSocket!.on('driverDepartSignal', (data) {
      if (!mounted) return;
      if (data is Map) {
        final vId = int.tryParse('${data['vehicleId'] ?? ''}');
        if (_nav.vehicleId != null && vId != null && vId != _nav.vehicleId) return;
        // 전원 탑승 완료 신호일 때만 하원 대기 다이얼로그를 닫고 자동 출발
        if (data['isAllBoarded'] != true) return;
      } else {
        return;
      }
      _onAllStudentsBoardedEvent(data);
    });
  }

  void _onAllStudentsBoardedEvent(dynamic data) {
    if (_isWaitingForAfternoonBoarding) {
      _finishWaitingAndStartRoute();
    }
  }

  Future<void> _finishWaitingAndStartRoute() async {
    _afternoonBoardingCheckTimer?.cancel();
    if (!_isWaitingForAfternoonBoarding) return;
    setState(() => _isWaitingForAfternoonBoarding = false);
    if (Navigator.canPop(context)) {
      Navigator.pop(context);
    }
    _flutterTts.speak('모든 원아가 탑승을 완료했습니다. 하원 운행 알고리즘을 시작합니다.');
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(
        content: Text('🎉 원아 전원 탑승 완료! 하원 운행을 시작합니다.'),
        backgroundColor: Color(0xFF10B981),
      ),
    );
    await _nav.refreshRouteFromServer(speak: false);
    await _nav.start();
  }

  Future<void> _handleStartDriving() async {
    if (_nav.busy || _nav.vehicleId == null) return;

    if (_nav.directionMode == 'AFTERNOON') {
      final user = ApiService().currentUser;
      if (user != null) {
        try {
          final students = await ApiService().getTeacherStudentsJson(user.email, mode: 'AFTERNOON');
          final unboarded = students.where((s) {
            final isAbsent = s['absent'] == true || s['boardStatus'] == 'ABSENT';
            final isBoarded = s['boarded'] == true || s['boardStatus'] == 'BOARDED';
            final isDropped = s['dropped'] == true || s['boardStatus'] == 'DROPPED';
            return !isAbsent && !isBoarded && !isDropped;
          }).toList();

          final boarded = students.where((s) => s['boarded'] == true || s['boardStatus'] == 'BOARDED').toList();

          if (unboarded.isNotEmpty || (boarded.isEmpty && students.isNotEmpty)) {
            _showAfternoonWaitingDialog();
            return;
          }
        } catch (_) {}
      }
    }

    await _nav.start();
  }

  void _showAfternoonWaitingDialog() {
    setState(() => _isWaitingForAfternoonBoarding = true);
    _flutterTts.speak('차량교사가 아이들을 태우고 있습니다. 잠시 기다려 주세요.');

    _afternoonBoardingCheckTimer?.cancel();
    _afternoonBoardingCheckTimer = Timer.periodic(const Duration(milliseconds: 2500), (t) async {
      final user = ApiService().currentUser;
      if (user == null || !_isWaitingForAfternoonBoarding) {
        t.cancel();
        return;
      }
      try {
        final students = await ApiService().getTeacherStudentsJson(user.email, mode: 'AFTERNOON');
        final unboarded = students.where((s) {
          final isAbsent = s['absent'] == true || s['boardStatus'] == 'ABSENT';
          final isBoarded = s['boarded'] == true || s['boardStatus'] == 'BOARDED';
          final isDropped = s['dropped'] == true || s['boardStatus'] == 'DROPPED';
          return !isAbsent && !isBoarded && !isDropped;
        }).toList();

        final boarded = students.where((s) => s['boarded'] == true || s['boardStatus'] == 'BOARDED').toList();

        if (unboarded.isEmpty && boarded.isNotEmpty) {
          t.cancel();
          _finishWaitingAndStartRoute();
        }
      } catch (_) {}
    });

    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => PopScope(
        canPop: false,
        child: AlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
          title: const Row(
            children: [
              Icon(Icons.departure_board, color: _C.blue, size: 26),
              SizedBox(width: 8),
              Text('하원 탑승 진행 중', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 18)),
            ],
          ),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const SizedBox(height: 12),
              const SizedBox(
                width: 52,
                height: 52,
                child: CircularProgressIndicator(strokeWidth: 4, color: _C.blue),
              ),
              const SizedBox(height: 20),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                decoration: BoxDecoration(
                  color: _C.blueBg,
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: _C.slate200),
                ),
                child: const Text(
                  '차량교사가 아이들을 태우고 있어요.\n잠시 기다려주세요.',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: _C.slate800, height: 1.4),
                ),
              ),
              const SizedBox(height: 12),
              const Text(
                '아이들이 모두 탑승하면 자동으로 경로 알고리즘이 시작됩니다.',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, color: _C.slate500),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () {
                _afternoonBoardingCheckTimer?.cancel();
                setState(() => _isWaitingForAfternoonBoarding = false);
                Navigator.pop(ctx);
              },
              child: const Text('대기 취소', style: TextStyle(color: _C.slate500, fontWeight: FontWeight.bold)),
            ),
          ],
        ),
      ),
    );
  }

  /// 카메라·갤러리를 여는 동안 앱이 종료됐다가 다시 켜진 경우: 보관된 사진을 찾아 원래 대화방으로 보내고 그 대화방을 연다
  Future<void> _recoverLostPhoto() async {
    final pending = await PendingPhoto.read();
    if (pending == null) return;
    final file = await PendingPhoto.lostFile();
    await PendingPhoto.clear();
    if (file == null || !mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    messenger.showSnackBar(const SnackBar(content: Text('찍은 사진을 보내는 중입니다...')));
    final result = await ApiService().sendChatPhoto(pending.roomId, file);
    if (!mounted) return;
    messenger.hideCurrentSnackBar();
    if (result == null) {
      messenger.showSnackBar(const SnackBar(content: Text('사진을 보내지 못했습니다. 대화방에서 다시 보내 주세요.')));
    }
    await Navigator.push(
      context,
      MaterialPageRoute(builder: (_) => ChatConversationScreen(roomId: pending.roomId, title: pending.title)),
    );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _nav.refreshOverlayPermission();
      _loadUnreadCount();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _ticker?.cancel();
    _notificationPollTimer?.cancel();
    _changeBannerTimer?.cancel();
    _afternoonBoardingCheckTimer?.cancel();
    _flutterTts.stop();
    _eventSocket?.disconnect();
    _eventSocket = null;
    _nav.dispose();
    super.dispose();
  }

  void _openLogs() {
    if (_nav.isMovingFast) {
      _nav.warnLockedWhileMoving();
      _showLockedToast();
      return;
    }
    Navigator.push(context, MaterialPageRoute(builder: (_) => const OperationLogScreen()));
  }

  void _showLockedToast() {
    ScaffoldMessenger.of(context).clearSnackBars();
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(
        content: Text('🔒 주행 중(시속 5km 이상)에는 안전을 위해 조작이 잠깁니다. 정차 후 이용해 주세요.'),
        backgroundColor: _C.slate800,
        duration: Duration(seconds: 2),
      ),
    );
  }

  /// 운행 종료 확인 창 — 법적 의무인 "차량 내부 확인 완료" 체크 한 번을 거쳐야 종료 가능
  Future<void> _confirmStop() async {
    _map.setInteractive(false);

    bool interiorChecked = false;
    final ok = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => PointerInterceptor(
        child: StatefulBuilder(
        builder: (ctx, setModalState) => AlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
          title: Row(
            children: [
              const Icon(Icons.directions_bus_filled, color: _C.blue, size: 22),
              const SizedBox(width: 8),
              Text(
                _nav.testMode ? '테스트 주행 종료' : '운행 종료 및 차량 내부 확인',
                style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 17),
              ),
            ],
          ),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                _nav.testMode
                    ? '테스트 주행을 종료하기 전 차량 내부 확인 절차를 점검합니다.'
                    : '운행을 마친 뒤 차 안에 남은 아이가 없는지 확인하는 것은 운전자의 필수 안전 의무입니다.',
                style: const TextStyle(fontSize: 13.5, color: _C.slate600, height: 1.4),
              ),
              const SizedBox(height: 14),
              InkWell(
                borderRadius: BorderRadius.circular(12),
                onTap: () => setModalState(() => interiorChecked = !interiorChecked),
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
                  decoration: BoxDecoration(
                    color: interiorChecked ? _C.blueBg : _C.slate100,
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(
                      color: interiorChecked ? _C.blue : _C.slate300,
                      width: interiorChecked ? 2 : 1,
                    ),
                  ),
                  child: Row(
                    children: [
                      Icon(
                        interiorChecked ? Icons.check_box : Icons.check_box_outline_blank,
                        color: interiorChecked ? _C.blue : _C.slate500,
                        size: 24,
                      ),
                      const SizedBox(width: 10),
                      const Expanded(
                        child: Text(
                          '남아있는 원아가 없음을\n확인했습니다',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w800,
                            color: _C.slate800,
                            height: 1.3,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('계속 주행', style: TextStyle(color: _C.slate600, fontWeight: FontWeight.w700)),
            ),
            ElevatedButton(
              onPressed: interiorChecked ? () => Navigator.pop(ctx, true) : null,
              style: ElevatedButton.styleFrom(
                backgroundColor: _C.red,
                disabledBackgroundColor: _C.slate300,
                foregroundColor: Colors.white,
                elevation: 0,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
              ),
              child: Text(
                _nav.testMode ? '테스트 종료' : '운행 종료',
                style: const TextStyle(fontWeight: FontWeight.w800),
              ),
            ),
          ],
        ),
      ),
    ),
  );
  _map.setInteractive(true);
  if (ok != true) return;

  // 1단계: 아직 방문하지 않은 정류장이 남아있는 경우 확인
  if (!_nav.testMode && _nav.hasRemainingStops) {
    if (!mounted) return;
    final remCount = _nav.remainingStopsCount;
    final remNames = _nav.remainingStopNames.take(3).join(', ') + (_nav.remainingStopsCount > 3 ? ' 외' : '');
    _map.setInteractive(false);
    final cont = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => PointerInterceptor(
        child: AlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
          title: const Row(
            children: [
              Icon(Icons.location_off_rounded, color: _C.orange, size: 24),
              SizedBox(width: 8),
              Text('미방문 정류장 안내', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 17)),
            ],
          ),
          content: Text(
            '아직 방문하지 않은 정류장이 $remCount곳 남아있습니다.\n($remNames)\n\n원아들을 모두 하차시키지 않은 상태일 수 있습니다. 계속 운행하시겠습니까?',
            style: const TextStyle(fontSize: 14, color: _C.slate600, height: 1.45),
          ),
          actions: [
            ElevatedButton(
              onPressed: () => Navigator.pop(ctx, false),
              style: ElevatedButton.styleFrom(
                backgroundColor: _C.blue,
                foregroundColor: Colors.white,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
              ),
              child: const Text('계속 운행하기', style: TextStyle(fontWeight: FontWeight.w800)),
            ),
            TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('종료 계속 진행', style: TextStyle(color: _C.slate500, fontWeight: FontWeight.w600)),
            ),
          ],
        ),
      ),
    );
    _map.setInteractive(true);
    if (cont != true) return;
  }

  // 운행 종료 전 점검: 탑승 처리 후 하차 처리가 안 된 원아가 있으면 이름과 함께 경고한다.
  // 남은 원아가 없을 때만 그대로 종료한다.
  var ignoreUndropped = false;
  if (!_nav.testMode) {
    final names = await _nav.fetchUndroppedNames();
    if (names != null && names.isNotEmpty) {
      if (!mounted) return;
      if (await _showUndroppedWarning(names) != true) return;
      ignoreUndropped = true;
    }
  }
  final blocked = await _nav.stop(interiorChecked: true, ignoreUndropped: ignoreUndropped);
  // 확인하는 사이 상태가 바뀌었거나 목록을 못 불러온 경우 서버가 한 번 더 막는다
  if (blocked != null && blocked.isNotEmpty && mounted) {
    if (await _showUndroppedWarning(blocked) == true) {
      await _nav.stop(interiorChecked: true, ignoreUndropped: true);
    }
  }
  }

  /// 미하차 원아 경고. true = 그래도 종료 (서버에 기록이 남고 원장님께 알림)
  Future<bool?> _showUndroppedWarning(List<String> names) async {
    _map.setInteractive(false);
    final res = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => PointerInterceptor(
        child: AlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
          title: const Row(
            children: [
              Icon(Icons.warning_rounded, color: _C.red, size: 26),
              SizedBox(width: 8),
              Expanded(
                child: Text('하차 안 된 원아가 있어요',
                    style: TextStyle(fontWeight: FontWeight.w900, fontSize: 19, color: _C.red)),
              ),
            ],
          ),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(names.join(', '),
                  style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w900, color: _C.slate800, height: 1.4)),
              const SizedBox(height: 12),
              const Text(
                '차 안에 남은 아이가 없는지 다시 확인해 주세요.\n차량선생님이 하차 처리를 하지 않았을 수도 있습니다.',
                style: TextStyle(fontSize: 15, color: _C.slate600, height: 1.4),
              ),
              const SizedBox(height: 8),
              const Text(
                '그래도 종료하면 기록이 남고 원장님께 알림이 갑니다.',
                style: TextStyle(fontSize: 13, color: _C.slate500, height: 1.4),
              ),
            ],
          ),
          actionsAlignment: MainAxisAlignment.spaceBetween,
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              style: TextButton.styleFrom(minimumSize: const Size(48, 48)),
              child: const Text('그래도 종료', style: TextStyle(color: _C.red, fontWeight: FontWeight.w700, fontSize: 15)),
            ),
            ElevatedButton(
              onPressed: () => Navigator.pop(ctx, false),
              style: ElevatedButton.styleFrom(
                backgroundColor: _C.blue,
                foregroundColor: Colors.white,
                minimumSize: const Size(140, 52),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              child: const Text('다시 확인하기', style: TextStyle(fontWeight: FontWeight.w900, fontSize: 16)),
            ),
          ],
        ),
      ),
    );
    _map.setInteractive(true);
    return res;
  }

  /// 긴급 버튼 (길게 눌렀을 때 작동): 원장님 및 타 차량에 위치와 함께 사고·고장 긴급 알림 발송
  Future<void> _onEmergencyLongPress() async {
    _map.setInteractive(false);
    HapticFeedback.heavyImpact();
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => PointerInterceptor(
        child: AlertDialog(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: const Row(
          children: [
            Icon(Icons.emergency_share, color: _C.red, size: 24),
            SizedBox(width: 8),
            Text('긴급 사고·고장 알림 발송', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 17, color: _C.red)),
          ],
        ),
        content: const Text(
          '현재 차량 위치와 함께 원장님 및 다른 호차에 긴급 사고·고장 알림을 즉시 전송할까요?',
          style: TextStyle(fontSize: 14, color: _C.slate800, height: 1.4),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('취소', style: TextStyle(color: _C.slate600, fontWeight: FontWeight.w700)),
          ),
          ElevatedButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: ElevatedButton.styleFrom(
              backgroundColor: _C.red,
              foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
            ),
            child: const Text('긴급 알림 전송', style: TextStyle(fontWeight: FontWeight.w800)),
          ),
        ],
      ),
    ),
  );
  _map.setInteractive(true);
  if (confirm == true) {
      final ok = await _nav.triggerEmergency();
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(ok ? '🚨 원장님과 타 호차에 긴급 사고·고장 알림을 전송했습니다.' : '긴급 알림 전송에 실패했습니다.'),
          backgroundColor: ok ? _C.red : _C.slate800,
        ),
      );
    }
  }

  void _onEmergencyShortTap() {
    ScaffoldMessenger.of(context).clearSnackBars();
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(
        content: Text('실수로 눌리지 않도록 SOS 긴급 버튼은 길게(1.5초) 눌러주세요.'),
        backgroundColor: _C.slate800,
        duration: Duration(seconds: 2),
      ),
    );
  }

  Future<void> _confirmSendToServer() async {
    if (_nav.simSendToServer) {
      setState(() => _nav.simSendToServer = false);
      return;
    }
    _map.setInteractive(false);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => PointerInterceptor(
        child: AlertDialog(
        title: const Text('시뮬레이션 위치를 서버로 보낼까요?', style: TextStyle(fontSize: 16)),
        content: const Text('학부모 앱·관리자 웹에서 버스가 움직이는 것처럼 보이고, '
            '정류장 도착 알림이 실제 학부모에게 갈 수 있습니다. 테스트 계정으로만 사용하세요.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('취소')),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('보내기')),
        ],
      ),
    ),
  );
  _map.setInteractive(true);
  if (ok == true) setState(() => _nav.simSendToServer = true);
  }

  Future<void> _onMenu(String v) async {
    if (_nav.isMovingFast && v != 'sim') {
      _nav.warnLockedWhileMoving();
      _showLockedToast();
      return;
    }
    switch (v) {
      case 'refresh':
        await _nav.refreshRouteFromServer(speak: true);
      case 'log':
        _openLogs();
      case 'test':
        await _nav.startTestDrive();
      case 'sim':
        if (_nav.simulating) {
          _nav.stopSimulation();
        } else {
          _nav.startSimulation();
        }
      case 'offroute':
        _nav.simulateOffRoute();
      case 'wrong_turn':
        _nav.simulateWrongTurn();
      case 'switch':
        await _nav.selectMode(_nav.mode.other);
      case 'send':
        await _confirmSendToServer();
      case 'overlay_perm':
        await _nav.openOverlaySettings();
      case 'settings':
        if (mounted) {
          _map.setInteractive(false);
          await Navigator.push(context, MaterialPageRoute(builder: (_) => const SettingsScreen()));
          _map.setInteractive(true);
        }
      case 'logout':
        _map.setInteractive(false);
        final ok = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
            title: const Text('로그아웃', style: TextStyle(fontWeight: FontWeight.bold)),
            content: const Text('기사 앱에서 로그아웃 하시겠습니까?'),
            actions: [
              TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('취소')),
              TextButton(
                onPressed: () => Navigator.pop(ctx, true),
                child: const Text('로그아웃', style: TextStyle(color: Colors.red, fontWeight: FontWeight.bold)),
              ),
            ],
          ),
        );
        _map.setInteractive(true);
        if (ok == true && mounted) {
          await ApiService().logout();
          if (!mounted) return;
          Navigator.pushAndRemoveUntil(
            context,
            MaterialPageRoute(builder: (_) => const LoginScreen()),
            (route) => false,
          );
        }
    }
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: _nav,
      builder: (context, _) => PopScope(
        canPop: !_nav.driving && !_nav.routePreviewing,
        onPopInvokedWithResult: (didPop, _) {
          if (didPop) return;
          if (_nav.driving) {
            _confirmStop();
          } else if (_nav.routePreviewing) {
            _nav.closeRoutePreview();
          }
        },
        child: Scaffold(
          backgroundColor: const Color(0xFFF8FAFC),
          appBar: _nav.driving
              ? null
              : AppBar(
                  leading: _nav.routePreviewing
                      ? IconButton(
                          icon: const Icon(Icons.arrow_back, color: _C.slate800),
                          tooltip: '이전 화면',
                          onPressed: _nav.closeRoutePreview,
                        )
                      : null,
                  title: Text(
                    _nav.testMode
                        ? '테스트 주행 (실제 운행 아님)'
                        : (_nav.routePreviewing
                            ? '경로 탐색 · 선택'
                            : (_nav.vehicleName.isEmpty ? '기사님 운행 대시보드' : '${_nav.vehicleName} 운행 준비')),
                    style: TextStyle(color: _nav.testMode ? _C.orange : _C.slate800),
                  ),
                  actions: [
                    Stack(
                      clipBehavior: Clip.none,
                      alignment: Alignment.center,
                      children: [
                        IconButton(
                          icon: const Icon(Icons.forum_outlined, color: Color(0xFF0F172A), size: 24),
                          tooltip: '메신저 (알림 포함)',
                          onPressed: () {
                            Navigator.push(
                              context,
                              MaterialPageRoute(builder: (_) => const ChatRoomListScreen()),
                            ).then((_) => _loadUnreadCount());
                          },
                        ),
                        if (_unreadMessengerCount > 0)
                          Positioned(
                            right: 4,
                            bottom: 4,
                            child: IgnorePointer(
                              child: Container(
                                padding: const EdgeInsets.all(3),
                                decoration: BoxDecoration(
                                  color: const Color(0xFFEF4444),
                                  shape: BoxShape.circle,
                                  border: Border.all(color: Colors.white, width: 2),
                                ),
                                constraints: const BoxConstraints(minWidth: 18, minHeight: 18),
                                alignment: Alignment.center,
                                child: Text(
                                  _unreadMessengerCount > 9 ? '9+' : '$_unreadMessengerCount',
                                  style: const TextStyle(
                                    color: Colors.white,
                                    fontSize: 10,
                                    fontWeight: FontWeight.w900,
                                    height: 1,
                                  ),
                                  textAlign: TextAlign.center,
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                    _menu(),
                  ],
                  bottom: PreferredSize(
                    preferredSize: const Size.fromHeight(1),
                    child: Container(color: _C.slate100, height: 1),
                  ),
                ),
          body: SafeArea(
            top: _nav.driving,
            child: _nav.loading
                ? const Center(child: CircularProgressIndicator(color: _C.blue))
                : _mainBody(),
          ),
        ),
      ),
    );
  }

  Widget _mainBody() {
    return Column(
      children: [
        Expanded(
          child: Stack(
            children: [
              Positioned.fill(child: NavMapView(controller: _map)),
              if (_changeBannerText != null)
                Positioned(
                  left: 14,
                  right: 14,
                  top: _nav.driving ? 100 : 20,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
                    decoration: BoxDecoration(
                      color: const Color(0xFF0F172A).withValues(alpha: 0.95),
                      borderRadius: BorderRadius.circular(14),
                      boxShadow: const [BoxShadow(color: Color(0x40000000), blurRadius: 10, offset: Offset(0, 3))],
                    ),
                    child: Row(
                      children: [
                        const Icon(Icons.notifications_active, color: Color(0xFF38BDF8), size: 24),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            _changeBannerText!,
                            style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w800, fontSize: 14.5),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              if (_nav.driving) ...[
                // 좌측 상단: 티맵 스타일 파란색+하얀색 회전 안내 표지판
                Positioned(left: 0, top: 0, child: _turnHeader()),
                // 좌측 중단(표지판 아래): 현재 속도(km/h) 크게 표시
                Positioned(left: 12, top: 146, child: _speedAndSafetyCluster()),
                // 우측 상단: 길게 눌러 작동하는 SOS 긴급 버튼
                Positioned(right: 12, top: 12, child: _sosLongPressButton()),
              ],
              // 차량선생님 "출발하셔도 됩니다" 실시간 신호 배너
              if (_nav.driving && _nav.departSignalBanner != null)
                Positioned(
                  left: 14,
                  right: 14,
                  top: 120,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
                    decoration: BoxDecoration(
                      color: _C.green,
                      borderRadius: BorderRadius.circular(14),
                      boxShadow: const [BoxShadow(color: Color(0x40000000), blurRadius: 10, offset: Offset(0, 3))],
                    ),
                    child: Row(
                      children: [
                        const Icon(Icons.check_circle, color: Colors.white, size: 26),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            _nav.departSignalBanner!,
                            style: const TextStyle(color: Colors.white, fontSize: 16, fontWeight: FontWeight.w900),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              // 다른 앱 위에 표시 권한 미허용 시 원탭 안내 배너
              if (_nav.driving && !_nav.overlayPermissionGranted && _nav.departSignalBanner == null)
                Positioned(
                  left: 12,
                  right: 12,
                  top: 112,
                  child: Material(
                    color: Colors.transparent,
                    child: InkWell(
                      borderRadius: BorderRadius.circular(12),
                      onTap: _nav.openOverlaySettings,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                        decoration: BoxDecoration(
                          color: const Color(0xEB1E293B),
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: const Row(
                          children: [
                            Icon(Icons.picture_in_picture_alt, color: Colors.white, size: 18),
                            SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                '백그라운드 길 안내를 위해 "다른 앱 위에 표시" 권한을 켜주세요 (터치)',
                                style: TextStyle(color: Colors.white, fontSize: 12, fontWeight: FontWeight.w700),
                              ),
                            ),
                            Icon(Icons.chevron_right, color: Colors.white, size: 18),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              if (_nav.driving) ...[
                // 티맵 스타일: 하단 바 바로 위 좌·우 원형 버튼
                Positioned(
                  left: 14,
                  bottom: 16,
                  child: _mapButton(Icons.alt_route, '전체 경로 보기', () => _nav.setFollow(false)),
                ),
                Positioned(
                  right: 14,
                  bottom: 16,
                  child: _mapButton(
                    Icons.navigation,
                    '내 위치로 (12시 방향 정렬)',
                    _nav.position == null ? null : _nav.centerOnMe,
                    iconColor: _C.blue,
                  ),
                ),
              ] else
                _mapButtons(top: 16),
              if (_nav.simulating)
                Positioned(
                  left: 14,
                  bottom: 76,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    decoration: BoxDecoration(color: _C.slate800, borderRadius: BorderRadius.circular(20)),
                    child: const Text('시뮬레이션 주행 중',
                        style: TextStyle(color: Colors.white, fontSize: 12, fontWeight: FontWeight.w700)),
                  ),
                ),
            ],
          ),
        ),
        if (_nav.driving) ...[
          _bottomBar(),
        ]
        else if (_nav.routePreviewing)
          _routeSelectPanel()
        else
          _readyPanel(),
      ],
    );
  }

  /// 티맵 스타일 좌측 현재 속도(km/h) 표시
  Widget _speedAndSafetyCluster() {
    final over = _nav.isOverspeeding;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.center,
      mainAxisSize: MainAxisSize.min,
      children: [
        // 현재 속도 크게 표시 (티맵 스타일)
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
          decoration: BoxDecoration(
            color: const Color(0xD9FFFFFF),
            borderRadius: BorderRadius.circular(8),
          ),
          child: Text(
            '${_nav.speedKmh}',
            style: TextStyle(
              fontSize: 32,
              fontWeight: FontWeight.w900,
              color: over ? _C.red : _C.slate800,
              height: 1.05,
            ),
          ),
        ),
      ],
    );
  }

  /// 사고·고장 시 길게 눌러야 작동하는 SOS 긴급 버튼 (실수 클릭 방지)
  Widget _sosLongPressButton() {
    return Tooltip(
      message: '사고·고장 시 길게(1.5초) 눌러 원장님께 알림',
      child: GestureDetector(
        onTap: _onEmergencyShortTap,
        onLongPress: _nav.emergencySending ? null : _onEmergencyLongPress,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          decoration: BoxDecoration(
            color: _C.red,
            borderRadius: BorderRadius.circular(24),
            border: Border.all(color: Colors.white, width: 2),
            boxShadow: const [BoxShadow(color: Color(0x40000000), blurRadius: 8, offset: Offset(0, 2))],
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.sos, color: Colors.white, size: 20),
              const SizedBox(width: 4),
              Text(
                _nav.emergencySending ? '전송중' : '긴급(길게)',
                style: const TextStyle(color: Colors.white, fontSize: 12, fontWeight: FontWeight.w900),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _menu() {
    final items = <PopupMenuEntry<String>>[
      _menuItem('refresh', Icons.refresh, '노선·탑승지 새로고침'),
    ];
    if (_nav.driving) {
      items.add(_menuItem('sim', _nav.simulating ? Icons.pause : Icons.play_arrow,
          _nav.simulating ? '시뮬레이션 멈추기' : '주행 시뮬레이션 시작'));
      if (_nav.simulating) {
        items.add(_menuItem('offroute', Icons.alt_route, '경로 이탈 테스트'));
        items.add(_menuItem('wrong_turn', Icons.turn_sharp_right, '교차로 반대 방향 오진입 테스트'));
      }
      items.add(_menuItem('switch', Icons.swap_horiz, '${_nav.mode.other.title}로 바꾸기'));
      if (_nav.serverLive) {
        items.add(_menuItem('send', _nav.simSendToServer ? Icons.check_box : Icons.check_box_outline_blank,
            '시뮬레이션 위치를 서버로 보내기'));
      }
    }
    if (!_nav.overlayPermissionGranted) {
      items.add(_menuItem('overlay_perm', Icons.picture_in_picture_alt, '다른 앱 위에 표시 권한 설정'));
    }
    items.add(_menuItem('settings', Icons.settings_outlined, '설정'));
    items.add(_menuItem('logout', Icons.logout, '로그아웃'));
    return PopupMenuButton<String>(
      tooltip: '메뉴',
      icon: const Icon(Icons.more_vert, color: _C.slate600),
      onSelected: _onMenu,
      itemBuilder: (_) => items,
    );
  }

  PopupMenuItem<String> _menuItem(String v, IconData icon, String text) => PopupMenuItem(
        value: v,
        child: Row(children: [
          Icon(icon, color: _C.slate600, size: 20),
          const SizedBox(width: 10),
          Flexible(child: Text(text)),
        ]),
      );

  // ───────────────────────── 1단계: 운행 준비 (경로 탐색 전) ─────────────────────────

  Widget _readyPanel() {
    final disabled = _nav.busy || _nav.vehicleId == null;
    return Container(
      decoration: const BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
        boxShadow: [BoxShadow(color: Color(0x22000000), blurRadius: 12, offset: Offset(0, -2))],
      ),
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 18),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _summaryRow(),
          if (_nav.actionError != null) ...[
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                color: const Color(0xFFFEF2F2),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: const Color(0xFFFCA5A5)),
              ),
              child: Row(
                children: [
                  const Icon(Icons.error_outline, color: _C.red, size: 20),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(_nav.actionError!, style: const TextStyle(color: _C.red, fontSize: 13, fontWeight: FontWeight.w600)),
                  ),
                  TextButton(
                    onPressed: () => _nav.refreshRouteFromServer(speak: false),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      visualDensity: VisualDensity.compact,
                      backgroundColor: _C.red,
                      foregroundColor: Colors.white,
                    ),
                    child: const Text('다시 시도', style: TextStyle(fontSize: 12, fontWeight: FontWeight.bold)),
                  ),
                ],
              ),
            ),
          ],
          if (_nav.setupNotice != null) ...[
            const SizedBox(height: 10),
            _notice(_nav.setupNotice!, Icons.info_outline, _C.orange, _C.orangeBg),
          ],
          if (_nav.gpsError != null) ...[
            const SizedBox(height: 8),
            _notice('${_nav.gpsError} · 유치원 위치에서 출발하는 경로로 계산합니다.', Icons.gps_off, _C.red,
                const Color(0xFFFEF2F2)),
          ],
          const SizedBox(height: 14),
          ElevatedButton.icon(
            onPressed: disabled ? null : _nav.openRoutePreview,
            icon: _nav.busy
                ? const SizedBox(
                    width: 18, height: 18, child: CircularProgressIndicator(color: Colors.white, strokeWidth: 2))
                : const Icon(Icons.alt_route, color: Colors.white),
            label: const Text('경로 탐색',
                style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: Colors.white)),
            style: ElevatedButton.styleFrom(
              backgroundColor: _C.blue,
              disabledBackgroundColor: _C.slate300,
              padding: const EdgeInsets.symmetric(vertical: 15),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
              elevation: 0,
            ),
          ),
        ],
      ),
    );
  }

  // ───────────────────────── 2단계: 경로 탐색 및 선택 화면 ─────────────────────────

  Widget _routeSelectPanel() {
    return Container(
      decoration: const BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
        boxShadow: [BoxShadow(color: Color(0x22000000), blurRadius: 12, offset: Offset(0, -2))],
      ),
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const Icon(Icons.map_outlined, size: 18, color: _C.blue),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  '경로 선택 · 정류장 ${_nav.stops.length}곳 경유',
                  style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w800, color: _C.slate800),
                ),
              ),
              InkWell(
                borderRadius: BorderRadius.circular(8),
                onTap: () => _nav.refreshRouteFromServer(speak: true),
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                  decoration: BoxDecoration(
                    color: _C.slate100,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: _C.slate200),
                  ),
                  child: const Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.refresh, size: 15, color: _C.blue),
                      SizedBox(width: 4),
                      Text('새로고침',
                          style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: _C.blue)),
                    ],
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _directionToggle(),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(child: _routeSignboardCard(RouteMode.safe, Icons.shield_outlined)),
              const SizedBox(width: 10),
              Expanded(child: _routeSignboardCard(RouteMode.fast, Icons.bolt)),
            ],
          ),
          if (_nav.actionError != null) ...[
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                color: const Color(0xFFFEF2F2),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: const Color(0xFFFCA5A5)),
              ),
              child: Row(
                children: [
                  const Icon(Icons.error_outline, color: _C.red, size: 20),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(_nav.actionError!, style: const TextStyle(color: _C.red, fontSize: 13, fontWeight: FontWeight.w600)),
                  ),
                  TextButton(
                    onPressed: () => _nav.refreshRouteFromServer(speak: false),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      visualDensity: VisualDensity.compact,
                      backgroundColor: _C.red,
                      foregroundColor: Colors.white,
                    ),
                    child: const Text('다시 시도', style: TextStyle(fontSize: 12, fontWeight: FontWeight.bold)),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 12),
          _startButton(),
        ],
      ),
    );
  }

  Widget _routeSignboardCard(RouteMode m, IconData modeIcon) {
    final slot = _nav.slots[m]!;
    final selected = _nav.mode == m;
    final plan = slot.plan;

    Widget body;
    switch (slot.status) {
      case PlanStatus.loading:
        body = const Padding(
          padding: EdgeInsets.symmetric(vertical: 14),
          child: Center(child: SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.5))),
        );
      case PlanStatus.error:
        body = Padding(
          padding: const EdgeInsets.symmetric(vertical: 6),
          child: TextButton.icon(
            onPressed: _nav.previewRoutes,
            icon: const Icon(Icons.refresh, color: _C.red, size: 16),
            label: const Text('다시 탐색', style: TextStyle(color: _C.red, fontSize: 12)),
          ),
        );
      case PlanStatus.ready:
        body = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.baseline,
              textBaseline: TextBaseline.alphabetic,
              children: [
                Text(
                  plan!.minutesText,
                  style: TextStyle(
                    fontSize: 22,
                    fontWeight: FontWeight.w900,
                    color: selected ? _C.blue : _C.slate800,
                  ),
                ),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    plan.kmText,
                    style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w800, color: _C.slate600),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              plan.etaClockText,
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
                color: selected ? _C.blue : _C.slate600,
              ),
            ),
            if ((kDebugMode || _nav.testMode) && plan.provider != null) ...[
              const SizedBox(height: 2),
              Text(
                '[길찾기: ${plan.provider == 'kakao' ? '카카오' : plan.provider == 'naver' ? '네이버' : '폴백'}]',
                style: TextStyle(fontSize: 10, fontWeight: FontWeight.bold, color: selected ? _C.blue : _C.slate500),
              ),
            ],
          ],
        );
      case PlanStatus.idle:
        body = const Padding(
          padding: EdgeInsets.symmetric(vertical: 12),
          child: Text('경로 준비 중...', style: TextStyle(fontSize: 12, color: _C.slate500)),
        );
    }

    return Semantics(
      button: true,
      selected: selected,
      label: '${m.title}, ${plan != null ? '${plan.minutesText}, ${plan.kmText}, ${plan.etaClockText}' : ''}',
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: () => _nav.selectMode(m),
        child: Container(
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: selected ? _C.blueBg : Colors.white,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: selected ? _C.blue : _C.slate200, width: selected ? 2.2 : 1),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(modeIcon, size: 16, color: selected ? _C.blue : _C.slate600),
                  const SizedBox(width: 4),
                  Expanded(
                    child: Text(
                      m == RouteMode.safe ? '안전 경로 (추천)' : '빠른 경로',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w800,
                        color: selected ? _C.blue : _C.slate800,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  Icon(
                    selected ? Icons.check_circle : Icons.radio_button_unchecked,
                    color: selected ? _C.blue : _C.slate300,
                    size: 18,
                  ),
                ],
              ),
              const SizedBox(height: 2),
              Text(
                m.criteria,
                style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: _C.slate500),
              ),
              const SizedBox(height: 6),
              body,
            ],
          ),
        ),
      ),
    );
  }

  Widget _summaryRow() {
    return Row(
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                _nav.vehicleName.isEmpty ? '배정 차량 없음' : '오늘 차량 ${_nav.vehicleName}',
                style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: _C.slate800),
              ),
              const SizedBox(height: 2),
              Row(
                children: [
                  Text('정류장 ${_nav.stops.length}곳',
                      style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: _C.blue)),
                  const SizedBox(width: 6),
                  InkWell(
                    borderRadius: BorderRadius.circular(8),
                    onTap: () => _nav.refreshRouteFromServer(speak: true),
                    child: const Padding(
                      padding: EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(Icons.refresh, size: 15, color: _C.blue),
                          SizedBox(width: 2),
                          Text('새로고침', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: _C.blue)),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
        ElevatedButton.icon(
          onPressed: _openLogs,
          icon: const Icon(Icons.calendar_today, size: 18, color: Colors.white),
          label: const Text('운행 일지', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 14, color: Colors.white)),
          style: ElevatedButton.styleFrom(
            backgroundColor: _C.sky,
            minimumSize: const Size(0, 44),
            padding: const EdgeInsets.symmetric(horizontal: 14),
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            elevation: 0,
          ),
        ),
      ],
    );
  }

  Widget _notice(String text, IconData icon, Color color, Color bg) {
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(10)),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, color: color, size: 18),
          const SizedBox(width: 8),
          Expanded(child: Text(text, style: TextStyle(color: color, fontSize: 13, fontWeight: FontWeight.w600))),
        ],
      ),
    );
  }

  Widget _directionToggle() {
    final isMorning = _nav.directionMode == 'MORNING';
    return Container(
      decoration: BoxDecoration(
        color: _C.slate100,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: _C.slate200),
      ),
      padding: const EdgeInsets.all(4),
      child: Row(
        children: [
          Expanded(
            child: InkWell(
              borderRadius: BorderRadius.circular(8),
              onTap: () => _nav.setDirectionMode('MORNING'),
              child: Container(
                padding: const EdgeInsets.symmetric(vertical: 9),
                decoration: BoxDecoration(
                  color: isMorning ? Colors.white : Colors.transparent,
                  borderRadius: BorderRadius.circular(8),
                  boxShadow: isMorning
                      ? const [BoxShadow(color: Color(0x14000000), blurRadius: 4, offset: Offset(0, 1))]
                      : null,
                ),
                alignment: Alignment.center,
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(Icons.wb_sunny_rounded, size: 16, color: isMorning ? _C.orange : _C.slate500),
                    const SizedBox(width: 6),
                    Text(
                      '등원 운행',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: isMorning ? FontWeight.w800 : FontWeight.w600,
                        color: isMorning ? _C.slate800 : _C.slate500,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          const SizedBox(width: 4),
          Expanded(
            child: InkWell(
              borderRadius: BorderRadius.circular(8),
              onTap: () => _nav.setDirectionMode('AFTERNOON'),
              child: Container(
                padding: const EdgeInsets.symmetric(vertical: 9),
                decoration: BoxDecoration(
                  color: !isMorning ? Colors.white : Colors.transparent,
                  borderRadius: BorderRadius.circular(8),
                  boxShadow: !isMorning
                      ? const [BoxShadow(color: Color(0x14000000), blurRadius: 4, offset: Offset(0, 1))]
                      : null,
                ),
                alignment: Alignment.center,
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(Icons.nights_stay_rounded, size: 16, color: !isMorning ? _C.blue : _C.slate500),
                    const SizedBox(width: 6),
                    Text(
                      '하원 운행',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: !isMorning ? FontWeight.w800 : FontWeight.w600,
                        color: !isMorning ? _C.slate800 : _C.slate500,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _startButton() {
    final disabled = _nav.busy || _nav.vehicleId == null;
    return ElevatedButton.icon(
      onPressed: disabled ? null : _handleStartDriving,
      icon: _nav.busy
          ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(color: Colors.white, strokeWidth: 2))
          : const Icon(Icons.navigation, color: Colors.white),
      label: Text('${_nav.mode.title}로 운행 시작',
          style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: Colors.white)),
      style: ElevatedButton.styleFrom(
        backgroundColor: _C.blue,
        disabledBackgroundColor: _C.slate300,
        padding: const EdgeInsets.symmetric(vertical: 15),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
        elevation: 0,
      ),
    );
  }

  // ───────────────────────── 3단계: 운행 중 (내비게이션 안내) ─────────────────────────

  IconData _turnIcon(String text) {
    if (text.contains('유턴') || text.contains('U턴')) return Icons.u_turn_left;
    if (text.contains('좌회전')) return Icons.turn_left;
    if (text.contains('우회전')) return Icons.turn_right;
    if (text.contains('왼쪽')) return Icons.turn_slight_left;
    if (text.contains('오른쪽')) return Icons.turn_slight_right;
    if (text.contains('목적지') || text.contains('경유지')) return Icons.flag;
    return Icons.straight;
  }

  /// 티맵 크기·레이아웃의 파란색+하얀색 회전 안내 표지판 + 두 번째 회전 보조 안내
  Widget _turnHeader() {
    final turn = _nav.nextTurn;
    final second = _nav.secondTurn;
    final mainBg = _nav.testMode ? _C.orange : _C.blue;
    const subBg = _C.blueDark;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          constraints: const BoxConstraints(minWidth: 200, maxWidth: 255),
          padding: const EdgeInsets.fromLTRB(14, 12, 18, 12),
          decoration: BoxDecoration(
            color: mainBg,
            borderRadius: const BorderRadius.only(
              bottomRight: Radius.circular(12),
            ),
            boxShadow: const [BoxShadow(color: Color(0x33000000), blurRadius: 8, offset: Offset(0, 2))],
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              _nav.rerouting
                  ? const SizedBox(
                      width: 44,
                      height: 44,
                      child: Padding(
                        padding: EdgeInsets.all(8),
                        child: CircularProgressIndicator(color: Colors.white, strokeWidth: 3),
                      ),
                    )
                  : Icon(
                      turn == null ? Icons.straight : _turnIcon(turn.$2),
                      color: Colors.white,
                      size: 46,
                    ),
              const SizedBox(width: 12),
              Flexible(
                child: _nav.rerouting
                    ? const Text(
                        '경로 재탐색 중...',
                        style: TextStyle(color: Colors.white, fontSize: 18, fontWeight: FontWeight.w800),
                      )
                    : Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            turn == null ? '직진' : formatDistance(turn.$1),
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 32,
                              height: 1.05,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            turn == null ? '경로를 따라 주행' : turn.$2,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          if ((kDebugMode || _nav.testMode) && _nav.currentProvider != null) ...[
                            const SizedBox(height: 2),
                            Text(
                              '[길찾기: ${_nav.currentProvider == 'kakao' ? '카카오' : _nav.currentProvider == 'naver' ? '네이버' : '폴백'}]',
                              style: const TextStyle(
                                color: Colors.white70,
                                fontSize: 11,
                                fontWeight: FontWeight.bold,
                              ),
                            ),
                          ],
                        ],
                      ),
              ),
            ],
          ),
        ),
        if (!_nav.rerouting && second != null)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
            decoration: const BoxDecoration(
              color: subBg,
              borderRadius: BorderRadius.only(
                bottomRight: Radius.circular(12),
              ),
              boxShadow: [BoxShadow(color: Color(0x26000000), blurRadius: 4, offset: Offset(0, 2))],
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(_turnIcon(second.$2), color: Colors.white, size: 22),
                const SizedBox(width: 6),
                Text(
                  formatDistance(second.$1),
                  style: const TextStyle(color: Colors.white, fontSize: 19, fontWeight: FontWeight.w800),
                ),
              ],
            ),
          ),
      ],
    );
  }

  /// 다음 정류장을 직접 완료 처리 (남은 곳 글자를 길게 눌렀을 때). 원아 이름은 보이지 않는다.
  Future<void> _confirmSkipNextStop() async {
    if (_nav.nextStop == null) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: const Text('다음 정류장 완료 처리', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 17)),
        content: const Text('다음 정류장을 완료한 것으로 처리하고 그다음 정류장으로 넘어갈까요?'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('취소')),
          ElevatedButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: ElevatedButton.styleFrom(backgroundColor: _C.blue, foregroundColor: Colors.white),
            child: const Text('완료 처리'),
          ),
        ],
      ),
    );
    if (ok == true && mounted) _nav.advanceStop();
  }

  /// 티맵 스타일 하단 바: [ ↻ 새로고침 ]   [ 정차위치 안내 / 도착예정시각  남은km ]   [ ☰ 메뉴 ]
  Widget _bottomBar() {
    final a = _nav.active;
    final currentMode = a?.mode ?? _nav.mode;
    final next = _nav.nextStop;
    final (ampm, clock) = _nav.etaAmPmAndTime;
    String subtitle = '유치원 이동 중 · ${currentMode.title}';
    if (next != null) {
      String badge = '';
      if (next.isOneTimeBoarding) {
        badge = ' [하루탑승]';
      } else if (next.isOverride) {
        badge = ' [장소변경]';
      }
      // 원아 이름은 보여 주지 않고 정차 위치(장소)만 보여 준다
      subtitle = '정차 위치: ${next.stopMemo}$badge';
    }

    final remainingPlaces = _nav.remainingPlaceCount;
    return Container(
      decoration: const BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
        boxShadow: [BoxShadow(color: Color(0x22000000), blurRadius: 12, offset: Offset(0, -2))],
      ),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
      child: Row(
        children: [
          // 왼쪽: 새로고침 아이콘 버튼 (티맵 ↻ 위치)
          IconButton(
            tooltip: '경로 새로고침',
            onPressed: _nav.rerouting ? null : () => _nav.refreshRouteFromServer(speak: true),
            icon: const Icon(Icons.refresh, size: 28, color: _C.slate800),
          ),
          // 가운데: 상단 정차지점 안내줄 + 하단 도착예정시각 & 남은 km
          Expanded(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(
                      _nav.isMovingFast ? Icons.lock_outline : Icons.place_outlined,
                      size: 14,
                      color: _C.blue,
                    ),
                    const SizedBox(width: 4),
                    Flexible(
                      child: Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: _C.slate600),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.baseline,
                  textBaseline: TextBaseline.alphabetic,
                  children: [
                    Text(
                      ampm,
                      style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: _C.slate800),
                    ),
                    const SizedBox(width: 4),
                    Text(
                      clock,
                      style: const TextStyle(fontSize: 27, fontWeight: FontWeight.w900, color: _C.slate800),
                    ),
                    const SizedBox(width: 16),
                    Text(
                      _nav.remainingKmNumberText,
                      style: const TextStyle(fontSize: 27, fontWeight: FontWeight.w900, color: _C.slate800),
                    ),
                    const SizedBox(width: 2),
                    const Text(
                      'km',
                      style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: _C.slate800),
                    ),
                    if (remainingPlaces > 0) ...[
                      const SizedBox(width: 14),
                      // 길게 누르면 다음 정류장을 직접 완료 처리 (GPS가 도착을 못 잡고 교사 처리도 없을 때)
                      GestureDetector(
                        onLongPress: _confirmSkipNextStop,
                        child: Text(
                          '남은 $remainingPlaces곳',
                          semanticsLabel: '남은 정류장 $remainingPlaces곳',
                          style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w900, color: _C.blue),
                        ),
                      ),
                    ],
                  ],
                  ),
                ),
              ],
            ),
          ),
          // 오른쪽: 메뉴 버튼 (시속 5km 이상 실제 주행 중에는 안전 잠금)
          IconButton(
            tooltip: '주행 메뉴',
            onPressed: _openDrivingMenu,
            icon: Icon(_nav.isMovingFast && !_nav.simulating ? Icons.lock : Icons.menu, size: 28, color: _C.slate800),
          ),
        ],
      ),
    );
  }

  /// 우측 하단 ☰ 메뉴 클릭 시 열리는 티맵 스타일 메뉴 시트 (안전경로 / 빠른경로 / 운행종료)
  /// - 시속 5km 이상 실제 주행 중에는 조작을 잠그고 음성으로 안내
  void _openDrivingMenu() {
    if (_nav.isMovingFast && !_nav.simulating) {
      _nav.warnLockedWhileMoving();
      _showLockedToast();
      return;
    }

    _map.setInteractive(false);
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (ctx) {
        final currentMode = _nav.active?.mode ?? _nav.mode;
        return PointerInterceptor(
          child: SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 40,
                    height: 4,
                    decoration: BoxDecoration(
                      color: _C.slate300,
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                ),
                const SizedBox(height: 14),
                const Text(
                  '주행 메뉴 (정차 중 조작 가능)',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: _C.slate800),
                ),
                const SizedBox(height: 10),
                Row(
                  children: [
                    Expanded(
                      child: _menuRouteOption(
                        ctx,
                        RouteMode.safe,
                        Icons.shield_outlined,
                        '안전 경로 (추천)',
                        currentMode == RouteMode.safe,
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: _menuRouteOption(
                        ctx,
                        RouteMode.fast,
                        Icons.bolt,
                        '빠른 경로',
                        currentMode == RouteMode.fast,
                      ),
                    ),
                  ],
                ),
                if (!_nav.overlayPermissionGranted) ...[
                  const SizedBox(height: 10),
                  OutlinedButton.icon(
                    onPressed: () {
                      Navigator.pop(ctx);
                      _nav.openOverlaySettings();
                    },
                    icon: const Icon(Icons.picture_in_picture_alt, color: _C.blue),
                    label: const Text(
                      '다른 앱 위에 표시 권한 설정 (백그라운드 안내)',
                      style: TextStyle(fontWeight: FontWeight.w700, color: _C.blue),
                    ),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 12),
                      side: const BorderSide(color: _C.blue),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                    ),
                  ),
                ],
                const SizedBox(height: 10),
                OutlinedButton.icon(
                  onPressed: () {
                    Navigator.pop(ctx);
                    if (_nav.simulating) {
                      _nav.stopSimulation();
                    } else {
                      _nav.startSimulation();
                    }
                  },
                  icon: Icon(_nav.simulating ? Icons.pause : Icons.play_arrow, color: _C.slate800),
                  label: Text(
                    _nav.simulating ? '주행 시뮬레이션 멈추기 (정차)' : '주행 시뮬레이션 시작',
                    style: const TextStyle(fontWeight: FontWeight.w700, color: _C.slate800),
                  ),
                  style: OutlinedButton.styleFrom(
                    padding: const EdgeInsets.symmetric(vertical: 12),
                    side: const BorderSide(color: _C.slate300),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  ),
                ),
                const SizedBox(height: 10),
                ElevatedButton.icon(
                  onPressed: () {
                    Navigator.pop(ctx);
                    _confirmStop();
                  },
                  icon: const Icon(Icons.power_settings_new, color: Colors.white),
                  label: Text(
                    _nav.testMode ? '테스트 종료 (차량 내부 확인)' : '운행 종료 (차량 내부 확인)',
                    style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: Colors.white),
                  ),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: _C.red,
                    padding: const EdgeInsets.symmetric(vertical: 15),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                    elevation: 0,
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    },
  ).whenComplete(() => _map.setInteractive(true));
}

  Widget _menuRouteOption(BuildContext ctx, RouteMode m, IconData icon, String title, bool selected) {
    return InkWell(
      borderRadius: BorderRadius.circular(12),
      onTap: () {
        Navigator.pop(ctx);
        _nav.selectMode(m);
      },
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 14),
        decoration: BoxDecoration(
          color: selected ? _C.blueBg : _C.slate100,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: selected ? _C.blue : _C.slate200, width: selected ? 2 : 1),
        ),
        child: Row(
          children: [
            Icon(icon, size: 20, color: selected ? _C.blue : _C.slate600),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                title,
                style: TextStyle(
                  fontSize: 14,
                  fontWeight: FontWeight.w800,
                  color: selected ? _C.blue : _C.slate800,
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            if (selected) const Icon(Icons.check_circle, size: 18, color: _C.blue),
          ],
        ),
      ),
    );
  }

  // ───────────────────────── 지도 버튼 ─────────────────────────

  /// 오른쪽 위 (운행 준비/경로 선택 화면용)
  Widget _mapButtons({required double top}) {
    return Positioned(
      right: 10,
      top: top,
      child: Column(children: [
        _mapButton(Icons.my_location, '내 위치로', _nav.position == null ? null : _nav.centerOnMe),
        const SizedBox(height: 10),
        _mapButton(Icons.zoom_out_map, '전체 경로 보기', () => _nav.setFollow(false)),
      ]),
    );
  }

  Widget _mapButton(IconData icon, String tooltip, VoidCallback? onTap, {Color? iconColor}) {
    return PointerInterceptor(
      child: Tooltip(
        message: tooltip,
        child: Material(
          color: Colors.white,
          shape: const CircleBorder(),
          elevation: 3,
          child: InkWell(
            customBorder: const CircleBorder(),
            onTap: onTap,
            child: SizedBox(
              width: 48,
              height: 48,
              child: Icon(icon, color: onTap == null ? _C.slate300 : (iconColor ?? _C.slate800), semanticLabel: tooltip),
            ),
          ),
        ),
      ),
    );
  }
}
