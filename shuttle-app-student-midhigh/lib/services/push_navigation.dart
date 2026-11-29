import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'api_service.dart';
import '../screens/chat/chat_conversation_screen.dart';
import '../screens/parent/class_board_screen.dart';
import '../screens/student/my_requests_screen.dart';
import '../screens/student/student_notification_list_screen.dart';

/// 화면 어디서든 이동할 수 있게 앱 전체 내비게이터 키 (MaterialApp 에 연결)
final GlobalKey<NavigatorState> appNavigatorKey = GlobalKey<NavigatorState>();

/// 푸시 알림을 눌렀을 때 그 알림과 관련된 화면으로 이동한다.
class PushNavigation {
  static Map<String, dynamic>? _pending;
  static Timer? _timer;
  static int _tries = 0;

  /// 로컬 알림을 눌렀을 때: payload 는 JSON 문자열
  static void onPayload(String? payload) {
    if (payload == null || payload.isEmpty) return;
    try {
      final decoded = jsonDecode(payload);
      if (decoded is Map) onTap(Map<String, dynamic>.from(decoded));
    } catch (e) {
      debugPrint('[PushNavigation] payload 해석 실패: $e');
    }
  }

  /// 알림 data를 받아 이동을 예약한다.
  static void onTap(Map<String, dynamic> data, {bool coldStart = false}) {
    _pending = data;
    _tries = 0;
    _timer?.cancel();
    Timer(Duration(milliseconds: coldStart ? 1200 : 0), () {
      if (_tryOpen()) return;
      _timer = Timer.periodic(const Duration(milliseconds: 500), (t) {
        _tries++;
        if (_tryOpen() || _tries >= 30) t.cancel();
      });
    });
  }

  static bool _tryOpen() {
    final data = _pending;
    if (data == null) return true;
    final nav = appNavigatorKey.currentState;
    if (nav == null || !ApiService().isLoggedIn) return false;
    _pending = null;
    try {
      _open(nav, data);
    } catch (e) {
      debugPrint('[PushNavigation] 이동 실패: $e');
    }
    return true;
  }

  static void _push(NavigatorState nav, Widget screen) {
    nav.push(MaterialPageRoute(builder: (_) => screen));
  }

  static void _open(NavigatorState nav, Map<String, dynamic> data) {
    final type = (data['type'] ?? '').toString();
    final roomId = int.tryParse((data['roomId'] ?? '').toString());
    final hasPost = (data['postId'] ?? '').toString().isNotEmpty;
    final title = ((data['title'] ?? '').toString().trim().isEmpty) ? '알림' : (data['title']).toString().trim();

    nav.popUntil((r) => r.isFirst);

    // 통학 변동 신청 접수·결과 → 내 신청 내역
    if (type == 'change_request' || type == 'APPROVAL_RESULT') {
      _push(nav, const MyRequestsScreen());
      return;
    }
    // 알림장·게시판 새 글 → 게시판
    if (hasPost || type == 'BOARD' || type == 'NOTICE') {
      _push(nav, const ClassBoardScreen());
      return;
    }
    // 운행 시작·종료·도착 예정 → 홈 화면(지도)
    if (type == 'shuttle' || type == 'SHUTTLE_OPERATION') return;

    // 채팅·공지사항 대화방
    if (roomId != null) {
      _push(
        nav,
        ChatConversationScreen(
          roomId: roomId,
          title: title,
        ),
      );
      return;
    }

    // 기본 알림 목록
    _push(nav, const StudentNotificationListScreen());
  }
}
