import 'dart:async';
import 'package:flutter/material.dart';
import '../../services/api_service.dart';
import '../../services/socket_service.dart';
import '../settings_screen.dart';
import '../staff/teacher_board_view.dart';
import '../chat/chat_room_list_screen.dart';
import 'homeroom_students_view.dart';
import 'homeroom_attendance_view.dart';
import 'homeroom_change_requests_view.dart';
import '../media/photo_gallery_screen.dart';

class HomeroomTeacherHomeScreen extends StatefulWidget {
  const HomeroomTeacherHomeScreen({super.key});

  @override
  State<HomeroomTeacherHomeScreen> createState() => _HomeroomTeacherHomeScreenState();
}

class _HomeroomTeacherHomeScreenState extends State<HomeroomTeacherHomeScreen> with WidgetsBindingObserver {
  int _selectedTabIndex = 0;
  late final PageController _pageController;
  bool _isRefreshing = false;
  int _unreadChatCount = 0;
  Timer? _notificationPollTimer;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _pageController = PageController(initialPage: _selectedTabIndex);
    _loadUnreadCount();
    _notificationPollTimer = Timer.periodic(const Duration(seconds: 30), (_) => _loadUnreadCount());
    SocketService().connect(ApiService().token);
    SocketService().onNotificationReceived((_) {
      if (mounted) _loadUnreadCount();
    });
    SocketService().onRoomUpdated((_) {
      if (mounted) _loadUnreadCount();
    }, key: 'home');
    SocketService().onChangeRequestUpdated(_onRealtimeSignal);
    SocketService().onStudentStatusChanged(_onRealtimeSignal);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _loadUnreadCount();
      SocketService().connect(ApiService().token);
    }
  }

  void _onRealtimeSignal(Map<String, dynamic> _) {
    if (mounted) {
      _loadUnreadCount();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    SocketService().offChangeRequestUpdated(_onRealtimeSignal);
    SocketService().offStudentStatusChanged(_onRealtimeSignal);
    _pageController.dispose();
    _notificationPollTimer?.cancel();
    super.dispose();
  }

  Future<void> _loadUnreadCount() async {
    try {
      // 알림은 모두 TakeMe 알림 방으로 오므로 대화방 안 읽은 수(TakeMe 알림 포함)만 센다
      final chatCount = await ApiService().getChatTotalUnreadCount();
      if (mounted) {
        setState(() {
          _unreadChatCount = chatCount;
        });
      }
    } catch (_) {}
  }

  Widget _buildNotificationButton() {
    final totalUnread = _unreadChatCount;
    return Stack(
      clipBehavior: Clip.none,
      alignment: Alignment.center,
      children: [
        IconButton(
          icon: const Icon(Icons.forum_outlined, color: Color(0xFF0F172A), size: 24),
          tooltip: '메신저',
          onPressed: () {
            ApiService().markAllTeacherNotificationsRead();
            Navigator.push(
              context,
              MaterialPageRoute(builder: (_) => const ChatRoomListScreen()),
            ).then((_) => _loadUnreadCount());
          },
        ),
        if (totalUnread > 0)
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
                  totalUnread > 9 ? '9+' : '$totalUnread',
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
    );
  }

  Widget _buildTabItem({
    required int index,
    required IconData icon,
    required String label,
    int badgeCount = 0,
  }) {
    final isSelected = _selectedTabIndex == index;
    return Expanded(
      child: InkWell(
        onTap: () {
          _pageController.animateToPage(
            index,
            duration: const Duration(milliseconds: 250),
            curve: Curves.easeInOut,
          );
        },
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
                decoration: BoxDecoration(
                  color: isSelected ? const Color(0xFFF1F5F9) : Colors.transparent,
                  borderRadius: BorderRadius.circular(16),
                ),
                child: Stack(
                  clipBehavior: Clip.none,
                  alignment: Alignment.center,
                  children: [
                    Icon(
                      icon,
                      size: 24,
                      color: isSelected ? const Color(0xFF0F172A) : const Color(0xFF94A3B8),
                    ),
                    if (badgeCount > 0)
                      Positioned(
                        right: -7,
                        bottom: -4,
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                          decoration: BoxDecoration(
                            color: const Color(0xFFEF4444),
                            shape: BoxShape.circle,
                            border: Border.all(color: Colors.white, width: 2),
                          ),
                          constraints: const BoxConstraints(minWidth: 16, minHeight: 16),
                          alignment: Alignment.center,
                          child: Text(
                            badgeCount > 9 ? '9+' : '$badgeCount',
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 9,
                              fontWeight: FontWeight.w900,
                              height: 1,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 2),
              Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textScaler: MediaQuery.textScalerOf(context).clamp(maxScaleFactor: 1.2),
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: isSelected ? FontWeight.w800 : FontWeight.w500,
                  color: isSelected ? const Color(0xFF0F172A) : const Color(0xFF94A3B8),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  String _getAppTitle() {
    final term = ApiService().currentUser?.studentTerm ?? '원아';
    switch (_selectedTabIndex) {
      case 0:
        return '우리 반 $term 명단';
      case 1:
        return '학급 알림장·게시물';
      case 2:
        return '출석부 관리';
      case 3:
        return '통학 변동 현황';
      case 4:
        return '대화방 & 메시지';
      default:
        return '담임교사 홈';
    }
  }

  String _formatTeacherDisplayName(String rawName) {
    final trimmed = rawName.trim();
    if (trimmed.isEmpty) return '담임선생님';
    // '담임선생님', '선생님', '담임교사', '교사' 등의 직함 중복 방지 정규화
    final cleaned = trimmed.replaceAll(RegExp(r'(?:\s*(?:담임선생님|선생님|담임교사|교사))+$'), '').trim();
    if (cleaned.isEmpty) return '담임선생님';
    return '$cleaned 선생님';
  }

  @override
  Widget build(BuildContext context) {
    final user = ApiService().currentUser;
    final hasClass = user?.assignedClass != null &&
        user!.assignedClass!.trim().isNotEmpty &&
        user.assignedClass != '미배정';

    if (!hasClass) {
      return Scaffold(
        backgroundColor: const Color(0xFFF8FAFC),
        appBar: AppBar(
          title: const Text(
            '담임교사 포털',
            style: TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: Color(0xFF0F172A)),
          ),
          backgroundColor: Colors.white,
          elevation: 0,
          actions: [
            _buildNotificationButton(),
            IconButton(
              icon: const Icon(Icons.cloud_outlined, color: Color(0xFF475569)),
              tooltip: '사진 보관함',
              onPressed: () {
                Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => PhotoGalleryScreen(
                      initialClassName: user?.assignedClass,
                    ),
                  ),
                );
              },
            ),
            IconButton(
              icon: const Icon(Icons.settings_outlined, color: Color(0xFF475569)),
              onPressed: () {
                Navigator.push(
                  context,
                  MaterialPageRoute(builder: (_) => const SettingsScreen()),
                );
              },
            ),
          ],
          bottom: PreferredSize(
            preferredSize: const Size.fromHeight(1),
            child: Container(color: const Color(0xFFF1F5F9), height: 1),
          ),
        ),
        body: Center(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 28),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Container(
                  width: 80,
                  height: 80,
                  decoration: const BoxDecoration(
                    color: Color(0xFFEFF6FF),
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(Icons.school_outlined, size: 44, color: Color(0xFF2563EB)),
                ),
                const SizedBox(height: 24),
                const Text(
                  '담당 반이 배정되지 않았습니다',
                  style: TextStyle(fontSize: 19, fontWeight: FontWeight.w800, color: Color(0xFF0F172A)),
                ),
                const SizedBox(height: 10),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                  decoration: BoxDecoration(
                    color: const Color(0xFFFEF2F2),
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(color: const Color(0xFFFECACA)),
                  ),
                  child: const Text(
                    '관리자에게 반 배정을 요청하세요',
                    style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: Color(0xFFDC2626)),
                    textAlign: TextAlign.center,
                  ),
                ),
                const SizedBox(height: 12),
                Text(
                  '${ApiService().currentUser?.institutionTerm ?? '원장님 또는 기관'} 관리자 웹에서 담당 반이 배정되면\n우리 반 ${ApiService().currentUser?.studentTerm ?? '원아'} 명단 및 알림장이 자동으로 활성화됩니다.',
                  style: const TextStyle(fontSize: 13, color: Color(0xFF64748B), height: 1.5),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 28),
                ElevatedButton.icon(
                  onPressed: _isRefreshing
                      ? null
                      : () async {
                          setState(() => _isRefreshing = true);
                          await ApiService().fetchTeacherProfile();
                          if (mounted) {
                            setState(() => _isRefreshing = false);
                          }
                        },
                  icon: _isRefreshing
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                        )
                      : const Icon(Icons.refresh, size: 18),
                  label: Text(_isRefreshing ? '확인 중...' : '배정 상태 다시 확인'),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: const Color(0xFF2563EB),
                    foregroundColor: Colors.white,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                    padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 14),
                    elevation: 0,
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }

    final assignedClass = user.assignedClass!;

    return Scaffold(
      backgroundColor: const Color(0xFFF8FAFC),
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Text(
                  _getAppTitle(),
                  style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: Color(0xFF1E293B)),
                ),
                const SizedBox(width: 8),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                  decoration: BoxDecoration(
                    color: const Color(0xFFEFF6FF),
                    borderRadius: BorderRadius.circular(6),
                    border: Border.all(color: const Color(0xFFBFDBFE)),
                  ),
                  child: Text(
                    '$assignedClass 담임',
                    style: const TextStyle(fontSize: 11, fontWeight: FontWeight.bold, color: Color(0xFF2563EB)),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 2),
            Text(
              _formatTeacherDisplayName(user.name),
              style: const TextStyle(fontSize: 11, color: Color(0xFF64748B), fontWeight: FontWeight.w500),
            ),
          ],
        ),
        backgroundColor: Colors.white,
        elevation: 0,
        actions: [
          IconButton(
            icon: const Icon(Icons.schedule_rounded, color: Color(0xFF2563EB)),
            tooltip: '오늘 수업·일과',
            onPressed: () => _openClassDailyScheduleSheet(assignedClass),
          ),
          IconButton(
            icon: const Icon(Icons.cloud_outlined, color: Color(0xFF475569)),
            tooltip: '사진 보관함',
            onPressed: () {
              Navigator.push(
                context,
                MaterialPageRoute(
                  builder: (_) => PhotoGalleryScreen(
                    initialClassName: user.assignedClass,
                  ),
                ),
              );
            },
          ),
          IconButton(
            icon: const Icon(Icons.settings_outlined, color: Color(0xFF475569)),
            onPressed: () {
              Navigator.push(
                context,
                MaterialPageRoute(builder: (_) => const SettingsScreen()),
              );
            },
          ),
        ],
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(1),
          child: Container(color: const Color(0xFFF1F5F9), height: 1),
        ),
      ),
      body: PageView(
        controller: _pageController,
        onPageChanged: (idx) {
          setState(() => _selectedTabIndex = idx);
        },
        children: const [
          HomeroomStudentsView(),
          TeacherBoardView(),
          HomeroomAttendanceView(),
          HomeroomChangeRequestsView(),
          ChatRoomListScreen(isEmbeddedTab: true),
        ],
      ),
      bottomNavigationBar: Container(
        decoration: const BoxDecoration(
          color: Colors.white,
          border: Border(
            top: BorderSide(color: Color(0xFFE2E8F0), width: 1),
          ),
        ),
        child: SafeArea(
          top: false,
          bottom: true,
          left: true,
          right: true,
          child: SizedBox(
            height: 64,
            child: Row(
              children: [
                _buildTabItem(index: 0, icon: Icons.people_alt_outlined, label: '우리 반 ${ApiService().currentUser?.studentTerm ?? '원아'}'),
                _buildTabItem(index: 1, icon: Icons.photo_library_outlined, label: '알림장·게시물'),
                _buildTabItem(index: 2, icon: Icons.fact_check_outlined, label: '출석부'),
                _buildTabItem(index: 3, icon: Icons.edit_calendar_outlined, label: '통학 변동'),
                _buildTabItem(
                  index: 4,
                  icon: Icons.forum_outlined,
                  label: '메신저',
                  badgeCount: _unreadChatCount,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  void _openClassDailyScheduleSheet(String className) {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (ctx) => _ClassDailyScheduleSheet(className: className),
    );
  }
}

class _ClassDailyScheduleSheet extends StatefulWidget {
  final String className;
  const _ClassDailyScheduleSheet({required this.className});

  @override
  State<_ClassDailyScheduleSheet> createState() => _ClassDailyScheduleSheetState();
}

class _ClassDailyScheduleSheetState extends State<_ClassDailyScheduleSheet> {
  List<Map<String, dynamic>> _items = [];
  bool _isLoading = true;
  bool _isSaving = false;

  static final List<Map<String, dynamic>> _defaultItems = [
    {'time': '09:00 ~ 09:30', 'title': '등원 및 자유놀이', 'desc': '원아 맞이 및 체온 점검'},
    {'time': '09:30 ~ 10:10', 'title': '오전 간식 & 아침 모임', 'desc': '간식 및 하루 일과 소개'},
    {'time': '10:10 ~ 11:20', 'title': '오전 주제 활동', 'desc': '연령별 누리과정 및 실내외 놀이'},
    {'time': '11:20 ~ 12:30', 'title': '점심 식사 및 양치 지도', 'desc': '식사 지도 및 양치'},
    {'time': '12:30 ~ 14:00', 'title': '낮잠 및 휴식 시간', 'desc': '정적인 실내 휴식'},
    {'time': '14:00 ~ 15:00', 'title': '오후 간식 및 신체 놀이', 'desc': '오후 간식 및 놀이 활동'},
    {'time': '15:00 ~ 16:00', 'title': '1차 셔틀 하원 인솔', 'desc': '개인 물품 정리 및 1차 하원'},
  ];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final loaded = await ApiService().getClassDailySchedule(widget.className);
    if (!mounted) return;
    setState(() {
      _items = loaded.isNotEmpty
          ? loaded
          : _defaultItems.map((e) => Map<String, dynamic>.from(e)).toList();
      _isLoading = false;
    });
  }

  Future<void> _save() async {
    setState(() => _isSaving = true);
    final res = await ApiService().saveClassDailySchedule(widget.className, _items);
    if (!mounted) return;
    setState(() => _isSaving = false);
    if (res['success'] == true) {
      Navigator.of(context).pop();
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('오늘 수업·일과가 저장되었습니다. (담임 웹·원장 반관리·학부모 앱 실시간 공유)'),
          backgroundColor: Color(0xFF10B981),
        ),
      );
    } else {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(res['message']?.toString() ?? '저장에 실패했습니다.'),
          backgroundColor: const Color(0xFFDC2626),
        ),
      );
    }
  }

  void _editItemDialog({int? index}) {
    final existing = index != null ? _items[index] : null;
    final timeCtrl = TextEditingController(text: existing?['time']?.toString() ?? '14:00 ~ 15:00');
    final titleCtrl = TextEditingController(text: existing?['title']?.toString() ?? '');
    final descCtrl = TextEditingController(text: existing?['desc']?.toString() ?? '');

    showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(index == null ? '일정 추가' : '일정 수정', style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: timeCtrl,
              decoration: const InputDecoration(labelText: '시간 (예: 10:00 ~ 11:00)'),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: titleCtrl,
              decoration: const InputDecoration(labelText: '활동 제목'),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: descCtrl,
              decoration: const InputDecoration(labelText: '세부 내용'),
            ),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('취소')),
          ElevatedButton(
            onPressed: () {
              final item = {
                'time': timeCtrl.text.trim(),
                'title': titleCtrl.text.trim().isEmpty ? '일과 활동' : titleCtrl.text.trim(),
                'desc': descCtrl.text.trim(),
              };
              setState(() {
                if (index == null) {
                  _items.add(item);
                } else {
                  _items[index] = item;
                }
              });
              Navigator.pop(ctx);
            },
            child: const Text('확인'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      height: MediaQuery.of(context).size.height * 0.82,
      decoration: const BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      padding: const EdgeInsets.fromLTRB(20, 14, 20, 20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Center(
            child: Container(
              width: 36,
              height: 4,
              decoration: BoxDecoration(color: const Color(0xFFCBD5E1), borderRadius: BorderRadius.circular(2)),
            ),
          ),
          const SizedBox(height: 14),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '${widget.className} 오늘 수업·일과',
                    style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: Color(0xFF0F172A)),
                  ),
                  const SizedBox(height: 2),
                  const Text(
                    '웹·원장 반관리·학부모 앱과 실시간 연동됩니다.',
                    style: TextStyle(fontSize: 11, color: Color(0xFF64748B)),
                  ),
                ],
              ),
              TextButton.icon(
                onPressed: () => _editItemDialog(),
                icon: const Icon(Icons.add_rounded, size: 18),
                label: const Text('추가'),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Expanded(
            child: _isLoading
                ? const Center(child: CircularProgressIndicator())
                : ListView.separated(
                    itemCount: _items.length,
                    separatorBuilder: (_, __) => const SizedBox(height: 8),
                    itemBuilder: (ctx, i) {
                      final it = _items[i];
                      return Container(
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(
                          color: const Color(0xFFF8FAFC),
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(color: const Color(0xFFE2E8F0)),
                        ),
                        child: Row(
                          children: [
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Row(
                                    children: [
                                      Container(
                                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                        decoration: BoxDecoration(
                                          color: const Color(0xFFEFF6FF),
                                          borderRadius: BorderRadius.circular(6),
                                        ),
                                        child: Text(
                                          it['time']?.toString() ?? '',
                                          style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: Color(0xFF1D4ED8)),
                                        ),
                                      ),
                                      const SizedBox(width: 8),
                                      Expanded(
                                        child: Text(
                                          it['title']?.toString() ?? '',
                                          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w800, color: Color(0xFF0F172A)),
                                          overflow: TextOverflow.ellipsis,
                                        ),
                                      ),
                                    ],
                                  ),
                                  if ((it['desc']?.toString() ?? '').isNotEmpty) ...[
                                    const SizedBox(height: 4),
                                    Text(
                                      it['desc']?.toString() ?? '',
                                      style: const TextStyle(fontSize: 12, color: Color(0xFF64748B)),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                            IconButton(
                              icon: const Icon(Icons.edit_outlined, size: 18, color: Color(0xFF475569)),
                              onPressed: () => _editItemDialog(index: i),
                            ),
                            IconButton(
                              icon: const Icon(Icons.delete_outline, size: 18, color: Color(0xFFEF4444)),
                              onPressed: () => setState(() => _items.removeAt(i)),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
          ),
          const SizedBox(height: 12),
          SizedBox(
            width: double.infinity,
            child: ElevatedButton(
              onPressed: _isSaving ? null : _save,
              style: ElevatedButton.styleFrom(
                backgroundColor: const Color(0xFF2563EB),
                foregroundColor: Colors.white,
                padding: const EdgeInsets.symmetric(vertical: 14),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              child: Text(_isSaving ? '저장 중...' : '오늘 수업·일과 저장하기', style: const TextStyle(fontWeight: FontWeight.w800)),
            ),
          ),
        ],
      ),
    );
  }
}
