import 'package:flutter/material.dart';
import '../../services/api_service.dart';
import '../../utils/phone_formatter.dart';

class _GuardianFormRow {
  final TextEditingController name;
  final TextEditingController phone;
  String relation;

  _GuardianFormRow({String name = '', String phone = '', this.relation = '부'})
      : name = TextEditingController(text: name),
        phone = TextEditingController(text: phone);

  void dispose() {
    name.dispose();
    phone.dispose();
  }
}

/// 원아·보호자 정보 입력 및 인계자(보호자 2, 3...) 관리 화면
///
/// - required = true: 가입 후 필수 칸이 비어 있을 때 홈 대신 먼저 보여준다. 뒤로 갈 수 없다.
/// - required = false: 설정에서 열어 고치거나 추가 보호자/인계자를 자유롭게 추가/삭제할 때.
class ChildInfoScreen extends StatefulWidget {
  final Map<String, dynamic> info; // 서버 /parent/child-info 응답 한 건
  final bool required;

  const ChildInfoScreen({super.key, required this.info, this.required = false});

  @override
  State<ChildInfoScreen> createState() => _ChildInfoScreenState();
}

class _ChildInfoScreenState extends State<ChildInfoScreen> {
  static const _relations = ['모', '부', '조모', '조부', '외조모', '외조부', '이모', '고모', '기타'];

  late String _gender;
  late String _birthDate;
  late final TextEditingController _address;
  late final TextEditingController _parentName;
  late String _parentRelation;
  late final TextEditingController _parentPhone;
  final List<_GuardianFormRow> _extraGuardians = [];
  late final TextEditingController _allergies;
  late final TextEditingController _note;
  late final bool _addressLocked; // 이미 주소가 있으면 '탑승지 변경 신청'으로만 바꾼다
  bool _saving = false;
  String? _error;

  String _s(String key) => widget.info[key]?.toString().trim() ?? '';

  String _deriveAgeLabel(String birthDate) {
    final parts = birthDate.split('-');
    if (parts.length != 3) return '';
    final y = int.tryParse(parts[0]);
    final m = int.tryParse(parts[1]);
    final d = int.tryParse(parts[2]);
    if (y == null || m == null || d == null) return '';
    final now = DateTime.now();
    var age = now.year - y;
    if (now.month < m || (now.month == m && now.day < d)) age -= 1;
    if (age < 0) age = 0;
    return '만 $age세';
  }

  Future<void> _pickBirthDate() async {
    final initial = DateTime.tryParse(_birthDate) ?? DateTime(DateTime.now().year - 5, 1, 1);
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(2005),
      lastDate: DateTime.now(),
    );
    if (picked != null) {
      final y = picked.year.toString().padLeft(4, '0');
      final m = picked.month.toString().padLeft(2, '0');
      final d = picked.day.toString().padLeft(2, '0');
      setState(() => _birthDate = '$y-$m-$d');
    }
  }

  @override
  void initState() {
    super.initState();
    _gender = _s('gender');
    _birthDate = _s('birthDate');
    _address = TextEditingController(text: _s('address'));
    _addressLocked = _s('address').isNotEmpty;
    _parentName = TextEditingController(text: _s('parentName'));
    _parentRelation = _s('parentRelation');
    _parentPhone = TextEditingController(text: _s('parentPhone'));

    final rawGuardians = widget.info['guardians'];
    if (rawGuardians is List && rawGuardians.isNotEmpty) {
      for (final g in rawGuardians) {
        if (g is Map) {
          _extraGuardians.add(_GuardianFormRow(
            name: g['name']?.toString().trim() ?? '',
            phone: g['phone']?.toString().trim() ?? '',
            relation: g['relation']?.toString().trim().isNotEmpty == true ? g['relation'].toString().trim() : '부',
          ));
        }
      }
    } else if (_s('parent2Name').isNotEmpty || _s('parent2Phone').isNotEmpty) {
      _extraGuardians.add(_GuardianFormRow(
        name: _s('parent2Name'),
        phone: _s('parent2Phone'),
        relation: _s('parent2Relation').isNotEmpty ? _s('parent2Relation') : '부',
      ));
    }
    if (_extraGuardians.isEmpty) {
      _extraGuardians.add(_GuardianFormRow(relation: '부'));
    }

    _allergies = TextEditingController(text: _s('allergies'));
    _note = TextEditingController(text: _s('parentNote'));
  }

  @override
  void dispose() {
    for (final c in [_address, _parentName, _parentPhone, _allergies, _note]) {
      c.dispose();
    }
    for (final g in _extraGuardians) {
      g.dispose();
    }
    super.dispose();
  }

  bool get _needsAddress => widget.info['isNotRiding'] != true && !_addressLocked;

  /// 비어 있는 필수 칸 이름
  List<String> _missing() {
    final m = <String>[];
    if (_gender.isEmpty) m.add('성별');
    if (_birthDate.isEmpty && _s('age').isEmpty) m.add('생년월일');
    if (_needsAddress && _address.text.trim().isEmpty) m.add('집 주소');
    if (_parentName.text.trim().isEmpty) m.add('주보호자 성함');
    if (_parentRelation.isEmpty) m.add('주보호자 관계');
    if (_parentPhone.text.trim().isEmpty) m.add('주보호자 연락처');
    final hasValidExtra = _extraGuardians.any(
      (g) => g.name.text.trim().isNotEmpty && g.phone.text.trim().isNotEmpty,
    );
    if (!hasValidExtra) m.add('보호자 2 (성함·연락처)');
    if (_allergies.text.trim().isEmpty) m.add('알레르기');
    return m;
  }

  Future<void> _save() async {
    final missing = _missing();
    if (missing.isNotEmpty) {
      setState(() => _error = '다음 칸을 입력해 주세요: ${missing.join(', ')}');
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });

    final guardiansPayload = _extraGuardians
        .map((g) => {
              'relation': g.relation.trim(),
              'name': g.name.text.trim(),
              'phone': g.phone.text.trim(),
            })
        .where((g) => g['name']!.isNotEmpty || g['phone']!.isNotEmpty)
        .toList();

    final firstExtra = guardiansPayload.isNotEmpty ? guardiansPayload.first : null;
    final res = await ApiService().saveChildInfo({
      'studentId': widget.info['studentId'],
      'gender': _gender,
      if (_birthDate.isNotEmpty) 'birthDate': _birthDate,
      if (_deriveAgeLabel(_birthDate).isNotEmpty) 'age': _deriveAgeLabel(_birthDate),
      if (_needsAddress) 'address': _address.text.trim(),
      'parentName': _parentName.text.trim(),
      'parentRelation': _parentRelation,
      'parentPhone': _parentPhone.text.trim(),
      'parent2Name': firstExtra?['name'] ?? '',
      'parent2Relation': firstExtra?['relation'] ?? '',
      'parent2Phone': firstExtra?['phone'] ?? '',
      'guardians': guardiansPayload,
      'allergies': _allergies.text.trim(),
      'parentNote': _note.text.trim(),
    });
    if (!mounted) return;
    setState(() => _saving = false);
    if (res['success'] == true) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('원아·보호자 정보를 저장했습니다.'), backgroundColor: Color(0xFF10B981)),
      );
      Navigator.pop(context, true);
    } else {
      setState(() => _error = res['message']?.toString() ?? '저장하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
  }

  /// 자녀 연결 해제 (확인 후). 원아 기록은 학원에 그대로 남고 이 계정에서만 빠진다.
  Future<void> _unlink() async {
    final name = _s('name');
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('${name.isEmpty ? '자녀' : name} 연결을 해제할까요?'),
        content: const Text('이 계정에서 자녀가 사라지고 셔틀 알림도 더 이상 오지 않습니다.\n원아 기록은 유치원에 그대로 남아 있어서, 원장님께 요청하면 다시 연결할 수 있습니다.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('취소')),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('연결 해제', style: TextStyle(color: Color(0xFFDC2626), fontWeight: FontWeight.w800)),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    final res = await ApiService().unlinkChild(int.tryParse('${widget.info['studentId']}') ?? 0);
    if (!mounted) return;
    setState(() => _saving = false);
    if (res['success'] == true) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('자녀 연결을 해제했습니다.'), backgroundColor: Color(0xFF10B981)),
      );
      Navigator.pop(context, true);
    } else {
      setState(() => _error = res['message']?.toString() ?? '해제하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
  }

  Widget _section(String title, {String? help, Widget? trailing, required List<Widget> children}) {
    return Container(
      margin: const EdgeInsets.only(bottom: 14),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: const Color(0xFFE2E8F0)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Expanded(
                child: Text(title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: Color(0xFF0F172A))),
              ),
              if (trailing != null) trailing,
            ],
          ),
          if (help != null) ...[
            const SizedBox(height: 4),
            Text(help, style: const TextStyle(fontSize: 13, color: Color(0xFF64748B), height: 1.4)),
          ],
          const SizedBox(height: 12),
          ...children,
        ],
      ),
    );
  }

  Widget _label(String text, {bool required = true}) => Padding(
        padding: const EdgeInsets.only(bottom: 6, top: 4),
        child: Text.rich(TextSpan(children: [
          TextSpan(text: text, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
          if (required) const TextSpan(text: ' *', style: TextStyle(color: Color(0xFFDC2626), fontWeight: FontWeight.w800)),
        ])),
      );

  Widget _field(TextEditingController c, String hint, {TextInputType? keyboard, int maxLines = 1}) => Padding(
        padding: const EdgeInsets.only(bottom: 10),
        child: TextField(
          controller: c,
          keyboardType: keyboard,
          inputFormatters: keyboard == TextInputType.phone ? [PhoneNumberFormatter()] : null,
          maxLines: maxLines,
          style: const TextStyle(fontSize: 16),
          decoration: InputDecoration(
            hintText: hint,
            isDense: true,
            contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 14),
            border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
          ),
        ),
      );

  Widget _choices(List<String> options, String value, ValueChanged<String> onChanged) => Padding(
        padding: const EdgeInsets.only(bottom: 10),
        child: Wrap(
          spacing: 8,
          runSpacing: 8,
          children: options
              .map((o) => ChoiceChip(
                    label: Text(o, style: const TextStyle(fontSize: 15)),
                    selected: value == o,
                    onSelected: (_) => setState(() => onChanged(o)),
                  ))
              .toList(),
        ),
      );

  List<String> _relationOptions(String current) =>
      current.isEmpty || _relations.contains(current) ? _relations : [..._relations, current];

  @override
  Widget build(BuildContext context) {
    final name = _s('name');
    final className = _s('className');
    final academy = _s('academyName');
    final ageBadge = _deriveAgeLabel(_birthDate);

    return PopScope(
      canPop: !widget.required,
      child: Scaffold(
        backgroundColor: const Color(0xFFF8FAFC),
        appBar: AppBar(
          automaticallyImplyLeading: !widget.required,
          title: const Text('원아·보호자 정보', style: TextStyle(fontWeight: FontWeight.w800)),
          backgroundColor: Colors.white,
          elevation: 0.5,
        ),
        body: SafeArea(
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              if (widget.required)
                Container(
                  margin: const EdgeInsets.only(bottom: 14),
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: const Color(0xFFFFFBEB),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: const Color(0xFFFCD34D)),
                  ),
                  child: const Text(
                    '안전한 통학을 위해 아래 정보를 먼저 입력해 주세요. 입력을 마치면 앱을 이용할 수 있습니다.',
                    style: TextStyle(fontSize: 14, color: Color(0xFF92400E), height: 1.4, fontWeight: FontWeight.w600),
                  ),
                ),

              _section('원아', help: [academy, className].where((e) => e.isNotEmpty).join(' · '), children: [
                Text(name, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w900)),
                const SizedBox(height: 10),
                _label('성별'),
                _choices(const ['남', '여'], _gender, (v) => _gender = v),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    _label('생년월일'),
                    if (ageBadge.isNotEmpty)
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                        decoration: BoxDecoration(
                          color: const Color(0xFFEFF6FF),
                          borderRadius: BorderRadius.circular(8),
                          border: Border.all(color: const Color(0xFFBFDBFE)),
                        ),
                        child: Text(ageBadge, style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w800, color: Color(0xFF1D4ED8))),
                      ),
                  ],
                ),
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: InkWell(
                    onTap: _pickBirthDate,
                    borderRadius: BorderRadius.circular(12),
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 14),
                      decoration: BoxDecoration(
                        border: Border.all(color: const Color(0xFF94A3B8)),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          Text(
                            _birthDate.isEmpty ? '생년월일 선택 (YYYY-MM-DD)' : _birthDate,
                            style: TextStyle(
                              fontSize: 16,
                              color: _birthDate.isEmpty ? const Color(0xFF94A3B8) : const Color(0xFF0F172A),
                            ),
                          ),
                          const Icon(Icons.calendar_today_rounded, size: 18, color: Color(0xFF64748B)),
                        ],
                      ),
                    ),
                  ),
                ),
                _label('집 주소', required: _needsAddress),
                if (_addressLocked)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 10),
                    child: Text(
                      '${_s('address')}\n주소를 바꾸려면 홈 화면의 탑승지 변경 신청을 이용해 주세요.',
                      style: const TextStyle(fontSize: 14, color: Color(0xFF475569), height: 1.4),
                    ),
                  )
                else if (widget.info['isNotRiding'] == true)
                  const Padding(
                    padding: EdgeInsets.only(bottom: 10),
                    child: Text('셔틀을 타지 않는 원아입니다.', style: TextStyle(fontSize: 14, color: Color(0xFF475569))),
                  )
                else
                  _field(_address, '도로명 주소 (예: 경기도 양주시 광사로 61 101동 101호)'),
              ]),

              _section('보호자 1 (주보호자)', help: '평소 연락받는 가입자 보호자입니다.', children: [
                _label('성함'),
                _field(_parentName, '예: 김영희'),
                _label('관계'),
                _choices(_relationOptions(_parentRelation), _parentRelation, (v) => _parentRelation = v),
                _label('연락처'),
                _field(_parentPhone, '010-0000-0000', keyboard: TextInputType.phone),
              ]),

              _section(
                '추가 보호자 및 인계자 (보호자 2, 3...)',
                help: '등록된 보호자는 원장 웹 상세보기와 차량선생님 하차 인계 목록에 자동으로 표시됩니다.',
                trailing: TextButton.icon(
                  onPressed: () {
                    setState(() {
                      _extraGuardians.add(_GuardianFormRow(relation: '조모'));
                    });
                  },
                  icon: const Icon(Icons.person_add_alt_1_rounded, size: 18),
                  label: const Text('인계자 추가', style: TextStyle(fontWeight: FontWeight.w800)),
                ),
                children: [
                  for (int i = 0; i < _extraGuardians.length; i++)
                    Container(
                      margin: const EdgeInsets.only(bottom: 12),
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: const Color(0xFFF8FAFC),
                        borderRadius: BorderRadius.circular(12),
                        border: Border.all(color: const Color(0xFFE2E8F0)),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            mainAxisAlignment: MainAxisAlignment.spaceBetween,
                            children: [
                              Text(
                                '보호자 ${i + 2}${i == 0 ? ' (비상연락망)' : ' (인계자)'}',
                                style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w800, color: Color(0xFF1E293B)),
                              ),
                              if (_extraGuardians.length > 1)
                                TextButton(
                                  onPressed: () {
                                    setState(() {
                                      final removed = _extraGuardians.removeAt(i);
                                      removed.dispose();
                                    });
                                  },
                                  child: const Text('삭제', style: TextStyle(color: Color(0xFFDC2626), fontWeight: FontWeight.w700)),
                                ),
                            ],
                          ),
                          _label('성함', required: i == 0),
                          _field(_extraGuardians[i].name, '예: 홍판서'),
                          _label('관계', required: i == 0),
                          _choices(_relationOptions(_extraGuardians[i].relation), _extraGuardians[i].relation, (v) => _extraGuardians[i].relation = v),
                          _label('연락처', required: i == 0),
                          _field(_extraGuardians[i].phone, '010-0000-0000', keyboard: TextInputType.phone),
                        ],
                      ),
                    ),
                ],
              ),

              _section('건강·전달사항', children: [
                _label('알레르기'),
                _field(_allergies, '예: 땅콩, 복숭아 (없으면 "없음")'),
                Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () => setState(() => _allergies.text = '없음'),
                    style: TextButton.styleFrom(minimumSize: const Size(48, 40)),
                    child: const Text('알레르기 없음', style: TextStyle(fontSize: 14)),
                  ),
                ),
                _label('선생님께 전할 말', required: false),
                _field(_note, '예: 차멀미가 있어요, 앞자리에 앉혀 주세요', maxLines: 3),
              ]),

              if (_error != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Text(_error!, style: const TextStyle(color: Color(0xFFDC2626), fontSize: 14, fontWeight: FontWeight.w700)),
                ),

              SizedBox(
                height: 56,
                child: ElevatedButton(
                  onPressed: _saving ? null : _save,
                  style: ElevatedButton.styleFrom(
                    backgroundColor: const Color(0xFF2563EB),
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                  ),
                  child: _saving
                      ? const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(color: Colors.white, strokeWidth: 2))
                      : const Text('저장하기', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: Colors.white)),
                ),
              ),
              if (!widget.required) ...[
                const SizedBox(height: 12),
                Center(
                  child: TextButton.icon(
                    onPressed: _saving ? null : _unlink,
                    icon: const Icon(Icons.link_off, size: 18, color: Color(0xFFDC2626)),
                    label: const Text('이 자녀 연결 해제', style: TextStyle(color: Color(0xFFDC2626), fontWeight: FontWeight.w700)),
                  ),
                ),
              ],
              const SizedBox(height: 24),
            ],
          ),
        ),
      ),
    );
  }
}
